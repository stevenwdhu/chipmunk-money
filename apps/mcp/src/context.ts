import { z } from 'zod'
import {
  CATEGORY_KINDS,
  COUNTING,
  formatMoney,
  type Account,
  type Category,
  type CategoryGroup,
  type CategoryList,
  type Institution,
  type Label,
  type Ledger,
  type Settings,
  type TagWithCount,
  type Transaction,
} from '@chipmunk/shared'
import type { ApiClient, Me } from './api'

/** A problem the agent can fix (unknown name, missing argument). Shown to it as the tool's error. */
export class ToolError extends Error {}

/** Dollars (as an agent writes them) to cents. Rounds via a string so 1234.565 becomes 123457. */
export const toMinor = (amount: number) => Math.round(Number((amount * 100).toFixed(4)))
export const money = (minor: number, currency = 'CAD') => formatMoney(minor, currency)

const norm = (s: string) => s.trim().toLowerCase()

/**
 * Finds a record by id or by name: exact name first (any case), then a unique partial match.
 * Throws a ToolError listing the choices otherwise, so the agent can correct itself.
 */
function pick<T extends { id: number; name: string }>(list: T[], ref: string | number, what: string): T {
  if (typeof ref === 'number' || /^\d+$/.test(String(ref).trim())) {
    const found = list.find((x) => x.id === Number(ref))
    if (found) return found
    if (typeof ref === 'number') throw new ToolError(`There's no ${what} with id ${ref}.`)
  }
  const key = norm(String(ref))
  const exact = list.filter((x) => norm(x.name) === key)
  if (exact.length === 1) return exact[0]!
  const partial = list.filter((x) => norm(x.name).includes(key))
  if (partial.length === 1) return partial[0]!
  const names = list.map((x) => `“${x.name}”`).join(', ')
  const many = what.endsWith('y') ? `${what.slice(0, -1)}ies` : `${what}s`
  if (partial.length > 1) throw new ToolError(`“${ref}” matches several ${many}: ${partial.map((x) => `“${x.name}”`).join(', ')}. Use the full name or the id.`)
  throw new ToolError(`There's no ${what} called “${ref}”. Choose one of: ${names || '(none yet)'}.`)
}

/** Accounts, categories and tags of one ledger, for turning names into ids and back. */
export class Lookups {
  constructor(
    readonly accounts: Account[],
    readonly categories: Category[],
    readonly groups: CategoryGroup[],
    readonly labels: Label[] = [],
    /** The ledger uses the shared category list (changed app-wide) rather than its own. */
    readonly shared = false,
    /** Accounts of other ledgers that transfers here name (ToolContext.withOtherSides), for their names only. */
    readonly others: Account[] = [],
  ) {}

  /** Where this ledger's categories are changed: the shared list, or the ledger's own. */
  categoryBase(ledger: { slug: string }) {
    return this.shared ? '' : `/ledgers/${ledger.slug}`
  }

  accountName(id: number) {
    return (this.accounts.find((a) => a.id === id) ?? this.others.find((a) => a.id === id))?.name ?? `account ${id}`
  }
  categoryName(id: number | null) {
    return id === null ? null : (this.categories.find((c) => c.id === id)?.name ?? `category ${id}`)
  }
  groupName(id: number | null) {
    return id === null ? null : (this.groups.find((g) => g.id === id)?.name ?? null)
  }
  account(ref: string | number): Account {
    return pick(
      this.accounts.filter((a) => !a.archived || typeof ref === 'number'),
      ref,
      'account',
    )
  }
  /** A category id from a name or id; null (or "none") clears the category. */
  category(ref: string | number | null): number | null {
    if (ref === null || (typeof ref === 'string' && ['none', 'uncategorized', ''].includes(norm(ref)))) return null
    return pick(
      this.categories.filter((c) => !c.archived || typeof ref === 'number'),
      ref,
      'category',
    ).id
  }
  group(ref: string | number): CategoryGroup {
    return pick(this.groups, ref, 'category group')
  }
  label(ref: string | number): Label {
    return pick(this.labels, ref, 'label')
  }
  labelNames(ids: number[]) {
    return ids.map((id) => this.labels.find((l) => l.id === id)?.name ?? `label ${id}`)
  }
}

/** Everything one tool call needs: the API, who's calling, and memoised lookups. */
export class ToolContext {
  private ledgerList?: Promise<Ledger[]>
  private lookupCache = new Map<string, Promise<Lookups>>()
  private settings?: Promise<Settings>

  constructor(
    readonly api: ApiClient,
    readonly me: Me,
  ) {}

