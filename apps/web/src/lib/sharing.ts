import { statementBalance, type Account, type AccountTransaction, type Category, type MoveResult, type RoutedTransaction, type SharingChange, type Transaction, type TransactionListItem, type TransactionSplitShare } from '@chipmunk/shared'
import { money } from './format'
import { acrossName } from './transfer'

type LedgerRef = { slug: string; name: string }
type Split = NonNullable<Transaction['split']>

/** Names in a sentence: "Family", "Family and Trip", "Family, Trip and Cottage". */
export const listOf = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`)

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * The note for a ledger that changes a shared account's transactions without carrying its opening
 * and recorded balances: the ledger that does takes up the difference. "Visa is a shared account, so
 * Personal’s balance on it may change." Null when none of the accounts is one of those.
 */
export function sharedNote(accounts: Array<Account | undefined>, ledger: string): string | null {
  const byOpening = new Map<string, string[]>()
  for (const a of accounts) {
    if (!a?.sharing || a.sharing.opening.slug === ledger) continue
    const names = byOpening.get(a.sharing.opening.name) ?? []
    if (!names.includes(a.name)) names.push(a.name)
    byOpening.set(a.sharing.opening.name, names)
  }
  const notes = [...byOpening].map(([opening, names]) =>
    names.length === 1
      ? `${names[0]} is a shared account, so ${opening}’s balance on it may change.`
      : `${listOf(names)} are shared accounts, so ${opening}’s balance on them may change.`,
  )
  return notes.length ? notes.join(' ') : null
}

/** The ledgers every one of these accounts is shared with, or none when one of them isn't shared. */
export function commonLedgers(accounts: Array<Account | undefined>): LedgerRef[] {
  const [first, ...rest] = accounts
  if (!first?.sharing) return []
  return first.sharing.ledgers.filter((l) => rest.every((a) => a?.sharing?.ledgers.some((x) => x.slug === l.slug)))
}

/**
 * A balance in words, as the account's page and the server's notices say it: "$200.00 owed" on a
 * credit card or a loan ("$5.00 in credit" when it's the other way), the balance itself otherwise.
 */
export function balanceText(minor: number, account: Pick<Account, 'type' | 'isLiability'>): string {
  if (!account.isLiability) return money(minor)
  const owed = statementBalance(minor, account.type)
  return owed < 0 ? `${money(0 - owed)} in credit` : `${money(owed)} owed`
}

/**
 * What a ledger's delete, erase or archive does besides the action itself: the server's list ends
 * with the action's own line, which the dialog's title and the toast's already say.
 */
export const besidesAction = (changes: string[]) => changes.slice(0, -1)

/** The same, for the toast under its title once it's done. */
export const alsoDone = (changes: string[]) => besidesAction(changes).join(' ') || undefined

/** Whether a move takes a recurring item along or lets go of anything: said before it's confirmed. Its transfers and links are kept, which is no reason to ask. */
export const dropsAnything = (r: MoveResult) => r.dropped.waiting.length + r.dropped.recurring.length + r.recurringItems.length > 0

/** A recurring item that goes with its payments, in a sentence or two. */
function itemGoes(i: MoveResult['recurringItems'][number], from: string, to: string): string {
  const payments = i.payments === 1 ? 'its payment' : `its ${i.payments} payments`
  const goes = i.joined
    ? `${i.item} is a recurring item, so ${payments} ${i.payments === 1 ? 'goes' : 'go'} too, as ${i.payments === 1 ? 'a payment' : 'payments'} of ${to}’s own recurring item for it.`
    : `${i.item} is a recurring item, so ${payments} and the item go too${i.left && i.staysActive ? `, and the item is ended in ${to}` : ''}.`
  // One that also stays is active in the ledger with its newest payment.
  return i.left ? `${goes} ${count(i.left, 'payment')} ${i.left === 1 ? 'stays' : 'stay'} in ${from} with the item, which ${i.staysActive ? 'stays active' : 'is ended'} there.` : goes
}

/** What the matching of the ledger records went to found among them: "1 transfer, 2 refunds". Empty with nothing. */
const matchedWords = (m: MoveResult['matched']) =>
  [m.transfers && count(m.transfers, 'transfer'), m.refunds && count(m.refunds, 'refund'), m.payments && `${count(m.payments, 'card payment')} marked as looking like a transfer`].filter(Boolean).join(', ')

/** Records that don't keep their category in the ledger they go to, and the categories they had: said before a whole account moves. */
function recategorizedLine(n: number, had: string[], to: string): string {
  const one = n === 1
  return `${count(n, 'transaction')} ${one ? 'has' : 'have'} another category in ${to}, or none${had.length ? `: ${one ? 'it was' : 'they were'} in ${listOf(had)}` : ''}.`
}

/** The transfers and the refund and payback links of records that move, which are all kept: "2 transfers and 1 refund or payback link stay linked." Null with none. */
export function keptLine(transfers: number, links: number): string | null {
  const what = [transfers && count(transfers, 'transfer'), links && count(links, 'refund or payback link')].filter(Boolean)
  return what.length ? `${what.join(' and ')} ${transfers + links === 1 ? 'stays' : 'stay'} linked.` : null
}

/**
 * What a move takes along, keeps and lets go of, a sentence each, from its dry run. `from` and `to`
 * are the two ledgers' names.
 */
export function moveDrops(r: MoveResult, from: string, to: string): string[] {
  const { waiting, recurring } = r.dropped
  const items = [...new Set(recurring.map((x) => x.item))]
  const one = waiting.length === 1
  return [
    ...r.recurringItems.map((i) => itemGoes(i, from, to)),
    keptLine(r.transfers.length, r.links.length),
    waiting.length &&
      `${count(waiting.length, 'transfer')} ${one ? 'was' : 'were'} waiting for ${one ? 'its' : 'their'} other side on an account ${to} doesn’t have, and no longer ${one ? 'waits' : 'wait'}. ${one ? 'It keeps its' : 'They keep their'} transfer category.`,
    recurring.length && `${count(recurring.length, 'payment')} ${recurring.length === 1 ? 'comes' : 'come'} off ${listOf(items)}, which ${items.length === 1 ? 'stays' : 'stay'} in ${from}.`,
  ].filter((s): s is string => !!s)
}

/**
 * What moving a whole account to another ledger does to what the ledger it leaves has on it, a
 * sentence each, from the dry run. The server's notices say the rest (a recurring item that also
 * stays, and where it is active, transfers that stop waiting, the balances that go along).
 */
export function accountMoveLines(left: SharingChange['removed'][number], from: string, to: string): string[] {
  return [
    left.moved ? `${count(left.moved, 'transaction')} ${left.moved === 1 ? 'moves' : 'move'} to ${to}.` : `It has no transactions in ${from} to move.`,
    ...left.recurringItemsMoved.filter((i) => !i.left).map((i) => itemGoes(i, from, to)),
    left.recurringItems && `${count(left.recurringItems, 'recurring item')} ${left.recurringItems === 1 ? 'stays' : 'stay'} in ${from}, on no account.`,
    keptLine(left.transfers, left.links),
    left.recategorized && recategorizedLine(left.recategorized, left.recategorizedFrom, to),
    matchedWords(left.matched) && `${to}’s matching links among them: ${matchedWords(left.matched)}.`,
  ].filter((s): s is string => !!s)
}

/** Why a split payment and the rows of its split can't move: said where Move to… would be. */
export const MOVE_SPLIT = 'Undo the split to move it.'
/** The same, for a selection of several with one of those in it. */
export const MOVE_SPLIT_SELECTED = 'A split payment is selected. Undo the split to move it.'

/** "Netflix went to Family, where it’s a payment of Netflix family plan." for each new transaction a sync or an import sent to another ledger. */
export const routedLines = (routed: RoutedTransaction[]) => routed.map((r) => `${r.payee} went to ${r.ledger}, where it’s a payment of ${r.item}.`)

/** After a move: the recurring items that went along, the transfers and links that stay, and what the ledger they went to matched them with. */
export function moveSummary(r: MoveResult, to: string): string | undefined {
  const items = r.recurringItems.map((i) => i.item)
  const matched = matchedWords(r.matched)
  const said = [
    items.length && `The recurring ${items.length === 1 ? 'item' : 'items'} ${listOf(items)} went with ${items.length === 1 ? 'its' : 'their'} payments.`,
    keptLine(r.transfers.length, r.links.length),
    r.recurringDetached && `${r.recurringDetached} taken off a recurring item.`,
    matched && `Matched in ${to}: ${matched}.`,
  ].filter(Boolean)
  return said.length ? said.join(' ') : undefined
}

/** The ledgers a split gives shares to, and what they get together: "Shares for Family" and 8000. */
export function sharesFor(shares: TransactionSplitShare[]) {
  return { text: `Shares for ${listOf(shares.map((s) => s.ledger.name))}`, minor: shares.reduce((n, s) => n + s.amountMinor, 0) }
}

/** Shown on a split payment whose amount the bank lowered below what was given away. */
export const SHARES_OVER = 'The shares are more than the payment now'

/**
 * Why a row that's part of a split can't be changed here, in the words the server refuses it with.
 * `ledger`: this ledger's name.
 */
export function splitLock(split: Split, ledger: string): string {
  if (split.part === 'share') return `It’s ${ledger}’s share of a payment in ${split.from.name}. Change the split there.`
  if (split.part === 'given') return 'It’s what this ledger gave the others of a split payment. Change the split on the payment.'
  return 'It’s split between ledgers. Undo the split to change its date, account or payee, or to delete it.'
}

/** What a row of a split between ledgers is, said over its details. `ledger`: this ledger's name. */
export function splitHeading(split: Split, ledger: string): string {
  if (split.part === 'share') return `Share of a ${split.from.name} payment`
  if (split.part === 'given') return `${sharesFor(split.shares).text} of a split payment`
  return `Split between ledgers: ${[...split.shares.map((x) => `${x.ledger.name} ${money(x.amountMinor)}`), `${ledger} keeps ${money(split.keptMinor)}`].join(', ')}`
}

/** What a split row shows as in a list, in place of its payee: whose payment it's a share of, or who its shares are for. */
export function splitTitle(tx: Pick<Transaction, 'split'>): string | null {
  if (tx.split?.part === 'share') return `Share of a ${tx.split.from.name} payment`
  if (tx.split?.part === 'given') return sharesFor(tx.split.shares).text
  return null
}

/**
 * The given rows of a list that sit under their payment there, by the payment's id. A given row has
 * its payment's account and date, and the same shares. One whose payment isn't listed (a filter left
 * it out) has no entry, and shows as a row of its own.
 */
export function givenUnder<T extends Pick<Transaction, 'id' | 'accountId' | 'date' | 'split'>>(items: T[]): Map<number, T> {
  const key = (t: T, shares: TransactionSplitShare[]) => JSON.stringify([t.accountId, t.date, shares.map((s) => [s.ledger.slug, s.amountMinor])])
  const given = new Map<string, T[]>()
  for (const t of items) {
    if (t.split?.part !== 'given') continue
    const k = key(t, t.split.shares)
    given.set(k, [...(given.get(k) ?? []), t])
  }
  const out = new Map<number, T>()
  if (!given.size) return out
  for (const t of items) {
    if (t.split?.part !== 'payment') continue
    const row = given.get(key(t, t.split.shares))?.shift()
    if (row) out.set(t.id, row)
  }
  return out
}

/**
 * A list, newest first, with each split payment's given row folded under its payment: the rows to
 * show, the given row under each payment, the payment each hidden given row sits under, and what to
 * add to a row's running balance. The hidden given row counts as coming right after its payment, so
 * the payment and every row listed between the two show a balance with the given amount in it.
 */
export function foldGiven<T extends Pick<Transaction, 'id' | 'accountId' | 'date' | 'split' | 'amountMinor'>>(all: T[]) {
  const under = givenUnder(all)
  const paymentOf = new Map<number, number>()
  const shift = new Map<number, number>()
  if (!under.size) return { items: all, under, paymentOf, shift }
  const at = new Map(all.map((t, i) => [t.id, i]))
  for (const [paymentId, given] of under) {
    paymentOf.set(given.id, paymentId)
    const [p, g] = [at.get(paymentId)!, at.get(given.id)!]
    // Listed above its payment, the given row is missing from the payment's balance and the ones
    // between. Listed below it, it's in the ones between, which come before it now.
    const [from, to, by] = g < p ? [g + 1, p, given.amountMinor] : [p + 1, g - 1, -given.amountMinor]
    for (let i = from; i <= to; i++) shift.set(all[i]!.id, (shift.get(all[i]!.id) ?? 0) + by)
  }
  return { items: all.filter((t) => !paymentOf.has(t.id)), under, paymentOf, shift }
}

/**
 * A row of a transactions list. `across`: it's a row of a shared account's All ledgers list, as that
 * list has it, with the ledger that holds it.
 */
export type ListRow = TransactionListItem & { across?: AccountTransaction }

/**
 * A row of a shared account's All ledgers list as a row the transactions list reads. A row this
 * list sends is its ledger's record in full, with the account's total after it. One whose record
 * didn't come says less: what it leaves out is empty here (no category id, links or transfer, which it shows from `across`).
 */
export function toListRow(row: AccountTransaction, accountId: number): ListRow {
  if (row.transaction) return { ...row.transaction, balanceAfterMinor: row.balanceAfterMinor, across: row }
  return {
    id: row.id,
    accountId,
    date: row.date,
    datetime: row.datetime,
    amountMinor: row.amountMinor,
    currency: row.currency,
    payee: row.payee,
    payeeKey: '',
    payeeName: row.payeeName,
    payeeNameRule: null,
    name: row.name,
    categoryId: null,
    categorySource: null,
    categoryConfidence: null,
    needsReview: false,
    notes: row.notes,
    recurringItemId: null,
    transferPairId: null,
    transferLedger: null,
    transferEntered: false,
    transferMatched: false,
    transferPairAdded: false,
    transferAccountId: null,
    transferWaiting: false,
    transferFeeMinor: row.transferFeeMinor,
    transferDiscountMinor: row.transferDiscountMinor,
    notCounted: false,
    counting: 'category',
    counted: false,
    transferOutside: false,
    transferHint: false,
    adjustment: false,
    links: [],
    bankCategory: null,
    status: row.status,
    origin: row.origin,
    externalId: null,
    correctedAt: null,
    // Another ledger's tags come by name only: these ids are just keys for the list.
    tags: row.tags.map((name, i) => ({ id: -1 - i, name, color: null })),
    split: row.split && { part: 'payment', ...row.split },
    parts: null,
    createdAt: '',
    updatedAt: '',
    balanceAfterMinor: row.balanceAfterMinor,
    across: row,
  }
}

/** Another ledger's category in the All ledgers list, for its badge: one split into categories says so, as its mark does in a ledger's own list. */
export const categoryAcross = (row: AccountTransaction) => ({ name: row.splitByCategory ? 'Split by category' : row.category, color: row.categoryColor })

/** Another ledger's transfer in the All ledgers list: its other account, with the other side's ledger when that isn't the row's own ("Joint · Trip"). */
export function transferAcross(row: AccountTransaction) {
  const ledger = row.transfer?.ledger && row.transfer.ledger.slug !== row.ledger.slug ? row.transfer.ledger : null
  return { name: acrossName(row.transfer?.account?.name, ledger), ledger }
}

/**
 * A row of the All ledgers list that can only be looked at: its ledger isn't one of `usable` (the
 * slugs of the ledgers the caller can use that aren't archived), or its record didn't come.
 */
export const lookOnly = (row: AccountTransaction | undefined, usable: string[]) => !!row && (!row.transaction || !usable.includes(row.ledger.slug))

/** A look-only row of the All ledgers list: why it can't be changed. */
export const heldElsewhere = (row: AccountTransaction) => `In ${row.ledger.name}, which is archived. It can’t be changed.`

/** A selection's ids by the ledger that holds each row, for one request to each. Undefined: the list's own ledger (not an All ledgers list). */
export function idsByLedger(rows: Array<Pick<ListRow, 'id' | 'across'>>): Map<string | undefined, number[]> {
  const out = new Map<string | undefined, number[]>()
  for (const r of rows) out.set(r.across?.ledger.slug, [...(out.get(r.across?.ledger.slug) ?? []), r.id])
  return out
}

/** The ids of the categories every one of these ledgers' lists has turned on: what rows of them all can be set to. None while a list hasn't come. */
export function commonCategoryIds(lists: Array<Array<Pick<Category, 'id' | 'archived'>> | undefined>): Set<number> {
  const [first, ...rest] = lists.map((l) => new Set((l ?? []).filter((c) => !c.archived).map((c) => c.id)))
  return new Set([...(first ?? [])].filter((id) => rest.every((l) => l.has(id))))
}

/** A split payment's shares in the All ledgers list: each ledger's, and what the ledger that holds it keeps. */
export function sharesAcross(row: AccountTransaction) {
  return row.split ? [...row.split.shares.map((s) => ({ name: s.ledger.name, minor: s.amountMinor })), { name: `${row.ledger.name} keeps`, minor: row.split.keptMinor }] : []
}