  ledgers(): Promise<Ledger[]> {
    return (this.ledgerList ??= this.api.get<Ledger[]>('/ledgers'))
  }

  /** The ledger named in a tool argument (slug, name or id), or the caller's default one. */
  async ledger(ref?: string): Promise<Ledger> {
    const all = (await this.ledgers()).filter((l) => !l.archived || ref)
    if (!ref) {
      const found = all.find((l) => l.slug === this.me.defaultLedger) ?? all[0]
      if (!found) throw new ToolError('There are no ledgers this key can use.')
      return found
    }
    const key = norm(ref)
    const found = all.find((l) => l.slug === key || l.id === ref.trim() || norm(l.name) === key)
    if (!found) {
      throw new ToolError(`There's no ledger called “${ref}”. Ledgers: ${all.map((l) => `${l.name} (${l.slug})`).join(', ')}.`)
    }
    return found
  }

  /** `/ledgers/<slug>` + path. */
  async path(ledgerRef: string | undefined, path: string): Promise<{ ledger: Ledger; url: string }> {
    const ledger = await this.ledger(ledgerRef)
    return { ledger, url: `/ledgers/${ledger.slug}${path}` }
  }

  lookups(ledger: Pick<Ledger, 'slug'>): Promise<Lookups> {
    let p = this.lookupCache.get(ledger.slug)
    if (!p) {
      p = Promise.all([
        this.api.get<Account[]>(`/ledgers/${ledger.slug}/accounts`),
        this.api.get<CategoryList>(`/ledgers/${ledger.slug}/categories`),
      ]).then(([accounts, cats]) => new Lookups(accounts, cats.categories, cats.groups, cats.labels, cats.shared ?? false))
      this.lookupCache.set(ledger.slug, p)
    }
    return p
  }

  /** `lk`, plus the accounts of the other ledgers that hold the other side of a transfer in `ts`, so views name them. */
  async withOtherSides(lk: Lookups, ts: Transaction[]): Promise<Lookups> {
    const slugs = new Set(ts.filter((t) => t.transferLedger && !lk.accounts.some((a) => a.id === t.transferAccountId)).map((t) => t.transferLedger!.slug))
    if (!slugs.size) return lk
    const others = (await Promise.all([...slugs].map((slug) => this.lookups({ slug })))).flatMap((o) => o.accounts)
    return new Lookups(lk.accounts, lk.categories, lk.groups, lk.labels, lk.shared, others)
  }

  /** An institution by name or id. */
  async institution(ledger: Ledger, ref: string | number): Promise<Institution> {
    return pick(await this.api.get<Institution[]>(`/ledgers/${ledger.slug}/institutions`), ref, 'institution')
  }

  async tagId(ledger: Ledger, name: string): Promise<number> {
    const tags = await this.api.get<TagWithCount[]>(`/ledgers/${ledger.slug}/tags`)
    const key = norm(name).replace(/^#/, '')
    const tag = tags.find((t) => t.name === key)
    if (!tag) throw new ToolError(`There's no tag “${name}”. Tags: ${tags.map((t) => `#${t.name}`).join(', ') || '(none yet)'}.`)
    return tag.id
  }

  /** Today in the app's time zone. */
  async today(): Promise<string> {
    return (await (this.settings ??= this.api.get<Settings>('/settings'))).today
  }
}

// Views: what tools return. Names next to ids, amounts in cents and formatted. -------------

/** A ledger's share of a split payment. */
export const shareView = z.object({
  ledger: z.string().describe('The ledger it’s given to, by slug.'),
  amountMinor: z.number().describe('Cents, above zero: what that ledger counts as paid onto the account.'),
  amount: z.string(),
})

export const transactionView = z.object({
  id: z.number(),
  date: z.string(),
  time: z.string().nullable().describe('Its time of day (HH:MM, local), when known.'),
  payee: z.string(),
  name: z.string().nullable().describe('What it is, like “Suitcase”: its recurring item’s name for a payment of one.'),
  amountMinor: z.number().describe('Cents; negative is money out.'),
  amount: z.string().describe('Formatted, e.g. "-$84.32".'),
  account: z.string(),
  accountId: z.number(),
  category: z.string().nullable(),
  categoryId: z.number().nullable(),
  needsReview: z.boolean().describe('The category is a suggestion waiting to be accepted or changed.'),
  suggestedBy: z.enum(['history', 'ai']).nullable(),
  notes: z.string().nullable(),
  tags: z.array(z.string()),
  pending: z.boolean(),
  isTransfer: z.boolean().describe('Bonded to its other side, or waiting for it.'),
  transferAccount: z.string().nullable().describe('A transfer’s other account: its other side’s, or the one it waits for. Null when it isn’t a transfer: an expense or an income.'),
  transferAccountId: z.number().nullable(),
  transferLedger: z
    .string()
    .nullable()
    .describe('The ledger that holds the other side, by slug, when it isn’t this one: two records, one in each ledger, linked as a transfer. `transferAccount` is an account of that ledger. Null otherwise, and for a key that can’t use that ledger.'),
  transferWaiting: z.boolean().describe('It names its other account, and the other side isn’t there yet: it bonds when the bank sends it.'),
  transferOutside: z
    .boolean()
    .describe('A transfer with an account not in Chipmunk: money to or from an account the app doesn’t keep. It is in a transfer category and has no other side (`isTransfer` is false). It follows its category’s Exclude from totals switch like any record, or `counting` set by hand.'),
  transferFeeMinor: z.number().describe('This side’s fee in cents, 0 or more. `amountMinor` counts it. Reports have no line for it: a side that counts counts it in `amountMinor`.'),
  transferFee: z.string(),
  transferDiscountMinor: z.number().describe('This side’s discount in cents, 0 or more. `amountMinor` counts it. See `transferFeeMinor`.'),
  transferDiscount: z.string(),
  notCounted: z.boolean().describe('`counting` is `exclude`: the older way to read it.'),
  counting: z
    .enum(COUNTING)
    .describe('`category`: it follows its category’s Exclude from totals switch. `exclude`: set by hand to be left out of spending and income. `include`: set by hand to count. Always `category` on a transfer inside the ledger.'),
  counted: z
    .boolean()
    .describe('It counts in this ledger’s spending or income (any part of it). A transfer inside the ledger, a share of a split payment and one that looks like a transfer never count. A transfer with another ledger counts when its category’s switch is off or it is set to `include`: money out as spending, money in as income.'),
  transferHint: z
    .boolean()
    .describe('The app thinks it is one half of a transfer whose other side isn’t there. It has no category and isn’t counted until it is linked to the other account (`transferAccount`), given a category, or said not to be one (`transferHint: false` in update_transaction).'),
  adjustment: z
    .boolean()
    .describe('A balance adjustment: the record record_balance adds on an account that isn’t shared, for the difference from its balance that day. It has no category, is never counted in any report, and is part of the account’s balance. Only its date, amount, name, payee, notes and tags change. Delete it to take it back.'),
  links: z
    .array(
      z.object({
        kind: z.enum(['refund', 'payback']),
        transactionId: z.number().nullable().describe('The linked record. Null when it is in a ledger this key can’t use: then only the link and its amount are told.'),
        ledger: z.string().nullable().describe('The ledger that holds the linked record, by slug, when it isn’t this one. Null otherwise, and for a ledger this key can’t use.'),
        amount: z.string(),
      }),
    )
    .describe(
      'Refunds (from the merchant) and paybacks (someone’s share of a bill you paid). For money in: the purchases or bills it pays back, and how much of it goes to each. Linked in full to one in this ledger, it has that one’s category. For money out: what paid it back. A link with a record in another ledger counts in the ledger of the purchase or bill.',
    ),
  externalId: z.string().nullable(),
  split: z
    .object({
      part: z
        .enum(['payment', 'given', 'share'])
        .describe(
          'payment: a card payment on a shared account, split between the ledgers that have it. given: the row beside it, for what the other ledgers got. share: this ledger’s share of a payment another ledger holds.',
        ),
      keptMinor: z.number().nullable().describe('For the payment: what this ledger keeps of it, in cents. Null otherwise.'),
      shares: z.array(shareView).describe('What each other ledger gets. Empty for a share.'),
      from: z.string().nullable().describe('For a share: the ledger that holds the payment, by slug. Null otherwise.'),
    })
    .nullable()
    .describe('How it’s split between the ledgers that share its account (split_transaction). Null when it isn’t part of a split.'),
  parts: z
    .array(z.object({ category: z.string().nullable(), categoryId: z.number().nullable(), amountMinor: z.number(), amount: z.string(), note: z.string().nullable() }))
    .nullable()
    .describe(
      'Its parts when it’s split into categories (split_by_category), which add up to its amount: reports count each part in its own category, and `category` is its largest part’s. Null when it isn’t. Not the same as `split`.',
    ),
})
export type TransactionView = z.output<typeof transactionView>

export const viewShares = (shares: Array<{ ledger: { slug: string }; amountMinor: number }>, currency?: string) =>
  shares.map((s) => ({ ledger: s.ledger.slug, amountMinor: s.amountMinor, amount: money(s.amountMinor, currency) }))

function viewSplit(t: Transaction): TransactionView['split'] {
  const s = t.split
  if (!s) return null
  if (s.part === 'share') return { part: s.part, keptMinor: null, shares: [], from: s.from.slug }
  return { part: s.part, keptMinor: s.part === 'payment' ? s.keptMinor : null, shares: viewShares(s.shares, t.currency), from: null }
}

export function viewTransaction(t: Transaction, lk: Lookups): TransactionView {
  return {
    id: t.id,
    date: t.date,
    time: t.datetime?.slice(11, 16) ?? null,
    payee: t.payee,
    name: t.name,
    amountMinor: t.amountMinor,
    amount: money(t.amountMinor, t.currency),
    account: lk.accountName(t.accountId),
    accountId: t.accountId,
    category: lk.categoryName(t.categoryId),
    categoryId: t.categoryId,
    needsReview: t.needsReview,
    suggestedBy: t.needsReview && (t.categorySource === 'ai' || t.categorySource === 'history') ? t.categorySource : null,
    notes: t.notes,
    tags: t.tags.map((x) => x.name),
    pending: t.status === 'pending',
    isTransfer: t.transferPairId !== null || t.transferWaiting,
    transferAccount: t.transferAccountId === null ? null : lk.accountName(t.transferAccountId),
    transferAccountId: t.transferAccountId,
    transferLedger: t.transferLedger?.slug ?? null,
    transferWaiting: t.transferWaiting,
    transferOutside: t.transferOutside,
    transferFeeMinor: t.transferFeeMinor,
    transferFee: money(t.transferFeeMinor, t.currency),
    transferDiscountMinor: t.transferDiscountMinor,
    transferDiscount: money(t.transferDiscountMinor, t.currency),
    notCounted: t.notCounted,
    counting: t.counting,
    counted: t.counted,
    transferHint: t.transferHint,
    adjustment: t.adjustment,
    links: t.links.map((l) => ({ kind: l.kind, transactionId: l.transactionId, ledger: l.ledger?.slug ?? null, amount: money(l.amountMinor, t.currency) })),
    externalId: t.externalId,
    split: viewSplit(t),
    parts: t.parts && t.parts.map((p) => ({ category: lk.categoryName(p.categoryId), categoryId: p.categoryId, amountMinor: p.amountMinor, amount: money(p.amountMinor, t.currency), note: p.note })),
  }
}

/** "split: Family $80.00, keeps $20.00", "share of a Personal payment": a split row's part, in words. */
function splitWords(t: TransactionView): string {
  const s = t.split
  if (!s) return ''
  if (s.part === 'share') return `share of a payment in ${s.from}`
  const shares = s.shares.map((x) => `${x.ledger} ${x.amount}`).join(', ')
  return s.part === 'payment' ? `split: ${shares}, keeps ${money(s.keptMinor ?? 0)}` : `given to ${shares}`
}

/** One line per transaction for the text part of a result. */
export function transactionLine(t: TransactionView): string {
  const cat = t.adjustment
    ? 'balance adjustment'
    : t.parts
      ? `split by category: ${t.parts.map((p) => `${p.category ?? 'uncategorized'} ${p.amount}`).join(', ')}`
      : t.category
        ? `${t.category}${t.needsReview ? ` (suggested${t.suggestedBy ? ` from ${t.suggestedBy}` : ''})` : ''}`
        : 'uncategorized'
  const extra = [
    ...t.links.map((l) => `${l.kind} ${l.amount} ${t.amountMinor > 0 ? 'for' : 'from'} ${l.transactionId === null ? 'a record in another ledger' : `#${l.transactionId}${l.ledger ? ` in ${l.ledger}` : ''}`}`),
    t.tags.length ? t.tags.map((x) => `#${x}`).join(' ') : '',
    t.notes ? `“${t.notes}”` : '',
    t.pending ? 'pending' : '',
    t.transferAccount ? `transfer ${t.amountMinor < 0 ? 'to' : 'from'} ${t.transferAccount}${t.transferLedger ? ` in ${t.transferLedger}` : ''}${t.transferWaiting ? ', waiting for its other side' : ''}` : '',
    t.transferOutside ? 'transfer with an account not in Chipmunk' : '',
    t.transferFeeMinor ? `including fee ${t.transferFee}` : '',
    t.transferDiscountMinor ? `including discount ${t.transferDiscount}` : '',
    t.transferHint ? 'looks like a transfer' : '',
    // By hand, or by its category. Not said of linked money in: it can count in its bill's ledger and not in this one.
    // Nor of a balance adjustment, which is never counted and can't be set to.
    !t.adjustment && (t.counting === 'exclude' || (!t.counted && !t.isTransfer && !t.transferOutside && !t.transferHint && !t.split && !(t.amountMinor > 0 && t.links.length)))
      ? 'excluded from totals'
      : t.counted && (t.isTransfer || t.transferOutside)
        ? 'counts in totals'
        : '',
    splitWords(t),
  ]
    .filter(Boolean)
    .join(' · ')
  return `#${t.id} ${t.date}${t.time ? ` ${t.time}` : ''} ${t.payee}${t.name ? ` (${t.name})` : ''} ${t.amount} · ${cat} · ${t.account}${extra ? ` · ${extra}` : ''}`
}

export const accountView = z.object({
  id: z.number(),
  name: z.string(),
  type: z.string(),
  balanceMinor: z.number(),
  balance: z.string(),
  isLiability: z.boolean(),
  institution: z.string().describe('Where it’s held, e.g. a bank.'),
  archived: z.boolean(),
  transactionCount: z.number(),
  sharing: z
    .object({
      home: z.string().describe('The ledger new transactions from sync and CSV go to, and where the account’s settings and sharing are changed, by slug.'),
      isHome: z.boolean().describe('Whether this ledger is the home.'),
      ledgers: z.array(z.string()).describe('Every ledger that has the account, by slug, the home first.'),
      totalBalanceMinor: z.number().describe('The account’s balance across every ledger that has it, in cents: for a synced account, the bank’s. For a key limited to some ledgers, across the ledgers it can use only.'),
      totalBalance: z.string(),
    })
    .nullable()
    .describe(
      'How the account is shared between ledgers (share_account), or null when only this ledger has it. For a shared account `balance` and `transactionCount` are this ledger’s part: what it holds of the account.',
    ),
})

export function viewAccount(a: Account): z.output<typeof accountView> {
  return {
    id: a.id,
    name: a.name,
    type: a.type,
    balanceMinor: a.balanceMinor,
    balance: money(a.balanceMinor, a.currency),
    isLiability: a.isLiability,
    institution: a.institution,
    archived: a.archived,
    transactionCount: a.transactionCount,
    sharing: a.sharing && {
      home: a.sharing.home.slug,
      isHome: a.sharing.isHome,
      ledgers: a.sharing.ledgers.map((l) => l.slug),
      totalBalanceMinor: a.sharing.totalBalanceMinor,
      totalBalance: money(a.sharing.totalBalanceMinor, a.currency),
    },
  }
}

/** "#3 Visa at TD (credit): -$200.00 of -$500.00 · shared with family, its home is personal". `here` is the ledger it's listed in. */
export function accountLine(a: z.output<typeof accountView>, here: string): string {
  const s = a.sharing
  const shared = s ? ` of ${s.totalBalance} · shared with ${s.ledgers.filter((l) => l !== here).join(', ')}, its home is ${s.isHome ? 'this ledger' : s.home}` : ''
  return `#${a.id} ${a.name} at ${a.institution} (${a.type}${a.archived ? ', archived' : ''}): ${a.balance}${shared}`
}

export const categoryView = z.object({
  id: z.number(),
  name: z.string(),
  group: z.string().nullable(),
  kind: z
    .enum(CATEGORY_KINDS)
    .describe('`expense`, `income`, or `transfer`: for a transfer between two of your accounts or with an account not in Chipmunk (`transferOutside`), refused on any other transaction with no other account.'),
  isIncome: z.boolean().describe('`kind` is `income`.'),
  excludeFromTotals: z
    .boolean()
    .describe('Exclude from totals is on: its records are left out of spending and income, unless one is set to count (`counting: include`). On by default for a transfer category, off for the others. It doesn’t say the kind: read `kind`.'),
  labels: z.array(z.string()).describe('Your labels on it, such as Need or Want.'),
  archived: z.boolean(),
})

export function viewCategory(c: Category, lk: Pick<Lookups, 'groupName' | 'labelNames'>): z.output<typeof categoryView> {
  return {
    id: c.id,
    name: c.name,
    group: lk.groupName(c.groupId),
    kind: c.kind,
    isIncome: c.isIncome,
    excludeFromTotals: c.excludeFromTotals,
    labels: lk.labelNames(c.labelIds),
    archived: c.archived,
  }
}

export const ledgerView = z.object({
  name: z.string(),
  slug: z.string().describe('Pass as `ledger` to other tools.'),
  isDefault: z.boolean().describe('Used when a tool is called without `ledger`.'),
  archived: z.boolean(),
  accounts: z.number(),
  transactions: z.number(),
})
