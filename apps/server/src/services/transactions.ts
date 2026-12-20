import {
  accountTypeInfo,
  addDays,
  formatMoney,
  isEmptyFilter,
  payeeSimilarity,
  TRANSFER_PAYEE,
  transferNaming,
  type BulkResult,
  type CategorySource,
  type Counting,
  type LinkCandidate,
  type LinkedTransaction,
  type LinkKind,
  type Tag,
  type TransactionLink,
  type PayeeNaming,
  type RecurringPaymentCandidate,
  type Transaction,
  type TransactionDays,
  type TransactionPage,
  type TransactionSpan,
  type TransferCandidate,
  type AccountTransaction,
  type AccountTransactionPage,
} from '@chipmunk/shared'
import type { z } from 'zod'
import type { bulkUpdateSchema, transactionCreateSchema, transactionDaysQuerySchema, transactionQuerySchema, transactionUpdateSchema, transferCandidatesQuerySchema } from '@chipmunk/shared'
import { HTTPException } from 'hono/http-exception'
import { badRequest, notFound } from '../lib/http'
import type { AccountTransactionRow, OtherSide, SplitShare } from './account-rows'
import { currentParts, getAccount, usableTotal } from './accounts'
import { diff, recordActivity, type ActivityActor } from './activity'
import { COUNTABLE, countable, EXCLUDED, IS_INCOME, IS_SPENDING } from './totals'
import { listScope, positional, textLike } from './filters'
import { ADJUSTMENT_ONLY, checkParts, isSplitIntoCategories, learnOwn, partsFor, saveParts, setParts } from './category-splits'
import { heldForReview, historySuggestion, learn, suggestCategory, type SuggestionResult } from './categorize'
import { upsertTags } from './categories'
import type { UsableLedgers } from './bank/service'
import type { AppContext, CtxOf } from './context'
import { payeeKeyOf, payeeNamerFor } from './payee-namer'
import { guardLinksAcross, linksFor, releaseLinksAcross, sumLinksAcross } from './links'
import { bond, bondNamed, isPersonTransfer, releaseLinks, setTransferCategory, transferCandidates, transferCategoryId } from './matching'
import { addPayment, cadenceInfo, getRecurring, giveBackPaidBefore, matchRecurring, paidOff, recalculateRecurring, setItemCategory, settleTransferSide, updateRecurring } from './recurring'
import { checkSplitEdit, refuseSplitDelete, splitPartOf, splitsFor, type SplitEdit } from './splits'

type CreateInput = z.output<typeof transactionCreateSchema>
type UpdateInput = z.output<typeof transactionUpdateSchema>
type QueryInput = z.output<typeof transactionQuerySchema>
type BulkInput = z.output<typeof bulkUpdateSchema>

interface TxRow {
  id: number
  account_id: number
  date: string
  amount_minor: number
  currency: string
  payee: string
  payee_key: string
  /** Its own name; `item_name` is its recurring item's (see ROW). */
  name: string | null
  item_name: string | null
  datetime: string | null
  /** Its place in the order transactions are listed (see SORT_KEY). */
  sort_key: string
  category_id: number | null
  category_source: CategorySource | null
  category_confidence: number | null
  needs_review: number
  notes: string | null
  recurring_item_id: number | null
  transfer_pair_id: number | null
  transfer_fee_minor: number
  transfer_discount_minor: number
  transfer_account_id: number | null
  not_counted: number
  included: number
  /** It counts in this ledger's totals: any line of it does (see ROW). */
  counts: number
  transfer_hint: number
  transfer_linked: number
  bank_category: string | null
  /** The other side's origin and account, for a transfer (see ROW). */
  pair_origin: 'manual' | 'import' | 'sync' | null
  pair_account_id: number | null
  /** The other side was there before this record was (see ROW). */
  pair_older: number | null
  status: 'cleared' | 'pending'
  origin: 'manual' | 'import' | 'sync'
  external_id: string | null
  corrected_at: string | null
  deleted_at: string | null
  /** The payment it's a split row of (see ROW for `split_payment`). */
  split_of: number | null
  /** It's a payment that's split: its given row is beside it (see ROW). */
  split_payment: number
  /** A transfer with an account not in Chipmunk (see ROW). */
  outside: number
  /** A balance adjustment (accounts.ts updateBalance). */
  adjustment: number
  created_at: string
  updated_at: string
}

/**
 * What's taken to come last in a day, without a time of day. On a bank account that's money out, so a
 * balance doesn't dip below zero because the pay came in after the bills. On a credit card it's money
 * in: a refund or a payment comes after the spending it pays back.
 */
const LATE = `(CASE WHEN t.account_id IN (SELECT id FROM ledger_accounts WHERE ledger_id = @ledger AND type = 'credit') THEN t.amount_minor > 0 ELSE t.amount_minor < 0 END)`

/**
 * A transaction's place in the list, oldest first, as one string (and the paging cursor): its date; then,
 * that day, the ones without a time of day that come first (money in on a bank account, money out on a
 * credit card), then ones with a time in time order, then the rest without one (see LATE); then the
 * order they were added. A pending one comes after every posted one, whatever their dates (a "p"
 * before its date, which sorts after any digit): on top of a list, newest first, and the last ones an
 * account's running balance counts.
 */
const SORT_KEY = `(CASE WHEN t.status = 'pending' THEN 'p' ELSE '' END || t.date || '|' || CASE WHEN t.datetime IS NOT NULL THEN 1 WHEN ${LATE} THEN 2 ELSE 0 END || '|' || coalesce(t.datetime, '') || '|' || printf('%012d', t.id))`

/**
 * A transaction row with its transfer's other side's origin, which says whether the two are kept in step
 * (one the bank knows, with a bank id, is the bank's: a sync adopts a row entered here and leaves its origin),
 * its recurring item's name, its place in the list (SORT_KEY), whether it's a payment that's split
 * between ledgers (its given row is held where it is: splits.ts), and whether it counts in totals:
 * any of its own lines does (totals.ts), a part's or what's left of it after its links, and whether
 * it's an outside transfer: in a transfer category with no other side, and no share of a split payment.
 */
const ROW = `t.*, (SELECT CASE WHEN p.external_id IS NOT NULL THEN 'sync' ELSE p.origin END FROM transactions p WHERE p.id = t.transfer_pair_id AND p.ledger_id = t.ledger_id) AS pair_origin,
  (SELECT p.account_id FROM transactions p WHERE p.id = t.transfer_pair_id AND p.ledger_id = t.ledger_id) AS pair_account_id,
  (SELECT p.created_at < t.created_at FROM transactions p WHERE p.id = t.transfer_pair_id AND p.ledger_id = t.ledger_id) AS pair_older,
  (SELECT r.title FROM recurring_items r WHERE r.id = t.recurring_item_id AND r.ledger_id = t.ledger_id) AS item_name, ${SORT_KEY} AS sort_key,
  EXISTS (SELECT 1 FROM transactions g WHERE g.ledger_id = t.ledger_id AND g.split_of = t.id) AS split_payment,
  EXISTS (SELECT 1 FROM transaction_lines x LEFT JOIN ledger_categories xc ON xc.id = x.category_id AND xc.ledger_id = x.ledger_id
    WHERE x.ledger_id = t.ledger_id AND x.id = t.id AND ${countable('x', 'xc')}) AS counts,
  (t.transfer_pair_id IS NULL AND t.transfer_account_id IS NULL AND t.split_of IS NULL
    AND t.category_id IN (SELECT id FROM ledger_categories WHERE ledger_id = t.ledger_id AND exclude_from_totals = 1)) AS outside`

/** Not a split row, nor a payment that's split: the rows a link or a recurring item can take. */
const UNSPLIT = 't.split_of IS NULL AND NOT EXISTS (SELECT 1 FROM transactions g WHERE g.ledger_id = t.ledger_id AND g.split_of = t.id)'

/** Entered by hand, and not a record the bank knows: a sync adopts a row entered here and leaves its origin. */
const handEntered = (row: Pick<TxRow, 'origin' | 'external_id'>) => row.origin === 'manual' && row.external_id === null
/**
 * Its other side is a hand-entered record the app added for the transfer: it has no meaning alone, and goes when the transfer ends.
 * Not one that was there before a bank's or a file's record came: a pair from before pairs said how they were made
 * (transfer_linked is 0 on all of those), where you entered your side first and the bank's record was bonded to it.
 * Never another ledger's record (pair_origin is read in this ledger only): across ledgers a transfer is always two records and a link.
 */
const pairAdded = (row: TxRow) => !!row.transfer_pair_id && row.pair_origin === 'manual' && !row.transfer_linked && !(row.pair_older && !handEntered(row))
/**
 * A transfer you entered as one (both sides hand-entered, the other one added by the app) is one thing:
 * its sides stay in step, and go together. A matched one (a side from a bank or a file, or two records
 * that were both there and got linked) is two records and a link.
 */
const isEnteredTransfer = (row: TxRow) => handEntered(row) && pairAdded(row)

/** A side's transfer amount, from its total (what hits the account), fee and discount: more than zero for a transfer. */
const transferAmount = (totalMinor: number, feeMinor: number, discountMinor: number) =>
  totalMinor < 0 ? -totalMinor - feeMinor + discountMinor : totalMinor + feeMinor - discountMinor
/** A side's total from the transfer's amount: money out is the amount plus its fee less its discount, money in the amount less its fee plus its discount. */
const sideTotal = (amountMinor: number, out: boolean, feeMinor: number, discountMinor: number) =>
  out ? -(amountMinor + feeMinor - discountMinor) : amountMinor - feeMinor + discountMinor
const NEW_OR_CHOSEN = 'Choose a record as the other side, or ask for a new one, not both.'
const NEW_NEEDS_ACCOUNT = 'Say which account the other side is in.'
const NOTHING_TO_TRANSFER = 'The fee and discount leave nothing to transfer. A transfer’s amount is more than zero.'
const TRANSFER_CATEGORY_ONLY =
  'A transfer category is for a transfer. Make this a transfer with its other account, or with an account not in Chipmunk, or pick an expense or income category.'
const IN_OR_OUTSIDE = 'A transfer is with an account in Chipmunk or with one that isn’t, not both.'
const TRANSFERS_CATEGORY = 'A transfer’s category is a transfer category, like Transfer.'
/**
 * What a service needs to write a transfer's other side in another ledger: that ledger's context,
 * and who acts, for its activity log. Without it nothing is linked or let go across ledgers.
 */
export interface Across {
  ctxOf: CtxOf
  actor: ActivityActor
}
const NEEDS_BOTH =
  'This record is linked as a transfer with a record in another ledger. Changing, unlinking or deleting it needs a key that can use both ledgers, or do it in the app.'
const RESTORE_NEEDS_BOTH = 'This record was deleted as a transfer with a record in another ledger. Restoring it needs a key that can use both ledgers, or do it in the app.'
const SHARE_NEVER_COUNTS = 'A share of a split payment never counts, so it can’t be set to count.'
const NOT_THIS_KEYS = 'This key can’t use the ledger that record or account is in, so it can’t link a transfer there. Use a key that can use both ledgers, or do it in the app.'
const forbidden = (message: string): never => {
  throw new HTTPException(403, { message })
}
/** The caller may use that ledger (ctx.usable: a key limited to some ledgers). */
const mayUse = (ctx: AppContext, ledgerId: string) => !ctx.usable || ctx.usable.includes(ledgerId)
/** Another ledger's context for this caller: what it shows of further ledgers goes by the same key. */
const ctxThere = (ctx: AppContext, across: Across, ledgerId: string): AppContext => ({ ...across.ctxOf(ledgerId), usable: ctx.usable })

/** A record's state as its two columns have it, and the two columns for a state (never both 1). */
const countingOf = (r: Pick<TxRow, 'not_counted' | 'included'>): Counting => (r.not_counted ? 'exclude' : r.included ? 'include' : 'category')
const setCounting = (ctx: AppContext, id: number, c: Counting) =>
  ctx.q.run(
    "UPDATE transactions SET not_counted = ?, included = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND ledger_id = @ledger",
    c === 'exclude' ? 1 : 0,
    c === 'include' ? 1 : 0,
    id,
  )
/** Its other side is a record another ledger holds: the one transfer whose side a ledger can count. */
const pairedElsewhere = (ctx: AppContext, r: Pick<TxRow, 'transfer_pair_id'>) =>
  !!r.transfer_pair_id && !ctx.q.pluck('SELECT 1 FROM transactions WHERE ledger_id = @ledger AND id = ?', r.transfer_pair_id)

/** A transfer category. Being in one doesn't make a row a transfer: its other side, or the account it names, does. */
export const isTransferCategory = (ctx: AppContext, categoryId: number | null) =>
  categoryId !== null && !!ctx.q.pluck('SELECT 1 FROM ledger_categories WHERE ledger_id = @ledger AND exclude_from_totals = 1 AND id = ?', categoryId)
/** The account syncs with a bank into this ledger: a row for it can still arrive. */
const isSynced = (ctx: AppContext, accountId: number) =>
  !!ctx.q.pluck(
    'SELECT 1 FROM bank_accounts b JOIN ledger_accounts a ON a.id = b.account_id AND a.ledger_id = @ledger AND a.home_ledger_id = @ledger WHERE b.account_id = ?',
    accountId,
  )
/** Money in that's the refund of one purchase (and linked to nothing else): it has that one's name. Not of a purchase another ledger holds: it has its own name. */
export const isRefundOfOne = (ctx: AppContext, id: number) =>
  !!ctx.q.pluck(
    `SELECT count(*) = 1 AND min(l.kind) = 'refund' AND count(b.id) = 1 FROM transaction_links l JOIN transactions t ON t.id = l.money_in_id
       LEFT JOIN transactions b ON b.id = l.money_out_id AND b.ledger_id = t.ledger_id
     WHERE t.ledger_id = @ledger AND t.id = ?`,
    id,
  )

function tagsFor(ctx: AppContext, ids: number[]): Map<number, Tag[]> {
  const map = new Map<number, Tag[]>()
  if (!ids.length) return map
  const rows = ctx.q.all<Tag & { txId: number }>(
    `SELECT tt.transaction_id AS txId, g.id, g.name, g.color FROM transaction_tags tt
     JOIN tags g ON g.id = tt.tag_id
     WHERE g.ledger_id = @ledger AND tt.transaction_id IN (SELECT value FROM json_each(?))
     ORDER BY g.name`,
    JSON.stringify(ids),
  )
  for (const { txId, ...tag } of rows) {
    const list = map.get(txId) ?? []
    list.push(tag)
    map.set(txId, list)
  }
  return map
}

function toDTO(r: TxRow, tags: Tag[], links: TransactionLink[], payee: PayeeNaming, split: Transaction['split'], parts: Transaction['parts'], far: OtherSide | undefined): Transaction {
  return {
    id: r.id,
    accountId: r.account_id,
    date: r.date,
    amountMinor: r.amount_minor,
    currency: r.currency,
    payee: r.payee,
    payeeKey: r.payee_key,
    // What it's called: by the payee name rules, worked out as it's read.
    payeeName: payee.name,
    payeeNameRule: payee.ruleId,
    datetime: r.datetime,
    // Like its category: a recurring item's payments share the item's name (one without a name leaves theirs).
    name: r.item_name ?? r.name,
    categoryId: r.category_id,
    categorySource: r.category_source,
    categoryConfidence: r.category_confidence,
    needsReview: !!r.needs_review,
    notes: r.notes,
    recurringItemId: r.recurring_item_id,
    transferPairId: r.transfer_pair_id,
    transferLedger: far ? { slug: far.slug, name: far.name } : null,
    transferEntered: isEnteredTransfer(r),
    transferMatched: !!r.transfer_pair_id && !isEnteredTransfer(r),
    transferPairAdded: pairAdded(r),
    transferAccountId: (r.transfer_pair_id ? (r.pair_account_id ?? far?.accountId) : null) ?? r.transfer_account_id,
    transferWaiting: !r.transfer_pair_id && r.transfer_account_id !== null,
    transferFeeMinor: r.transfer_fee_minor,
    transferDiscountMinor: r.transfer_discount_minor,
    notCounted: !!r.not_counted,
    counting: countingOf(r),
    counted: !!r.counts,
    transferOutside: !!r.outside,
    transferHint: !!r.transfer_hint,
    adjustment: !!r.adjustment,
    links,
    bankCategory: r.bank_category,
    status: r.status,
    origin: r.origin,
    externalId: r.external_id,
    correctedAt: r.corrected_at,
    tags,
    split,
    parts,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

/** Transactions as the API shows them: with their tags, links, payee names, splits between ledgers and parts by category. */
function dtos(ctx: AppContext, rows: TxRow[]): Transaction[] {
  const ids = rows.map((r) => r.id)
  const tags = tagsFor(ctx, ids)
  const links = linksFor(ctx, ids)
  const name = payeeNamerFor(ctx)
  const splits = splitsFor(
    ctx,
    rows.filter((r) => r.split_of !== null || r.split_payment).map((r) => ({ id: r.id, amount: r.amount_minor, splitOf: r.split_of, isPayment: !!r.split_payment })),
  )
  const parts = partsFor(ctx, ids)
  const accounts = accountNames(ctx, rows.some((r) => r.payee === TRANSFER_PAYEE))
  // An other side this ledger doesn't hold: where it is, for a caller who may use that ledger. Only when it names this record back.
  const elsewhere = new Map(ctx.accountWide.otherSides(rows.flatMap((r) => (r.transfer_pair_id && r.pair_account_id === null ? [r.transfer_pair_id] : []))).map((o) => [o.id, o]))
  const farOf = (r: TxRow) => {
    const o = elsewhere.get(r.transfer_pair_id ?? -1)
    return o && o.ledgerId !== ctx.ledger.id && o.pairId === r.id && mayUse(ctx, o.ledgerId) ? o : undefined
  }
  const payee = (r: TxRow, far: OtherSide | undefined) =>
    transferNaming(name(r.payee), r.payee, r.amount_minor, far ? `${far.accountName} · ${far.name}` : r.outside ? OUTSIDE_NAME : accounts.get((r.transfer_pair_id ? r.pair_account_id : null) ?? r.transfer_account_id ?? -1))
  return rows.map((r) => {
    const far = farOf(r)
    return toDTO(r, tags.get(r.id) ?? [], links.get(r.id) ?? [], payee(r, far), splits.get(r.id) ?? null, parts.get(r.id) ?? null, far)
  })
}

/** What a transfer with an account not in Chipmunk has where the other account's name would be. */
const OUTSIDE_NAME = 'an account not in Chipmunk'

/** The ledger's accounts' names by id, read only when a row is called by one (transferNaming). */
const accountNames = (ctx: AppContext, needed: boolean) =>
  new Map(needed ? ctx.q.all<{ id: number; name: string }>('SELECT id, name FROM ledger_accounts WHERE ledger_id = @ledger').map((a) => [a.id, a.name] as const) : [])

/** A row kept only for its bank id (bank_id_only) is no transaction of the ledger's: not found, deleted ones included or not. */
function getRow(ctx: AppContext, id: number, includeDeleted = false): TxRow {
  const row = ctx.q.get<TxRow>(`SELECT ${ROW} FROM transactions t WHERE t.id = ? AND t.ledger_id = @ledger AND t.bank_id_only = 0`, id)
  if (!row || (!includeDeleted && row.deleted_at)) notFound('Transaction not found')
  return row
}

/**
 * The transaction in `accountId` that has this external id, if any (deleted ones included). An
 * external id is the account's, in every ledger that has it: when another ledger holds that
 * transaction (a shared account's), it's a 409 that doesn't say which one it is. So is one an account
 * split off from it has, which a ledger kept when it stopped sharing it, and one that went with
 * such an account or with a ledger (a row kept only for its bank id): it can't be restored.
 */
export function findByExternalId(ctx: AppContext, accountId: number, externalId: string) {
  const row = ctx.q.get<{ id: number; deletedAt: string | null; bankIdOnly: number }>(
    'SELECT id, deleted_at AS deletedAt, bank_id_only AS bankIdOnly FROM transactions WHERE ledger_id = @ledger AND account_id = ? AND external_id = ?',
    accountId,
    externalId,
  )
  if (row?.bankIdOnly) throw new HTTPException(409, { message: 'This transaction went with the account or ledger that had it' })
  if (row) return { id: row.id, deleted: !!row.deletedAt }
  const held = ctx.q.pluck('SELECT 1 FROM ledger_accounts WHERE ledger_id = @ledger AND id = ?', accountId) ? ctx.accountWide.holder(accountId, externalId) : undefined
  if (held?.frozen) throw new HTTPException(409, { message: 'Another account has this transaction' })
  if (held) throw new HTTPException(409, { message: 'Another ledger has this transaction' })
  return null
}

/** The dates of the earliest and latest transactions (deleted ones aside). */
export function transactionSpan(ctx: AppContext): TransactionSpan {
  return ctx.q.get<TransactionSpan>('SELECT min(date) AS first, max(date) AS last FROM transactions WHERE ledger_id = @ledger AND deleted_at IS NULL')!
}

/** A refund looks back this far for purchases, unless you search. */
const REFUND_LOOKBACK_DAYS = 183
/** A payback looks for bills this far before it, and this far after (a friend can pay before the bill posts). */
const PAYBACK_BEFORE_DAYS = 60
const PAYBACK_AFTER_DAYS = 7
/** Payees this similar are likely the same merchant. */
const LIKELY_MERCHANT = 0.5

/** One amount is a whole share of the other: a bill split 2 to 10 ways, within a cent a share. */
function isShare(bill: number, share: number) {
  for (let ways = 2; ways <= 10; ways++) if (Math.abs(bill - share * ways) <= ways) return true
  return false
}

/**
 * What a transaction could be linked to, with something left to link (not a transfer, in a
 * transfer category, nor part of a split), in the same currency and any account:
 * - money in, as a refund: purchases from the 6 months before it, of any amount (all of a refund
 *   refunds one, even more than it has left). The same or a similar payee first (the same amount
 *   first), then the most recent.
 * - money in, as a payback: bills from 60 days before it to 7 days after. Ones whose amounts fit first
 *   (it's a whole share of the bill, or exactly what's left of it), then the nearest.
 * - money out (a bill): money in from 7 days before it to 60 days after, not a recurring item's
 *   payment. Fitting amounts first, then e-Transfers, then the nearest, and ones in an income
 *   category (pay, interest) last.
 * With `q`, or `categoryId` (any of these categories), any that match instead, at any date: fitting ones
 * first still, then the newest. Up to 50.
 * With `across`, then the ones in each other ledger the caller may use that isn't archived, ranked
 * the same way, up to 20 each, with the ledger that holds them and as that ledger has them. Not by
 * `categoryId`: those are this ledger's categories.
 */
/**
 * How many link candidates are ranked: around its date, few are; at any date (searched, or by category),
 * enough that an old one whose amount fits isn't left out before the ranking sees it.
 */
const AROUND_ROWS = 300
const LOOKING_ROWS = 5000
export function linkCandidates(ctx: AppContext, id: number, opts: { kind: LinkKind; q?: string; categoryId?: Array<number | 'none'> }, across?: Across): LinkCandidate[] {
  const self = getRow(ctx, id)
  if (!self.amount_minor || self.adjustment || self.transfer_pair_id || self.transfer_account_id !== null || self.split_of !== null || self.split_payment) return []
  const isIn = self.amount_minor > 0
  const refund = isIn && opts.kind === 'refund'
  // What's left of this one to link, its links with records of any ledger counted.
  const myLeft =
    Math.abs(self.amount_minor) -
    ctx.accountWide.links({ ids: [self.id] }).reduce((sum, l) => ((isIn ? l.in : l.out).id === self.id && !(isIn ? l.out : l.in).deleted ? sum + l.amountMinor : sum), 0)
  const days = (r: TxRow) => Math.abs(Date.parse(r.date) - Date.parse(self.date))
  const lines = (ctx: AppContext, ledger: LinkCandidate['ledger'], limit: number): LinkCandidate[] => {
    const where = [
      't.ledger_id = @ledger',
      't.deleted_at IS NULL',
      't.transfer_pair_id IS NULL',
      't.adjustment = 0',
      UNSPLIT,
      '(t.category_id IS NULL OR t.category_id NOT IN (SELECT id FROM ledger_categories WHERE ledger_id = @ledger AND exclude_from_totals = 1))',
      't.currency = ?',
      't.id != ?',
      isIn ? 't.amount_minor < 0' : 't.amount_minor > 0 AND t.recurring_item_id IS NULL',
    ]
    const params: unknown[] = [self.currency, self.id]
    // Searched, or by category: at any date.
    const looking = !!opts.q || !!opts.categoryId?.length
    if (opts.q) {
      const [sql, ...search] = textSearch(opts.q)
      where.push(sql)
      params.push(...search)
    }
    if (opts.categoryId?.length) inCategories(opts.categoryId, where, params)
    if (!looking) {
      where.push('t.date BETWEEN ? AND ?')
      if (refund) params.push(addDays(self.date, -REFUND_LOOKBACK_DAYS), self.date)
      else if (isIn) params.push(addDays(self.date, -PAYBACK_BEFORE_DAYS), addDays(self.date, PAYBACK_AFTER_DAYS))
      else params.push(addDays(self.date, -PAYBACK_AFTER_DAYS), addDays(self.date, PAYBACK_BEFORE_DAYS))
    }
    // What's left of each to link: its amount, less its links to others (not this one), whichever ledger holds those. A bill's
    // are the link lines in its ledger, and money in's are its linked amount.
    const linked = isIn
      ? 'coalesce((SELECT sum(x.amount_minor) FROM transaction_lines x WHERE x.ledger_id = t.ledger_id AND x.owner_id = t.id AND x.link_kind IS NOT NULL AND x.id != ? AND x.deleted_at IS NULL), 0)'
      : '(t.linked_minor - coalesce((SELECT sum(l.amount_minor) FROM transaction_links l WHERE l.money_in_id = t.id AND l.money_out_id = ?), 0))'
    const rows = ctx.q.all<TxRow & { left_minor: number; income: number }>(
      `SELECT * FROM (
         SELECT ${ROW}, abs(t.amount_minor) - ${linked} AS left_minor,
           coalesce((SELECT c.is_income FROM ledger_categories c WHERE c.id = t.category_id AND c.ledger_id = t.ledger_id), 0) AS income
         FROM transactions t WHERE ${where.join(' AND ')})
       WHERE left_minor > 0 ORDER BY sort_key DESC LIMIT ${looking ? LOOKING_ROWS : AROUND_ROWS}`,
      self.id,
      ...params,
    )
    const ranked = rows
      .map((r) => {
        const likely = refund
          ? r.payee_key === self.payee_key || payeeSimilarity(r.payee_key, self.payee_key) >= LIKELY_MERCHANT
          : r.left_minor === myLeft || (isIn ? isShare(-r.amount_minor, self.amount_minor) : isShare(-self.amount_minor, r.amount_minor))
        return { r, likely, exact: Math.abs(r.amount_minor) === Math.abs(self.amount_minor), person: !isIn && isPersonTransfer(r.payee), pay: !isIn && !!r.income }
      })
      .sort((a, b) =>
        refund
          ? Number(b.likely) - Number(a.likely) || (a.likely ? Number(b.exact) - Number(a.exact) : 0)
          : Number(b.likely) - Number(a.likely) ||
            Number(b.person) - Number(a.person) ||
            Number(a.pay) - Number(b.pay) ||
            // Searched, at any date: newest first, as they came (the nearest is only for the dates around it).
            (looking ? 0 : days(a.r) - days(b.r)),
      )
      .slice(0, limit)
    const list = dtos(
      ctx,
      ranked.map(({ r }) => r),
    )
    return ranked.map(({ r, likely }, i) => ({ transaction: list[i]!, leftMinor: r.left_minor, likely, ledger }))
  }
  const others =
    across && !opts.categoryId?.length
      ? ctx.q.all<{ id: string; slug: string; name: string }>('SELECT id, slug, name FROM ledgers WHERE id != @ledger AND archived_at IS NULL ORDER BY sort, created_at').filter((l) => mayUse(ctx, l.id))
      : []
  return [...lines(ctx, null, 50), ...others.flatMap((l) => lines(ctxThere(ctx, across!, l.id), { slug: l.slug, name: l.name }, 20))]
}

/**
 * Payments you could add to a recurring item by hand (`addPayment`): not linked to an item, not
 * split rows, a transfer's side too, the same way as it (money out or in), from its account if it has one, at any amount.
 * From around its dates: its first payment (or next due date) back 3 periods, until a period after
 * its next due date. Searched, at any date. Its payees' and ones like them first, then the newest.
 */
export function recurringPaymentCandidates(ctx: AppContext, itemId: number, opts: { q?: string }): RecurringPaymentCandidate[] {
  const item = getRecurring(ctx, itemId)
  const where = [
    't.ledger_id = @ledger',
    't.deleted_at IS NULL',
    't.recurring_item_id IS NULL',
    't.split_of IS NULL',
    't.adjustment = 0',
    item.expectedAmountMinor < 0 ? 't.amount_minor < 0' : 't.amount_minor > 0',
  ]
  const params: unknown[] = []
  if (item.accountId !== null) {
    where.push('t.account_id = ?')
    params.push(item.accountId)
  }
  if (opts.q) {
    const [sql, ...search] = textSearch(opts.q)
    where.push(sql)
    params.push(...search)
  } else {
    const first = ctx.q.pluck<string | null>('SELECT min(date) FROM transactions WHERE ledger_id = @ledger AND recurring_item_id = ? AND deleted_at IS NULL', itemId) ?? null
    const period = cadenceInfo(item.cadence).days
    const from = first && first < item.nextDueDate ? first : item.nextDueDate
    where.push('t.date BETWEEN ? AND ?')
    params.push(addDays(from, -3 * period), addDays(item.nextDueDate, period))
  }
  const keys = [
    item.payeeKey,
    ...ctx.q.column<string>('SELECT payee_key FROM recurring_payees WHERE item_id IN (SELECT id FROM recurring_items WHERE ledger_id = @ledger AND id = ?)', itemId),
  ]
  // Its payees' first, so a busy card's other payments don't crowd them out of the rows read.
  const rows = ctx.q.all<TxRow>(
    `SELECT ${ROW} FROM transactions t WHERE ${where.join(' AND ')}
     ORDER BY t.payee_key IN (SELECT value FROM json_each(?)) DESC, sort_key DESC LIMIT ${opts.q ? LOOKING_ROWS : AROUND_ROWS}`,
    ...params,
    JSON.stringify(keys),
  )
  const ranked = rows
    .map((r) => ({ r, likely: keys.some((k) => k === r.payee_key || payeeSimilarity(k, r.payee_key) >= LIKELY_MERCHANT) }))
    .sort((a, b) => Number(b.likely) - Number(a.likely))
    .slice(0, 50)
  const list = dtos(
    ctx,
    ranked.map(({ r }) => r),
  )
  return ranked.map(({ likely }, i) => ({ transaction: list[i]!, likely }))
}

/**
 * A transaction's links, each with the transaction on its other side. One another ledger holds is
 * read through that ledger's context (with `across`), as that ledger has it, for a caller who may
 * use it: the link says which ledger (`link.ledger`). One in a ledger the caller can't use is left out.
 */
export function linkedTransactions(ctx: AppContext, id: number, across?: Across): LinkedTransaction[] {
  getRow(ctx, id, true)
  const links = linksFor(ctx, [id]).get(id) ?? []
  if (!links.length) return []
  const read = (at: AppContext, ids: Array<number | null>) =>
    dtos(at, at.q.all<TxRow>(`SELECT ${ROW} FROM transactions t WHERE t.ledger_id = @ledger AND t.id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids)))
  const byId = new Map(read(ctx, links.filter((l) => !l.ledger).map((l) => l.transactionId)).map((t) => [t.id, t]))
  if (across) {
    const elsewhere = new Set(links.flatMap((l) => (l.ledger && l.transactionId !== null ? [l.transactionId] : [])))
    const held = ctx.accountWide.otherSides([...elsewhere])
    for (const ledgerId of new Set(held.map((o) => o.ledgerId))) {
      for (const t of read(ctxThere(ctx, across, ledgerId), held.filter((o) => o.ledgerId === ledgerId).map((o) => o.id))) byId.set(t.id, t)
    }
  }
  return links.flatMap((link) => {
    const transaction = byId.get(link.transactionId ?? -1)
    return transaction ? [{ link, transaction }] : []
  })
}

export function getTransaction(ctx: AppContext, id: number): Transaction {
  return dtos(ctx, [getRow(ctx, id)])[0]!
}

/** These transactions, in this order (ones that aren't there left out). */
export function getTransactions(ctx: AppContext, ids: number[]): Transaction[] {
  if (!ids.length) return []
  const rows = ctx.q.all<TxRow>(`SELECT ${ROW} FROM transactions t WHERE t.ledger_id = @ledger AND t.id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids))
  const byId = new Map(dtos(ctx, rows).map((t) => [t.id, t]))
  return ids.flatMap((id) => byId.get(id) ?? [])
}

/** Money in linked to a bill (not a deleted one) that matches `bill` (on `b`). */
const linkedTo = (bill: string) =>
  `EXISTS (SELECT 1 FROM transaction_links l JOIN transactions b ON b.id = l.money_out_id
    WHERE l.money_in_id = t.id AND b.ledger_id = t.ledger_id AND b.deleted_at IS NULL AND ${bill})`

/** `t` is split into categories, with a part whose category (`sp.category_id`) matches `part`. */
const anyPart = (part: string) => `EXISTS (SELECT 1 FROM transaction_parts sp WHERE sp.transaction_id = t.id AND ${part})`

/**
 * Adds a condition (to `where`, and its values to `params`): in any of these categories, `none` for
 * uncategorized. Money in linked in full to several bills has no category of its own: it's in each
 * of theirs, and so is a refund of an uncategorized purchase. One split into categories is in each
 * of its parts'. A balance adjustment is in none, and isn't uncategorized.
 */
function inCategories(categories: Array<number | 'none'>, where: string[], params: unknown[]) {
  const any: string[] = []
  for (const c of new Set(categories)) {
    if (c === 'none') {
      any.push(`(t.category_id IS NULL AND t.transfer_pair_id IS NULL AND t.adjustment = 0 AND (t.category_source IS NOT 'linked' OR ${linkedTo('b.category_id IS NULL')}))`)
      any.push(anyPart('sp.category_id IS NULL'))
    } else {
      any.push(`(t.category_id = ? OR (t.category_source = 'linked' AND t.category_id IS NULL AND EXISTS (
        SELECT 1 FROM transaction_links l JOIN transactions b ON b.id = l.money_out_id
        WHERE l.money_in_id = t.id AND b.ledger_id = t.ledger_id AND b.category_id = ?)) OR ${anyPart('sp.category_id = ?')})`)
      params.push(c, c, c)
    }
  }
  where.push(`(${any.join(' OR ')})`)
}

/** The list's conditions on `transactions t` (with their values, and the filter's named ones) for every filter but the cursor. */
function listWhere(q: Omit<QueryInput, 'limit' | 'cursor'>) {
  const where = ['t.ledger_id = @ledger', 't.deleted_at IS NULL']
  const params: unknown[] = []
  if (q.from) {
    where.push('t.date >= ?')
    params.push(q.from)
  }
  if (q.to) {
    where.push('t.date <= ?')
    params.push(q.to)
  }
  if (q.accountId) {
    where.push('t.account_id = ?')
    params.push(q.accountId)
  }
  if (q.categoryId?.length) inCategories(q.categoryId, where, params)
  if (q.tagId) {
    where.push('EXISTS (SELECT 1 FROM transaction_tags tt WHERE tt.transaction_id = t.id AND tt.tag_id = ?)')
    params.push(q.tagId)
  }
  if (q.recurringItemId) {
    where.push('t.recurring_item_id = ?')
    params.push(q.recurringItemId)
  }
  if (q.needsReview) where.push('t.needs_review = 1')
  // Excluded from totals by hand, or by an expense or income category it follows (any part of a split).
  if (q.notCounted) {
    const excluded = 'SELECT id FROM ledger_categories WHERE ledger_id = @ledger AND off_totals = 1 AND exclude_from_totals = 0'
    where.push(`(t.not_counted = 1 OR (t.included = 0 AND (t.category_id IN (${excluded}) OR ${anyPart(`sp.category_id IN (${excluded})`)})))`)
  }
  // By label, the list is what the summary counts (COUNTABLE), record by record: nothing set to Exclude or looking like a
  // transfer, no transfer's side but one with another ledger's record that counts, and money in linked in full only when a
  // bill it pays back counts. In this ledger: linked in full to a bill another ledger holds, it keeps a category of its own
  // and counts there. A record that follows an expense or income category excluded from totals isn't listed, and one set to
  // Include is. A transfer category's switch is the same for a side with another ledger's record and for a transfer with an
  // account not in Chipmunk.
  const excludedCategory = (r: string) =>
    `EXISTS (SELECT 1 FROM ledger_categories xc WHERE xc.ledger_id = @ledger AND xc.id = ${r}.category_id AND xc.off_totals = 1 AND xc.exclude_from_totals = 0)`
  const counted = `t.not_counted = 0 AND t.transfer_hint = 0
    AND (t.transfer_pair_id IS NULL OR ((t.included = 1 OR t.category_id IN (SELECT id FROM ledger_categories WHERE ledger_id = @ledger AND exclude_from_totals = 1))
      AND NOT EXISTS (SELECT 1 FROM transactions ph WHERE ph.ledger_id = t.ledger_id AND ph.id = t.transfer_pair_id)))
    AND (t.category_source IS NOT 'linked' OR ${linkedTo(`b.not_counted = 0 AND b.transfer_hint = 0 AND (b.included = 1 OR NOT ${excludedCategory('b')})`)})
    AND (t.linked_minor = 0 OR t.amount_minor != t.linked_minor OR t.category_source IS 'linked')`
  // The category's switch (on `c`) lets this record count: it is off, or the record is set to Include. Money in linked in
  // full goes by its bill, checked above.
  const switchLets = "(t.included = 1 OR c.off_totals = 0 OR t.category_source IS 'linked')"
  if (q.labelId === 'none') {
    // Spending in categories without a label, as the summary counts it: with refunds and paybacks of it. A transfer's side
    // that counts, and anything in a transfer category, is spending when it is money out, but money in linked in full goes
    // by its bill's category. One that waits for its other side never counts in a transfer category.
    const unlabelled = (lets: string, r: string) => `SELECT c.id FROM ledger_categories c WHERE c.ledger_id = @ledger AND ${lets}
      AND CASE WHEN (c.exclude_from_totals = 1 OR ${r}.transfer_pair_id IS NOT NULL) AND ${r}.category_source IS NOT 'linked' THEN ${r}.amount_minor < 0 ELSE c.is_income = 0 END
      AND (c.exclude_from_totals = 0 OR ${r}.transfer_account_id IS NULL OR ${r}.transfer_pair_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM category_labels cl WHERE cl.category_id = c.id)`
    const mine = unlabelled(switchLets, 't')
    where.push(
      `${counted} AND ((t.category_id IS NULL AND t.amount_minor < 0) OR t.category_id IN (${mine})
         OR (t.category_id IS NULL AND t.category_source = 'linked' AND ${linkedTo(`(b.category_id IS NULL OR b.category_id IN (${unlabelled('(b.included = 1 OR c.off_totals = 0)', 'b')}))`)})
         OR ${anyPart(`((sp.category_id IS NULL AND t.amount_minor < 0) OR sp.category_id IN (${mine}))`)})`,
    )
  } else if (q.labelId) {
    const labelled = `(SELECT cl.category_id FROM category_labels cl JOIN ledger_labels b ON b.id = cl.label_id
      JOIN ledger_categories c ON c.id = cl.category_id AND c.ledger_id = b.ledger_id
      WHERE b.ledger_id = @ledger AND cl.label_id = ? AND ${switchLets})`
    where.push(`${counted} AND (t.category_id IN ${labelled} OR ${anyPart(`sp.category_id IN ${labelled}`)})`)
    params.push(q.labelId, q.labelId)
  }
  if (q.q) {
    const [sql, ...search] = textSearch(q.q)
    where.push(sql)
    params.push(...search)
  }
  const scope = listScope(q.filter, { filteredOut: q.filteredOut, side: q.side })
  if (scope) where.push(scope.sql)
  return { where, params, named: scope?.params ?? {} }
}

export function listTransactions(ctx: AppContext, q: QueryInput): TransactionPage {
  const { where, params, named } = listWhere(q)
  if (q.cursor) {
    // The last row's place in the list (SORT_KEY).
    if (!CURSOR.test(q.cursor)) badRequest('Invalid cursor')
    where.push(`${SORT_KEY} < ?`)
    params.push(q.cursor)
  }
  const rows = ctx.q.all<TxRow>(
    `SELECT ${ROW} FROM transactions t WHERE ${where.join(' AND ')}
     ORDER BY ${SORT_KEY} DESC LIMIT ?`,
    ...params,
    q.limit + 1,
    named,
  )
  const page = rows.slice(0, q.limit)
  const items = dtos(ctx, page)
  const last = page[page.length - 1]
  const balances = runningBalances(ctx, q, page)
  return {
    items: items.map((t, i) => ({ ...t, balanceAfterMinor: balances?.[i] ?? null })),
    nextCursor: rows.length > q.limit && last ? last.sort_key : null,
  }
}

/**
 * The days from `from` to `to` that the list (by the same filters) has transactions on: how many,
 * their amounts added up as a day's heading adds them (a transfer's sides left out), and what they
 * spent and brought in by the reports' rules (see reports.ts), so a transfer or a category left out
 * of totals counts in `count` but not in that money. The money is on the day its transaction is
 * listed: a payback's on its own date, not its bill's as in reports. Money in another ledger holds
 * that pays a bill back is no row of this list, so it comes off on its bill's day.
 */
export function listTransactionDays(ctx: AppContext, q: z.output<typeof transactionDaysQuerySchema>): TransactionDays {
  const { where, params, named } = listWhere(q)
  // The lines of the listed rows: their own, and the ones of money in another ledger holds, by their bill.
  const lines = (on: string) =>
    `SELECT l.date, CASE WHEN ${IS_SPENDING} THEN -t.amount_minor ELSE 0 END AS spent, CASE WHEN ${IS_INCOME} THEN t.amount_minor ELSE 0 END AS income
     FROM listed l JOIN transaction_lines t ON ${on} LEFT JOIN ledger_categories c ON c.id = t.category_id AND c.ledger_id = t.ledger_id
     WHERE t.ledger_id = @ledger AND ${COUNTABLE}`
  const days = ctx.q.all<TransactionDays['days'][number]>(
    `WITH listed AS (SELECT t.id, t.date, t.amount_minor, t.transfer_pair_id FROM transactions t WHERE ${where.join(' AND ')}),
     money AS (SELECT date, sum(spent) AS spent, sum(income) AS income FROM (${lines('t.id = l.id')}
       UNION ALL ${lines('t.owner_id = l.id AND t.link_kind IS NOT NULL AND NOT EXISTS (SELECT 1 FROM transactions m WHERE m.id = t.id AND m.ledger_id = @ledger)')}) GROUP BY date)
     SELECT l.date, count(*) AS count, sum(CASE WHEN l.transfer_pair_id IS NULL THEN l.amount_minor ELSE 0 END) AS totalMinor,
       coalesce(m.spent, 0) AS spentMinor, coalesce(m.income, 0) AS incomeMinor
     FROM listed l LEFT JOIN money m ON m.date = l.date GROUP BY l.date ORDER BY l.date`,
    ...params,
    named,
  )
  return { days }
}

/** A row's place in a list (SORT_KEY), as a paging cursor has it. */
const CURSOR = /^p?\d{4}-\d{2}-\d{2}\|[012]\|[\d:T-]*\|\d{12}$/

/**
 * A shared account's transactions in the ledgers that have it, one page at a time, newest first as
 * the register lists them, from `from` to `to`: each with the ledger that holds it (`here` when it's
 * this one), its category by name and colour, its tags by name, a transfer's other account and the
 * ledger of its other side, the record in full (`transaction`), and the account's balance after it,
 * so the list reads like the bank's statement and its newest row ends at the account's total. A
 * payment split between the ledgers is listed as the bank has it, with each other ledger's share
 * (`split`), and the rows its split adds aren't listed: they sum to zero, so the running balance is
 * the same. Only for a shared account (409 otherwise).
 *
 * Only the ledgers the caller may use (`allowed`, null for every ledger) reach the answer: their
 * rows, and a balance that is their parts' total, with nothing listed or summed of another ledger's.
 * Each record in full is read through its own ledger's context (ctxOf), so it is what that ledger's
 * GET /transactions/{id} gives the caller, a transfer's other side only in a ledger it may use. A
 * split payment's shares are named with their amounts whichever ledgers have them, as the payment's
 * own record names them. Of a payment a ledger the caller can't use holds, the shares of the
 * ledgers it may use are listed as rows of their own, and a listed payment counts in the balance
 * for what those ledgers have of it. 403 for a caller that may use fewer than two of the ledgers
 * that have the account. Besides a bank switch's review, the one place another ledger's rows reach
 * a response.
 */
export function listAccountTransactions(
  ctx: AppContext,
  ctxOf: CtxOf,
  accountId: number,
  q: { from?: string; to?: string; limit?: number; cursor?: string },
  allowed: UsableLedgers,
): AccountTransactionPage {
  const { name } = getAccount(ctx, accountId)
  if (!ctx.accountWide.isShared(accountId)) throw new HTTPException(409, { message: `${name} isn’t shared, so all its transactions are in this ledger.` })
  const mayUse = ctx.accountWide.ledgers(accountId).map((l) => !allowed || allowed.includes(l.ledgerId))
  if (mayUse.filter(Boolean).length < 2) throw new HTTPException(403, { message: `This key can’t see every ledger that has ${name}` })
  // Null when the caller may use every ledger that has the account: then nothing is left out.
  const usable = mayUse.every(Boolean) ? null : allowed
  const limit = q.limit ?? 100
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) badRequest('Ask for 1 to 500 transactions at a time')
  if (q.cursor && !CURSOR.test(q.cursor)) badRequest('Invalid cursor')
  const rows = ctx.accountWide.accountTransactions(accountId, { from: q.from, to: q.to, cursor: q.cursor, limit: limit + 1, usable })
  const page = rows.slice(0, limit)
  const total = page.length ? usableTotal(currentParts(ctx, accountId), usable) : 0
  let after = 0
  const named = payeeNamerFor(ctx)
  // A transfer of this ledger is called by its other account. Another ledger's accounts aren't this one's to name.
  const accounts = accountNames(ctx, page.some((r) => r.payee === TRANSFER_PAYEE && r.ledgerId === ctx.ledger.id))
  // The split payments' shares, by payment: the holder's given row is all of them.
  const splits = new Map<number, SplitShare[]>()
  for (const s of page.length ? ctx.accountWide.splitShares(page.map((r) => r.id)) : []) splits.set(s.paymentId, [...(splits.get(s.paymentId) ?? []), s])
  const splitOf = (r: AccountTransactionRow): AccountTransaction['split'] => {
    const list = splits.get(r.id)
    if (!list) return null
    const given = list.find((s) => s.ledgerId === s.holder.ledgerId)?.amountMinor ?? 0
    const shares = list.filter((s) => s.ledgerId !== s.holder.ledgerId).map((s) => ({ ledger: { slug: s.slug, name: s.name }, amountMinor: s.amountMinor }))
    return { keptMinor: r.amountMinor + given, shares }
  }
  // What the usable ledgers have of a listed payment: its amount, and their split rows of it (all of them sum to zero).
  const counted = (r: AccountTransactionRow) =>
    r.amountMinor + (usable ? (splits.get(r.id) ?? []).reduce((sum, s) => (usable.includes(s.ledgerId) ? sum + s.amountMinor : sum), 0) : 0)
  // Each record in full through its own ledger's context: one read per ledger, whatever the page holds.
  const held = new Map<number, Transaction>()
  for (const ledgerId of new Set(page.map((r) => r.ledgerId))) {
    const there: AppContext = { ...(ledgerId === ctx.ledger.id ? ctx : ctxOf(ledgerId)), usable: allowed }
    for (const t of getTransactions(there, page.flatMap((r) => (r.ledgerId === ledgerId ? [r.id] : [])))) held.set(t.id, t)
  }
  const sides = new Map(ctx.accountWide.otherSides(page.flatMap((r) => (r.transferPairId ? [r.transferPairId] : []))).map((o) => [o.id, o]))
  // The other side's ledger and account, for a caller allowed in that ledger, which may not have this account.
  const transferOf = (r: AccountTransactionRow): AccountTransaction['transfer'] => {
    if (r.transferPairId) {
      const o = sides.get(r.transferPairId)
      const seen = o && o.pairId === r.id && (!allowed || allowed.includes(o.ledgerId))
      return seen ? { account: { id: o.accountId, name: o.accountName }, ledger: { slug: o.slug, name: o.name } } : { account: null, ledger: null }
    }
    if (r.transferAccountId) return { account: { id: r.transferAccountId, name: r.transferAccountName! }, ledger: { slug: r.ledgerSlug, name: r.ledgerName } }
    return null
  }
  const items = page.map((r, i) => {
    // The total less everything listed above the row (newer, later the same day, or pending), in the ledgers the caller may use:
    // for the first row, and for the first posted one under the pending ones, where a range of dates leaves rows out.
    if (i === 0 || (page[i - 1]!.status === 'pending' && r.status !== 'pending')) after = total - ctx.accountWide.sumAfter(accountId, r.sortKey, usable)
    const balanceAfterMinor = after
    after -= counted(r)
    return {
      id: r.id,
      ledger: { slug: r.ledgerSlug, name: r.ledgerName },
      here: r.ledgerId === ctx.ledger.id,
      date: r.date,
      datetime: r.datetime,
      amountMinor: r.amountMinor,
      transferFeeMinor: r.transferFeeMinor,
      transferDiscountMinor: r.transferDiscountMinor,
      currency: r.currency,
      payee: r.payee,
      payeeName: transferNaming(named(r.payee), r.payee, r.amountMinor, r.ledgerId === ctx.ledger.id ? (held.get(r.id)!.transferOutside ? OUTSIDE_NAME : accounts.get(r.otherAccountId ?? -1)) : undefined).name,
      name: r.name,
      category: r.category,
      categoryColor: r.categoryColor,
      splitByCategory: !!r.splitByCategory,
      tags: JSON.parse(r.tags) as string[],
      transfer: transferOf(r),
      transaction: held.get(r.id)!,
      notes: r.notes,
      status: r.status,
      origin: r.origin,
      split: splitOf(r),
      balanceAfterMinor,
    }
  })
  return { items, nextCursor: rows.length > limit && page.length ? page[page.length - 1]!.sortKey : null }
}

/**
 * A condition (and its parameters) for transactions whose payee (as sent, or its key: what the rules
 * call it), name, notes, recurring item or amount match `text`.
 */
function textSearch(text: string): [string, ...unknown[]] {
  const params: unknown[] = []
  return [textLike('t', text, positional(params)), ...params]
}

/**
 * The account's balance after each transaction on the page, like a bank statement: worked back from
 * its current balance, so the newest one matches what the account shows. Only for one account's list
 * with no filter but dates (a filtered list skips transactions, so its balances wouldn't add up), and
 * not for an investment, loan or property, whose value also moves on its own.
 */
function runningBalances(ctx: AppContext, q: QueryInput, page: TxRow[]): number[] | null {
  const first = page[0]
  if (!q.accountId || !first || q.categoryId || q.tagId || q.recurringItemId || q.needsReview || q.labelId || q.q || !isEmptyFilter(q.filter) || q.filteredOut || q.side || q.notCounted) return null
  const account = getAccount(ctx, q.accountId)
  if (accountTypeInfo(account.type).revalued) return null
  // Everything listed above a row: newer, later the same day, or pending (see SORT_KEY).
  const later = (r: TxRow) =>
    ctx.q.pluck<number>(
      `SELECT coalesce(sum(t.amount_minor), 0) FROM transactions t WHERE t.ledger_id = @ledger AND t.account_id = ? AND t.deleted_at IS NULL AND ${SORT_KEY} > ?`,
      q.accountId,
      r.sort_key,
    )!
  let after = 0
  return page.map((r, i) => {
    // Worked out for the first row, and for the first posted one under the pending ones, where a range of dates leaves rows out.
    if (i === 0 || (page[i - 1]!.status === 'pending' && r.status !== 'pending')) after = account.balanceMinor - later(r)
    const balance = after
    after -= r.amount_minor
    return balance
  })
}

function setTags(ctx: AppContext, txId: number, names: string[]) {
  ctx.q.run('DELETE FROM transaction_tags WHERE transaction_id IN (SELECT id FROM transactions WHERE ledger_id = @ledger AND id = ?)', txId)
  const ids = upsertTags(ctx, names)
  for (const tagId of ids) ctx.q.run('INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)', txId, tagId)
}

/** A transaction's own category is a transfer category (a condition on the transactions table). */
const MOVES_MONEY = 'category_id IN (SELECT id FROM ledger_categories WHERE ledger_id = @ledger AND exclude_from_totals = 1)'
/** Takes a row with no other side out of the transfer category it was in (SET clauses): it can't keep one. */
export const NO_TRANSFER_CATEGORY = `category_id = CASE WHEN ${MOVES_MONEY} THEN NULL ELSE category_id END,
  category_source = CASE WHEN ${MOVES_MONEY} THEN NULL ELSE category_source END, category_confidence = CASE WHEN ${MOVES_MONEY} THEN NULL ELSE category_confidence END`

/**
 * A transfer's two sides are no longer bonded: neither names an account, the pair is no longer
 * marked as linked, neither is set to Exclude or Include any more, and the other side loses its fee and discount. The caller settles this one's
 * category, fee and discount (it may be a transfer still). With `reject`, a person ended it: the
 * other side goes back to an expense or income with no category (it can't keep a transfer
 * category), and the pair is remembered as not one (transfer_rejections), so matching never bonds
 * them again. Without it, the other side keeps the category it has. The other side stays its
 * recurring item's payment, with the item's category now, and one of no item is matched to one (settleTransferSide).
 * With `deleteEntered`, the other side is deleted (soft, so it can be restored) when the app added
 * it for this transfer (pairAdded): 409 when it's a split payment (refuseSplitDelete). A record
 * that was there on its own always stays. Returns the other side's id, or null when it isn't bonded.
 * An other side that another ledger holds is let go there first (endLinksAcross, with `across` and
 * `why`): it always stays, counted again, and the pair isn't remembered (a rejection can't hold two ledgers).
 */
export function unpairTransfer(ctx: AppContext, id: number, opts: { reject: boolean; deleteEntered?: boolean; across?: Across; why?: string }): number | null {
  const row = ctx.q.get<{ amount: number; pairId: number | null; linked: number }>(
    'SELECT amount_minor AS amount, transfer_pair_id AS pairId, transfer_linked AS linked FROM transactions WHERE ledger_id = @ledger AND id = ?',
    id,
  )
  if (!row?.pairId) return null
  const pairId = row.pairId
  const elsewhere = !ctx.q.pluck('SELECT 1 FROM transactions WHERE ledger_id = @ledger AND id = ?', pairId)
  if (elsewhere) endLinksAcross(ctx, opts.across, opts.why ?? 'was unlinked', [id])
  // One with a bank id is the bank's record, though entered here first.
  const deletes =
    !!opts.deleteEntered &&
    !row.linked &&
    // And not one that was there before a bank's or a file's record came (pairAdded).
    !!ctx.q.pluck(
      `SELECT 1 FROM transactions p JOIN transactions t ON t.id = ? AND t.ledger_id = p.ledger_id
       WHERE p.ledger_id = @ledger AND p.id = ? AND p.deleted_at IS NULL AND p.origin = 'manual' AND p.external_id IS NULL
         AND ((t.origin = 'manual' AND t.external_id IS NULL) OR p.created_at >= t.created_at)`,
      id,
      pairId,
    )
  if (deletes) refuseSplitDelete(ctx, pairId)
  const pairItem = elsewhere ? null : (ctx.q.pluck<number | null>('SELECT recurring_item_id FROM transactions WHERE ledger_id = @ledger AND id = ? AND deleted_at IS NULL', pairId) ?? null)
  const pairItemPaidOff = deletes && pairItem ? paidOff(ctx, pairItem) : false
  ctx.q.run(
    `UPDATE transactions SET transfer_pair_id = NULL, transfer_account_id = NULL, transfer_linked = 0, needs_review = 0, not_counted = 0, included = 0,
       category_source = CASE WHEN category_id IS NULL THEN NULL ELSE 'user' END WHERE ledger_id = @ledger AND id IN (?, ?)`,
    id,
    pairId,
  )
  ctx.q.run(
    `UPDATE transactions SET transfer_fee_minor = 0, transfer_discount_minor = 0${opts.reject ? `, ${NO_TRANSFER_CATEGORY}` : ''} WHERE ledger_id = @ledger AND id = ?`,
    pairId,
  )
  if (deletes) ctx.q.run('UPDATE transactions SET deleted_at = ? WHERE ledger_id = @ledger AND id = ?', new Date().toISOString(), pairId)
  else if (opts.reject && !elsewhere) {
    const [inId, outId] = row.amount > 0 ? [id, pairId] : [pairId, id]
    ctx.q.run('INSERT OR IGNORE INTO transfer_rejections (in_id, out_id) VALUES (?, ?)', inId, outId)
  }
  // The other side's recurring item: it lost a payment that was deleted, or its payment is no transfer any more. One of no item may be an item's now.
  if (deletes && pairItem) recalculateRecurring(ctx, pairItem, { removed: true, followAmount: true, wasPaidOff: pairItemPaidOff })
  else if (!deletes && !elsewhere) settleTransferSide(ctx, pairId)
  return pairId
}

/**
 * Ends the transfers that rows of this ledger (`ids`, or every row of it) have with records other
 * ledgers hold, before those rows are unlinked, deleted or moved: nothing leaves half a transfer.
 * Each other record is let go through its own ledger's context, as unlinking leaves a matched
 * transfer's other side: no longer a transfer, no fee or discount, out of its transfer category and
 * following its category again (not set to Exclude or Include). Its ledger's activity says so, with `why` (after "its other side in Personal").
 * This ledger's side stops naming it, and the caller settles the rest of it. A caller limited to
 * some ledgers must be allowed in each of those ledgers: 403 otherwise, and without `across`.
 * Returns how many were let go.
 */
export function endLinksAcross(ctx: AppContext, across: Across | undefined, why: string, ids?: readonly number[]): number {
  if (ids && !ids.length) return 0
  const sides = ctx.accountWide.pairedElsewhere(ctx.ledger.id, ids)
  if (!sides.length) return 0
  if (!across || sides.some((s) => !mayUse(ctx, s.ledgerId))) return forbidden(NEEDS_BOTH)
  const unbond = `UPDATE transactions SET transfer_pair_id = NULL, transfer_account_id = NULL, transfer_linked = 0, needs_review = 0, not_counted = 0, included = 0,
    category_source = CASE WHEN category_id IS NULL THEN NULL ELSE 'user' END WHERE ledger_id = @ledger AND id = ? AND transfer_pair_id = ?`
  return ctx.q.transaction(() => {
    for (const s of sides) {
      const there = across.ctxOf(s.ledgerId)
      const was = there.q.get<{ payee: string; amountMinor: number; currency: string; date: string }>(
        'SELECT payee, amount_minor AS amountMinor, currency, date FROM transactions WHERE ledger_id = @ledger AND id = ?',
        s.id,
      )!
      there.q.run(unbond, s.id, s.pairId)
      there.q.run(`UPDATE transactions SET transfer_fee_minor = 0, transfer_discount_minor = 0, ${NO_TRANSFER_CATEGORY} WHERE ledger_id = @ledger AND id = ?`, s.id)
      recordActivity(there, across.actor, {
        action: 'update',
        entity: 'transaction',
        entityId: s.id,
        summary: `${was.payee} ${formatMoney(was.amountMinor, was.currency)} on ${was.date} is no longer a transfer: its other side in ${ctx.ledger.name} ${why}`,
        before: { transferPairId: s.pairId },
        after: { transferPairId: null },
      })
      ctx.q.run(unbond, s.pairId, s.id)
      settleTransferSide(there, s.id)
    }
    return sides.length
  })
}

/** An account this ledger doesn't have, named as a transfer's other account with no record chosen there: refused, saying why. */
function refuseAccountElsewhere(ctx: AppContext, accountId: number, fresh: boolean): never {
  // The same answer for an account that isn't there as for one in a ledger the key can't use.
  if (!ctx.accountWide.ledgers(accountId).some((l) => mayUse(ctx, l.ledgerId))) return ctx.usable ? forbidden(NOT_THIS_KEYS) : badRequest('The transfer account does not exist')
  return badRequest(
    fresh
      ? 'That account is in another ledger, and the app doesn’t add a record to another ledger. Choose the record there that is its other side.'
      : 'That account is in another ledger. Choose the record there that is its other side.',
  )
}

export { transferCategoryId }

/**
 * Makes a transaction a transfer with another account of the ledger, as it is now (its own
 * amount, fee and discount saved), in the caller's database transaction:
 * 1. A row already in that account that fits becomes its other side (bondNamed), taking `pair`'s
 *    fee and discount when given.
 * 2. With none, and that account synced with a bank, it waits: the matching bonds it when the row
 *    arrives. The other side's fee and discount can't be kept until then (400).
 * 3. With none, and no sync, the record is added there: the same date, time, payee and name, no
 *    notes, entered here and cleared, its total worked out from the transfer's amount and `pair`'s
 *    fee and discount.
 * It takes the ledger's transfer category as yours, unless it's in a transfer category already, and
 * its other side takes the same one (bond). With `fresh`, none of the rows there now is its other
 * side: each that could be chosen is remembered as not it, so step 1 finds none, now or after a sync.
 * Returns the other side's id (null while it waits), and whether it was added. An account of
 * another ledger is refused: across ledgers a transfer links two records that are there (linkAcross).
 */
function makeTransfer(ctx: AppContext, id: number, accountId: number, pair: { feeMinor?: number; discountMinor?: number }, fresh = false): { pairId: number | null; added: boolean } {
  const row = getRow(ctx, id)
  const target = ctx.q.get<{ id: number; type: string; currency: string }>('SELECT id, type, currency FROM ledger_accounts WHERE ledger_id = @ledger AND id = ?', accountId)
  if (!target) return refuseAccountElsewhere(ctx, accountId, fresh)
  if (target.id === row.account_id) badRequest('Pick a different account to transfer to')
  const pairFees = !!pair.feeMinor || !!pair.discountMinor
  const amount = transferAmount(row.amount_minor, row.transfer_fee_minor, row.transfer_discount_minor)
  if (amount <= 0) badRequest(NOTHING_TO_TRANSFER)
  ctx.q.run('UPDATE transactions SET transfer_account_id = ? WHERE id = ? AND ledger_id = @ledger', target.id, id)
  const receives = row.amount_minor < 0 ? target.type : ctx.q.pluck<string>('SELECT type FROM ledger_accounts WHERE ledger_id = @ledger AND id = ?', row.account_id)
  const categoryId = transferCategoryId(ctx, receives)

  // You named this account now: what was said before of a row there (not a transfer) no longer holds.
  // One that waits for it already keeps what was said, or the rows passed over would be bonded.
  if (row.transfer_account_id !== target.id) {
    ctx.q.run(
      `DELETE FROM transfer_rejections WHERE in_id IN (SELECT id FROM transactions WHERE ledger_id = @ledger AND (id = @id OR account_id = @accountId))
         AND out_id IN (SELECT id FROM transactions WHERE ledger_id = @ledger AND (id = @id OR account_id = @accountId)) AND @id IN (in_id, out_id)`,
      { id, accountId: target.id },
    )
  }
  if (fresh) {
    const side = row.amount_minor < 0 ? 'in' : 'out'
    for (const c of transferCandidates(ctx, { accountId: target.id, ownAccountId: row.account_id, amountMinor: amount, side, date: row.date, ...pair, exceptId: id })) {
      ctx.q.run('INSERT OR IGNORE INTO transfer_rejections (in_id, out_id) VALUES (?, ?)', ...(side === 'in' ? [c.id, id] : [id, c.id]))
    }
  }
  const found = bondNamed(ctx, id, pair)
  if (found !== null) return { pairId: found, added: false }
  if (categoryId !== null) setTransferCategory(ctx, id, categoryId)
  if (isSynced(ctx, target.id)) {
    if (pairFees) badRequest('The other side hasn’t arrived from the bank yet, so it can’t have a fee or discount. Set them once it’s there, or put them on this side.')
    // Only its category keeps one that waits out of reports.
    if (categoryId === null && !isTransferCategory(ctx, row.category_id)) badRequest('Add a transfer category first, like Transfer.')
    return { pairId: null, added: false }
  }
  const total = sideTotal(amount, row.amount_minor > 0, pair.feeMinor ?? 0, pair.discountMinor ?? 0)
  if (total === 0 || total > 0 === row.amount_minor > 0) badRequest(NOTHING_TO_TRANSFER)
  const pairId = Number(
    ctx.q.run(
      `INSERT INTO transactions (ledger_id, account_id, date, datetime, amount_minor, currency, payee, payee_key, name, status, origin, transfer_fee_minor, transfer_discount_minor)
       VALUES (@ledger, @accountId, @date, @datetime, @amount, @currency, @payee, @payeeKey, @name, 'cleared', 'manual', @fee, @discount)`,
      {
        accountId: target.id,
        date: row.date,
        datetime: row.datetime,
        amount: total,
        currency: target.currency,
        payee: row.payee,
        payeeKey: row.payee_key,
        name: row.name,
        fee: pair.feeMinor ?? 0,
        discount: pair.discountMinor ?? 0,
      },
    ).lastInsertRowid,
  )
  bond(ctx, id, pairId, { named: true, added: true })
  return { pairId, added: true }
}

const OTHER_ACCOUNT = 'That record is in another account than the one the transfer is with.'
const NOT_A_CANDIDATE = 'That record can’t be this transfer’s other side. Pick one of the records offered for its account.'
/**
 * A record another ledger holds, chosen as a transfer's other side: where it is. 400 when it isn't
 * there. A key limited to some ledgers must be allowed in its ledger: 403 otherwise, and the same
 * answer for a record that doesn't exist, so it doesn't say which records there are.
 */
function chosenElsewhere(ctx: AppContext, pairId: number, across: Across | undefined): OtherSide {
  const far = ctx.accountWide.otherSides([pairId])[0]
  if (far?.ledgerId === ctx.ledger.id) return badRequest(NOT_A_CANDIDATE)
  if (!far || !mayUse(ctx, far.ledgerId)) return ctx.usable ? forbidden(NOT_THIS_KEYS) : badRequest(NOT_A_CANDIDATE)
  if (far.deleted || !across) return badRequest(NOT_A_CANDIDATE)
  return far
}

/** The account of a record chosen as a transfer's other side, in this ledger or another (400 when it isn't there, 403 as chosenElsewhere). */
function chosenAccount(ctx: AppContext, pairId: number, across: Across | undefined): number {
  return ctx.q.pluck<number>('SELECT account_id FROM transactions WHERE ledger_id = @ledger AND id = ? AND deleted_at IS NULL', pairId) ?? chosenElsewhere(ctx, pairId, across).accountId
}

/**
 * Links a transaction with a record another ledger holds, as chooseTransfer does inside a ledger,
 * in the caller's database transaction. The record must be one of its candidates there
 * (transferCandidates, in that ledger), on another account than this one's. Each side is written
 * through its own ledger's context, and takes its own ledger's transfer category unless it's in one
 * already. Neither names an account (transfer_account_id is only ever an account of the row's own
 * ledger): the other account is read from the other record. Of the other ledger's record only the
 * link's own facts change: its pair, its category, its fee and discount (`pair`'s when given), and
 * it no longer needs review, is set to Exclude or Include, or looks like a transfer. That ledger's activity says so.
 */
function linkAcross(ctx: AppContext, id: number, pairId: number, accountId: number | null, pair: { feeMinor?: number; discountMinor?: number }, across: Across | undefined) {
  const row = getRow(ctx, id)
  const far = chosenElsewhere(ctx, pairId, across)
  const there = ctxThere(ctx, across!, far.ledgerId)
  if (there.ledger.archived) badRequest(`${there.ledger.name} is archived. Restore it to link a record there.`)
  if (accountId !== null && accountId !== far.accountId) badRequest(OTHER_ACCOUNT)
  if (far.accountId === row.account_id) badRequest('Pick a different account to transfer to')
  const amount = transferAmount(row.amount_minor, row.transfer_fee_minor, row.transfer_discount_minor)
  if (amount <= 0) badRequest(NOTHING_TO_TRANSFER)
  const query = { accountId: far.accountId, ownAccountId: row.account_id, amountMinor: amount, side: row.amount_minor < 0 ? ('in' as const) : ('out' as const), date: row.date, ...pair, exceptId: id }
  if (!transferCandidates(there, query, pairId).length) badRequest(NOT_A_CANDIDATE)
  const was = there.q.get<{ payee: string; payeeKey: string; amount: number; currency: string; date: string; categoryId: number | null; source: string | null }>(
    `SELECT payee, payee_key AS payeeKey, amount_minor AS amount, currency, date, category_id AS categoryId, category_source AS source
     FROM transactions WHERE ledger_id = @ledger AND id = ?`,
    pairId,
  )!
  there.q.run(
    'UPDATE transactions SET transfer_fee_minor = coalesce(@fee, transfer_fee_minor), transfer_discount_minor = coalesce(@discount, transfer_discount_minor) WHERE id = @pairId AND ledger_id = @ledger',
    { pairId, fee: pair.feeMinor ?? null, discount: pair.discountMinor ?? null },
  )
  const receives = row.amount_minor > 0 ? ctx.q.pluck<string>('SELECT type FROM ledger_accounts WHERE ledger_id = @ledger AND id = ?', row.account_id) : far.accountType
  for (const [at, a, b] of [
    [ctx, id, pairId],
    [there, pairId, id],
  ] as const) {
    at.q.run(
      `UPDATE transactions SET transfer_pair_id = @b, transfer_account_id = NULL, transfer_linked = 1, needs_review = 0, not_counted = 0, included = 0, transfer_hint = 0,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = @a AND ledger_id = @ledger`,
      { a, b },
    )
    const categoryId = transferCategoryId(at, receives)
    if (categoryId !== null) setTransferCategory(at, a, categoryId)
    // Each ledger's own recurring items: a side stays its item's payment, or one that fits takes it.
    settleTransferSide(at, a)
  }
  // Filed there as an expense or income before: its payee no longer learns that category.
  if (was.source === 'user' && was.categoryId && !isTransferCategory(there, was.categoryId) && isTransferCategory(there, getRow(there, pairId).category_id)) {
    learn(there, was.payeeKey, was.amount, was.categoryId, -1)
  }
  recordActivity(there, across!.actor, {
    action: 'update',
    entity: 'transaction',
    entityId: pairId,
    summary: `Linked ${was.payee} ${formatMoney(was.amount, was.currency)} on ${was.date} as a transfer with a record in ${ctx.ledger.name}`,
    before: { transferPairId: null },
    after: { transferPairId: id },
  })
}

/**
 * Makes a transaction a transfer whose other side is the row you chose, as it is now (saved, and
 * free of the other side it had), in the caller's database transaction. The row must be one of its
 * candidates (transferCandidates), in `accountId` when given. What was said before of the two (not
 * a transfer) no longer holds, the row takes `pair`'s fee and discount, and the two are bonded as
 * bondNamed bonds. A row another ledger holds is linked across the two ledgers (linkAcross).
 */
function chooseTransfer(ctx: AppContext, id: number, pairId: number, accountId: number | null, pair: { feeMinor?: number; discountMinor?: number }, across?: Across) {
  const row = getRow(ctx, id)
  const chosen = ctx.q.get<{ accountId: number; payeeKey: string; amount: number; categoryId: number | null; source: string | null }>(
    'SELECT account_id AS accountId, payee_key AS payeeKey, amount_minor AS amount, category_id AS categoryId, category_source AS source FROM transactions WHERE ledger_id = @ledger AND id = ?',
    pairId,
  )
  if (!chosen) return linkAcross(ctx, id, pairId, accountId, pair, across)
  if (accountId !== null && accountId !== chosen.accountId) badRequest(OTHER_ACCOUNT)
  const amount = transferAmount(row.amount_minor, row.transfer_fee_minor, row.transfer_discount_minor)
  if (amount <= 0) badRequest(NOTHING_TO_TRANSFER)
  // Never `near`: the chosen row's transfer amount must be this one's.
  const query = { accountId: chosen.accountId, ownAccountId: row.account_id, amountMinor: amount, side: row.amount_minor < 0 ? ('in' as const) : ('out' as const), date: row.date, ...pair, exceptId: id }
  if (!transferCandidates(ctx, query, pairId).length) badRequest(NOT_A_CANDIDATE)
  ctx.q.run(
    `DELETE FROM transfer_rejections WHERE in_id IN (SELECT id FROM transactions WHERE ledger_id = @ledger AND id IN (@id, @pairId))
       AND out_id IN (SELECT id FROM transactions WHERE ledger_id = @ledger AND id IN (@id, @pairId))`,
    { id, pairId },
  )
  ctx.q.run(
    'UPDATE transactions SET transfer_fee_minor = coalesce(@fee, transfer_fee_minor), transfer_discount_minor = coalesce(@discount, transfer_discount_minor) WHERE id = @pairId AND ledger_id = @ledger',
    { pairId, fee: pair.feeMinor ?? null, discount: pair.discountMinor ?? null },
  )
  bond(ctx, id, pairId, { named: true })
  // Filed by you as an expense or income before: its payee no longer learns that category.
  if (chosen.source === 'user' && chosen.categoryId && !isTransferCategory(ctx, chosen.categoryId) && isTransferCategory(ctx, getRow(ctx, pairId).category_id)) {
    learn(ctx, chosen.payeeKey, chosen.amount, chosen.categoryId, -1)
  }
}

/**
 * The records that could be a transfer's other side (transferCandidates), up to 20 in this ledger.
 * With `across`, then the ones on the account in each other ledger that has it, isn't archived and
 * the caller may use, up to 20 each, with the ledger that holds them: never `auto`, as nothing
 * links across ledgers by itself. An account this ledger doesn't have, with no such ledger: none,
 * or 403 for a key limited to some ledgers (the same answer for an account that isn't there).
 */
export function listTransferCandidates(ctx: AppContext, query: z.output<typeof transferCandidatesQuerySchema>, across?: Across): TransferCandidate[] {
  const lines = (at: AppContext, ledger: TransferCandidate['ledger']) => {
    const found = transferCandidates(at, query).filter((f, i) => i < 20 || f.current)
    const list = getTransactions(at, found.map((f) => f.id))
    return found.map((f, i) => ({ transaction: list[i]!, ledger, auto: !ledger && f.auto, current: f.current, exact: f.exact }))
  }
  const has = ctx.accountWide.ledgers(query.accountId)
  const others = across ? has.filter((l) => l.ledgerId !== ctx.ledger.id && mayUse(ctx, l.ledgerId)) : []
  if (ctx.usable && !others.length && !has.some((l) => l.ledgerId === ctx.ledger.id)) forbidden(NOT_THIS_KEYS)
  return [...lines(ctx, null), ...others.filter((l) => !l.archived).flatMap((l) => lines(ctxThere(ctx, across!, l.ledgerId), { slug: l.slug, name: l.name }))]
}

export interface CreateOptions {
  origin?: 'manual' | 'import' | 'sync'
  importBatchId?: number | null
  /** Pre-computed suggestion (import); `undefined` computes one now. */
  suggestion?: SuggestionResult | null
  useAi?: boolean
  skipRecurring?: boolean
  /** For `transferPairId` naming a record another ledger holds (linkAcross). */
  across?: Across
}

interface ResolvedCategory {
  categoryId: number | null
  source: CategorySource | null
  confidence: number | null
  needsReview: boolean
}

/** The transfer category an outside transfer takes when none is sent: the ledger's, as a transfer made with an account takes it (400 with none). */
const outsideCategoryId = (ctx: AppContext, accountId: number, amountMinor: number): number =>
  transferCategoryId(ctx, amountMinor > 0 ? ctx.q.pluck<string>('SELECT type FROM ledger_accounts WHERE ledger_id = @ledger AND id = ?', accountId) : undefined) ??
  badRequest('Add a transfer category first, like Transfer.')

export async function createTransaction(ctx: AppContext, sent: CreateInput, opts: CreateOptions = {}): Promise<Transaction> {
  let input = sent
  // A transfer with an account not in Chipmunk: a record in a transfer category with no other side, only when asked for.
  if (input.transferOutside) {
    if (input.transferAccountId || input.transferPairId || input.transferNew) badRequest(IN_OR_OUTSIDE)
    if (input.parts?.length) badRequest('A transfer can’t be split into categories.')
    if (input.categoryId && !isTransferCategory(ctx, input.categoryId)) badRequest(TRANSFERS_CATEGORY)
    if (!input.categoryId) input = { ...input, categoryId: outsideCategoryId(ctx, input.accountId, input.amountMinor) }
  }
  // A transfer category is for a transfer: a record with no other side isn't filed under one.
  else if (!input.transferAccountId && !input.transferPairId && isTransferCategory(ctx, input.categoryId ?? null)) badRequest(TRANSFER_CATEGORY_ONLY)
  if (input.parts?.length) {
    // Split into categories from the start: nothing is suggested, and all of it or none is added.
    const { parts, ...rest } = input
    const id = ctx.q.transaction(() => {
      const id = insertTransaction(ctx, { ...rest, categoryId: null }, { ...opts, suggestion: null })
      setParts(ctx, id, parts)
      return id
    })
    return getTransaction(ctx, id)
  }
  let suggestion = opts.suggestion
  if (suggestion === undefined && !input.categoryId && !input.transferAccountId && !input.transferPairId) {
    suggestion = await suggestCategory(ctx, {
      payee: input.payee,
      amountMinor: input.amountMinor,
      accountId: input.accountId,
      date: input.date,
      notes: input.notes,
      useAi: opts.useAi,
    })
  }
  const id = insertTransaction(ctx, input, { ...opts, suggestion: suggestion ?? null })
  return getTransaction(ctx, id)
}

/** Synchronous insert used directly by imports (inside one SQLite transaction) and by createTransaction. */
export function insertTransaction(ctx: AppContext, input: CreateInput, opts: CreateOptions & { suggestion: SuggestionResult | null }): number {
  const account = ctx.q.get<{ id: number; name: string; currency: string }>(
    'SELECT id, name, currency FROM ledger_accounts WHERE ledger_id = @ledger AND id = ?',
    input.accountId,
  )
  if (!account) badRequest('That account does not exist')
  if (input.transferNew && input.transferPairId) badRequest(NEW_OR_CHOSEN)
  if (input.transferNew && !input.transferAccountId) badRequest(NEW_NEEDS_ACCOUNT)
  const chosen = input.transferPairId ? chosenAccount(ctx, input.transferPairId, opts.across) : null
  const transferAccountId = input.transferAccountId ?? chosen
  // An account of another ledger is the other end only as the account of the record chosen there.
  const target = transferAccountId
    ? (ctx.q.get<{ id: number }>('SELECT id FROM ledger_accounts WHERE ledger_id = @ledger AND id = ?', transferAccountId) ??
      (transferAccountId === chosen ? { id: chosen } : input.transferPairId ? badRequest(OTHER_ACCOUNT) : refuseAccountElsewhere(ctx, transferAccountId, !!input.transferNew)))
    : undefined
  if (target && target.id === account.id) badRequest('Pick a different account to transfer to')
  const fee = input.transferFeeMinor ?? 0
  const discount = input.transferDiscountMinor ?? 0
  if (!target && (input.pairFeeMinor || input.pairDiscountMinor)) badRequest('Only a transfer with another account has a fee or discount on its other side.')
  if (fee || discount) {
    if (!target) badRequest('Only a transfer has a fee or a discount.')
    if (transferAmount(input.amountMinor, fee, discount) <= 0) badRequest(NOTHING_TO_TRANSFER)
  }
  if (input.externalId && findByExternalId(ctx, account.id, input.externalId)) {
    throw new HTTPException(409, { message: `This account already has a transaction with externalId “${input.externalId}”` })
  }

  if (input.datetime && input.datetime.slice(0, 10) !== input.date) badRequest('Its time must be on its date')
  const payeeKey = payeeKeyOf(ctx, input.payee)
  const resolved: ResolvedCategory = { categoryId: input.categoryId ?? null, source: null, confidence: null, needsReview: false }
  if (resolved.categoryId) resolved.source = 'user'
  if (!target && !resolved.categoryId && opts.suggestion?.categoryId) {
    const s = opts.suggestion
    resolved.categoryId = s.categoryId
    resolved.source = s.source === 'ai' ? 'ai' : 'history'
    resolved.confidence = s.confidence
    resolved.needsReview = !s.autoApply
  }
  // A bank or file row that would have been filed under a transfer category: no category, and the mark, to review.
  const hinted = !target && !resolved.categoryId && !!opts.suggestion?.transferHint && (opts.origin ?? 'manual') !== 'manual'
  if (hinted) resolved.needsReview = true

  const insert = (values: Record<string, unknown>) =>
    Number(
      ctx.q.run(
        `INSERT INTO transactions (ledger_id, account_id, date, datetime, amount_minor, currency, payee, payee_key, name, category_id, category_source,
           category_confidence, needs_review, notes, status, origin, import_batch_id, external_id, transfer_fee_minor, transfer_discount_minor, not_counted, included, transfer_hint)
         VALUES (@ledger, @accountId, @date, @datetime, @amount, @currency, @payee, @payeeKey, @name, @categoryId, @source, @confidence, @needsReview,
           @notes, @status, @origin, @batch, @externalId, @fee, @discount, @notCounted, @included, @hint)`,
        values,
      ).lastInsertRowid,
    )

  // `counting`, or the older `notCounted`.
  const counting: Counting = input.counting ?? (input.notCounted ? 'exclude' : 'category')
  const id = ctx.q.transaction(() => {
    const base = {
      date: input.date,
      datetime: input.datetime ?? null,
      payee: input.payee,
      payeeKey,
      name: input.name?.trim() || null,
      categoryId: resolved.categoryId,
      source: resolved.source,
      confidence: resolved.confidence,
      needsReview: resolved.needsReview ? 1 : 0,
      notes: input.notes ?? null,
      status: input.status,
      origin: opts.origin ?? 'manual',
      batch: opts.importBatchId ?? null,
    }
    const txId = insert({
      ...base,
      accountId: account.id,
      amount: input.amountMinor,
      currency: account.currency,
      externalId: input.externalId ?? null,
      fee,
      discount,
      // A transfer follows its category: only a side with another ledger's record can be set by hand, once it is linked (below).
      notCounted: counting === 'exclude' && !target ? 1 : 0,
      included: counting === 'include' && !target ? 1 : 0,
      hint: hinted ? 1 : 0,
    })
    const pairFees = { feeMinor: input.pairFeeMinor, discountMinor: input.pairDiscountMinor }
    if (input.transferPairId) chooseTransfer(ctx, txId, input.transferPairId, input.transferAccountId ?? null, pairFees, opts.across)
    else if (target) {
      const made = makeTransfer(ctx, txId, target.id, pairFees, input.transferNew)
      if (made.added && input.tags.length) setTags(ctx, made.pairId!, input.tags)
    }
    if (target && input.counting && pairedElsewhere(ctx, getRow(ctx, txId))) setCounting(ctx, txId, input.counting)
    if (input.tags.length) setTags(ctx, txId, input.tags)
    return txId
  })

  if (resolved.source === 'user' && !target) learn(ctx, payeeKey, input.amountMinor, resolved.categoryId)
  // One that waits for review (the mark, or a review rule's) isn't taken by a recurring item meanwhile. Of a transfer, an item takes one side.
  const waits = hinted || ((opts.origin ?? 'manual') !== 'manual' && heldForReview(ctx, input.payee))
  if (opts.skipRecurring || waits) return id
  if (target) settleTransferSide(ctx, id)
  else matchRecurring(ctx, id)
  return id
}

export function updateTransaction(ctx: AppContext, id: number, update: UpdateInput, across?: Across): Transaction {
  const row = getRow(ctx, id)
  // A balance adjustment stays what it is: no category, never counted, no transfer, no recurring item's payment, on its account.
  if (
    row.adjustment &&
    (update.categoryId != null ||
      !!update.parts?.length ||
      (update.counting !== undefined && update.counting !== 'exclude') ||
      update.notCounted === false ||
      update.transferAccountId != null ||
      update.transferPairId != null ||
      !!update.transferNew ||
      update.transferOutside === true ||
      update.recurringItemId != null ||
      (update.accountId !== undefined && update.accountId !== row.account_id))
  ) {
    badRequest(ADJUSTMENT_ONLY)
  }
  // Its other side when another ledger holds it: where it is. `far` only for a caller who may use that ledger, and when it names this record back.
  const farSide = row.transfer_pair_id && row.pair_account_id === null ? ctx.accountWide.otherSides([row.transfer_pair_id]).find((o) => o.ledgerId !== ctx.ledger.id) : undefined
  const far = farSide && farSide.pairId === id && mayUse(ctx, farSide.ledgerId) ? farSide : undefined
  const pairAccount = row.pair_account_id ?? far?.accountId ?? null
  // Split into categories: `parts` says how, and `categoryId` is left aside. On one that's split, one
  // category (or no parts) undoes the split, and with neither the split stays. Added to a recurring
  // item, it takes the item's category, as its payments share one: `categoryId` is left aside then too.
  const links = update.recurringItemId != null && update.recurringItemId !== row.recurring_item_id
  let input = update.parts?.length || links ? { ...update, categoryId: undefined } : update
  // A transfer with an account not in Chipmunk: `true` makes it one, in the transfer category sent, the one it has, or the ledger's.
  const outside = input.transferOutside === true
  if (outside) {
    if (input.transferAccountId != null || input.transferPairId != null || input.transferNew) badRequest(IN_OR_OUTSIDE)
    if (input.parts?.length) badRequest('A transfer can’t be split into categories.')
    // No category is the default one for a transfer being made, as with an account. One that stays as it is keeps a transfer category.
    if (input.categoryId === null ? !!row.outside : input.categoryId !== undefined && !isTransferCategory(ctx, input.categoryId)) badRequest(TRANSFERS_CATEGORY)
    if (input.categoryId == null) input = { ...input, categoryId: isTransferCategory(ctx, row.category_id) ? row.category_id : outsideCategoryId(ctx, row.account_id, row.amount_minor) }
  } else if (input.transferOutside === false && row.outside && input.categoryId === undefined && input.transferAccountId == null && input.transferPairId == null) {
    // `false` on one: an expense or income, with no category unless one is sent.
    input = { ...input, categoryId: null }
  }
  const wasSplit = isSplitIntoCategories(ctx, id)
  const parts = input.parts?.length ? checkParts(ctx, id, input.parts, input.amountMinor ?? row.amount_minor) : null
  // The record chosen as its other side, when it isn't that already.
  const pickId = input.transferPairId != null && input.transferPairId !== row.transfer_pair_id ? input.transferPairId : null
  if (input.transferNew && input.transferPairId != null) badRequest(NEW_OR_CHOSEN)
  if (input.transferNew && input.transferAccountId == null) badRequest(NEW_NEEDS_ACCOUNT)
  if (pickId !== null && input.transferAccountId === null) badRequest('Choose a record as the other side, or say it has no other account, not both.')
  if (input.transferPairId != null && pickId === null && input.transferAccountId != null && input.transferAccountId !== pairAccount) badRequest(OTHER_ACCOUNT)
  // A transfer isn't split into categories: making it one undoes the split, as setting one category does.
  if (parts && (input.transferAccountId != null || pickId !== null)) badRequest('A transfer can’t be split into categories.')
  const undoesSplit = wasSplit && !parts && (input.categoryId !== undefined || input.parts !== undefined || input.transferAccountId !== undefined || pickId !== null)
  if (input.counting === 'include' && row.split_of !== null) throw new HTTPException(409, { message: SHARE_NEVER_COUNTS })
  const itemWasPaidOff = row.recurring_item_id ? paidOff(ctx, row.recurring_item_id) : false
  const sets: string[] = []
  const params: Record<string, unknown> = { id }
  const set = (col: string, key: string, value: unknown) => {
    sets.push(`${col} = @${key}`)
    params[key] = value
  }

  if (input.accountId !== undefined && input.accountId !== row.account_id) {
    const acc = ctx.q.get<{ id: number; currency: string }>('SELECT id, currency FROM ledger_accounts WHERE ledger_id = @ledger AND id = ?', input.accountId)
    if (!acc) badRequest('That account does not exist')
    if (pickId === null && acc.id === (input.transferAccountId !== undefined ? input.transferAccountId : ((row.transfer_pair_id ? (pairAccount ?? farSide?.accountId) : null) ?? row.transfer_account_id))) {
      badRequest('A transfer needs two different accounts')
    }
    set('account_id', 'accountId', acc.id)
    set('currency', 'currency', acc.currency)
  }
  if (input.date !== undefined) set('date', 'date', input.date)
  // Its time of day, on its date: moving the date keeps the time.
  const datetime =
    input.datetime !== undefined ? input.datetime : row.datetime && input.date !== undefined ? `${input.date}${row.datetime.slice(10)}` : undefined
  if (datetime && datetime.slice(0, 10) !== (input.date ?? row.date)) badRequest('Its time must be on its date')
  if (datetime !== undefined) set('datetime', 'datetime', datetime)
  if (input.amountMinor !== undefined) set('amount_minor', 'amount', input.amountMinor)
  if (input.transferFeeMinor !== undefined) set('transfer_fee_minor', 'fee', input.transferFeeMinor)
  if (input.transferDiscountMinor !== undefined) set('transfer_discount_minor', 'discount', input.transferDiscountMinor)
  if (input.notes !== undefined) set('notes', 'notes', input.notes)
  // A recurring item's payments share its name (renamed below); any other transaction has its own.
  const nameItemId = input.recurringItemId !== undefined ? input.recurringItemId : row.recurring_item_id
  const newName = input.name === undefined ? undefined : input.name?.trim() || null
  // A refund of one purchase has its name (the refunds_follow_name trigger keeps it so).
  if (newName !== undefined && newName !== row.name && isRefundOfOne(ctx, id)) {
    badRequest('It has the name of the purchase it refunds. Rename that one, or unlink it.')
  }
  if (newName !== undefined && !nameItemId) set('name', 'name', newName)
  if (input.status !== undefined) set('status', 'status', input.status)
  // Off the item it was on. Another item takes it below, as a payment added by hand (addPayment).
  if (input.recurringItemId !== undefined && input.recurringItemId !== row.recurring_item_id) set('recurring_item_id', 'recurringItemId', null)

  let payeeKey = row.payee_key
  // A synced or imported one's payee is what the bank or file sent: matching and learning go by it.
  if (input.payee !== undefined && input.payee !== row.payee && row.origin !== 'manual') {
    badRequest('Its payee is what the bank or file sent. Give the payee an alias instead: it shows on all its transactions.')
  }
  if (input.payee !== undefined && input.payee !== row.payee) {
    payeeKey = payeeKeyOf(ctx, input.payee)
    set('payee', 'payee', input.payee)
    set('payee_key', 'payeeKey', payeeKey)
  }

  // A synced transaction you correct keeps your amount and date: syncs leave them alone from then on.
  const corrects = (input.amountMinor !== undefined && input.amountMinor !== row.amount_minor) || (input.date !== undefined && input.date !== row.date)
  if (input.corrected === false) set('corrected_at', 'correctedAt', null)
  else if (!row.corrected_at && (input.corrected || (row.external_id && corrects))) set('corrected_at', 'correctedAt', ctx.now().toISOString())

  const categoryChanged = input.categoryId !== undefined && (input.categoryId !== row.category_id || wasSplit)
  // Money in linked in full has its bill's category (the links_follow_bill trigger keeps it so), or its bills'.
  if (categoryChanged && row.category_source === 'linked') {
    badRequest('It has the category of what it pays back. Change that one’s, or unlink it.')
  }
  const confirmsSuggestion = input.categoryId !== undefined && !categoryChanged && !!row.needs_review && !row.transfer_hint
  if (categoryChanged) {
    set('category_id', 'categoryId', input.categoryId)
    set('category_source', 'source', input.categoryId ? 'user' : null)
    set('category_confidence', 'confidence', null)
  }
  if (categoryChanged || confirmsSuggestion) set('needs_review', 'needsReview', 0)
  // Its other end now: its other side's account, or the one it names while it waits.
  const otherAccount = (row.transfer_pair_id ? pairAccount : null) ?? row.transfer_account_id
  const wasTransfer = !!row.transfer_pair_id || row.transfer_account_id !== null
  // A transfer with another account: one that isn't its other end already, or one it's still waiting for (it looks again).
  const toAccount = input.transferAccountId ?? null
  const toTransferCategory = input.categoryId != null && isTransferCategory(ctx, input.categoryId)
  if (pickId !== null && categoryChanged && !toTransferCategory) badRequest(TRANSFERS_CATEGORY)
  // None of the rows there: already so when its other side there is one the app added.
  const renews = !!input.transferNew && !(pairAdded(row) && toAccount === otherAccount)
  const makes = toAccount !== null && (toAccount !== otherAccount || !row.transfer_pair_id || renews)
  // No category sent with a transfer being made is the default one. One that stays as it is keeps a transfer category.
  if (toAccount !== null && categoryChanged && !toTransferCategory && (input.categoryId != null || !makes)) badRequest(TRANSFERS_CATEGORY)
  const picks = pickId !== null
  // A transfer put in an expense or income category (or none) is an expense or income again.
  const becomesOrdinary = wasTransfer && toAccount === null && categoryChanged && !toTransferCategory
  // Its other side goes: said so (either way of saying it), to another account, or it's no transfer any more.
  const lets = input.transferPairId === null || input.transferAccountId === null || becomesOrdinary || outside
  const unlinksTransfer = row.transfer_pair_id !== null && (lets || makes || picks)
  // A transfer category is for a transfer: one with no other side after this takes none, unless it's made an outside transfer or is
  // one already (and isn't told to stop being one). A split row's is the split's.
  if (toTransferCategory && !makes && !picks && !outside && (wasTransfer ? lets : row.outside ? input.transferOutside === false : input.categoryId !== row.category_id) && row.split_of === null) {
    badRequest(TRANSFER_CATEGORY_ONLY)
  }
  // The other side's amount follows this one's when it was entered by hand. One from a bank or a file is never changed by its pair.
  const follows = !!row.transfer_pair_id && row.pair_origin === 'manual' && !unlinksTransfer
  // An entered transfer is one thing: its other side has this one's date, status, payee and name too.
  const whole = follows && isEnteredTransfer(row)
  if (makes || picks || (outside && !row.outside)) {
    if (row.split_of !== null || row.split_payment) throw new HTTPException(409, { message: 'It’s part of a payment split between ledgers, so it can’t be made a transfer. Change or undo the split first.' })
    if (linksFor(ctx, [id]).get(id)?.length) badRequest('It’s linked as a refund or payback, so it can’t be a transfer. Unlink it first.')
  }

  // A split payment and its split rows keep what the split goes by (splits.ts), and so does a split
  // payment on the other side of a transfer, which follows this one (checked as it follows, below).
  const amountChanges = input.amountMinor !== undefined && input.amountMinor !== row.amount_minor
  // A side from a bank or a file has the amount the bank or the file says, while it's a transfer's side: one it stays, is made
  // by this request, or waits to be.
  if (amountChanges && !handEntered(row) && (makes || picks || (wasTransfer && !lets))) {
    const names = accountNames(ctx, true)
    const mine = `The ${names.get(row.account_id)} side is from a bank or a file, so its amount can’t be changed.`
    badRequest(
      !row.transfer_pair_id || unlinksTransfer || farSide
        ? `${mine} Set a fee or a discount instead.`
        : row.pair_origin === 'manual'
          ? `${mine} Change the ${names.get(row.pair_account_id ?? -1)} side’s amount, or set a fee or a discount.`
          : 'Both sides of this transfer are from a bank or a file, so neither amount can be changed. Set a fee or a discount on a side instead.',
    )
  }
  // What the balance is checked for: an amount, a fee or a discount that's no longer what it was, not one sent as it is.
  const differs = (sent: number | undefined, was: number) => sent !== undefined && sent !== was
  const givesPairFees = input.pairFeeMinor !== undefined || input.pairDiscountMinor !== undefined
  // The two sides must balance, which takes the other ledger's record: its money changes only for a caller who may use both ledgers.
  if (farSide && !unlinksTransfer && !(far && across) && (amountChanges || differs(input.transferFeeMinor, row.transfer_fee_minor) || differs(input.transferDiscountMinor, row.transfer_discount_minor) || givesPairFees)) {
    forbidden(NEEDS_BOTH)
  }
  // Money in that pays back a bill another ledger holds counts there, by its date and whether it is set to Exclude.
  const excludes = input.counting !== undefined ? input.counting === 'exclude' : input.notCounted
  if (row.amount_minor > 0 && (amountChanges || (input.date !== undefined && input.date !== row.date) || (excludes !== undefined && excludes !== !!row.not_counted))) {
    guardLinksAcross(ctx, [id])
  }
  const dateChanges = (input.date !== undefined && input.date !== row.date) || (datetime !== undefined && datetime !== row.datetime)
  const payeeChanges = input.payee !== undefined && input.payee !== row.payee
  const statusChanges = input.status !== undefined && input.status !== row.status
  const part = row.split_of !== null || row.split_payment ? splitPartOf(ctx, id) : null
  if (part) {
    checkSplitEdit(ctx, part, {
      amountMinor: amountChanges ? input.amountMinor : undefined,
      date: dateChanges,
      account: input.accountId !== undefined && input.accountId !== row.account_id,
      payee: payeeChanges,
      status: statusChanges,
      recurringItem: input.recurringItemId !== undefined && input.recurringItemId !== row.recurring_item_id,
      categoryId: categoryChanged ? (input.categoryId ?? null) : undefined,
    })
  }

  // All of it or none: a recurring item that refuses the payment leaves everything as it was.
  ctx.q.transaction(() => {
    if (sets.length) {
      sets.push(`updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`)
      ctx.q.run(`UPDATE transactions SET ${sets.join(', ')} WHERE id = @id AND ledger_id = @ledger`, params)
    }
    if (parts) saveParts(ctx, id, parts)
    else if (undoesSplit) saveParts(ctx, id, [])
    if (input.tags !== undefined) setTags(ctx, id, input.tags)
    if (unlinksTransfer) unpairTransfer(ctx, id, { reject: true, deleteEntered: true, across })
    if (lets) ctx.q.run('UPDATE transactions SET transfer_account_id = NULL WHERE id = ? AND ledger_id = @ledger', id)
    // No transfer any more: an expense or income, which can't keep a transfer category. An outside transfer keeps one, and is a transfer still.
    if (lets && wasTransfer && !makes) {
      if (!outside) ctx.q.run(`UPDATE transactions SET ${NO_TRANSFER_CATEGORY} WHERE id = ? AND ledger_id = @ledger`, id)
      // You said it's no transfer: no rule marks a bank's or a file's record of the two as looking like one afterwards (NOT_A_TRANSFER).
      ctx.q.run(
        "INSERT OR IGNORE INTO transfer_rejections (in_id, out_id) SELECT id, id FROM transactions WHERE ledger_id = @ledger AND id IN (?, ?) AND origin IN ('sync', 'import')",
        outside ? -1 : id,
        row.transfer_pair_id ?? -1,
      )
    }
    const pairFees = { feeMinor: input.pairFeeMinor, discountMinor: input.pairDiscountMinor }
    if (pickId !== null) chooseTransfer(ctx, id, pickId, toAccount, pairFees, across)
    else if (makes) makeTransfer(ctx, id, toAccount, pairFees, renews)
    // Its amount, a fee or a discount is given: the other side follows, or the two must balance as they are.
    const amountTouched = input.amountMinor !== undefined || input.transferFeeMinor !== undefined || input.transferDiscountMinor !== undefined || givesPairFees
    const now = getRow(ctx, id)
    // The other side as it is, read and written where it's held: in this ledger, or the other one of a transfer across two.
    const pairCtx = far && across ? ctxThere(ctx, across, far.ledgerId) : ctx
    const pair = !makes && !picks && now.transfer_pair_id ? (pairCtx.q.get<TxRow>(`SELECT ${ROW} FROM transactions t WHERE t.id = ? AND t.ledger_id = @ledger`, now.transfer_pair_id) ?? null) : null
    if ((input.pairFeeMinor || input.pairDiscountMinor) && !now.transfer_pair_id) badRequest('It has no other side to give a fee or discount.')
    const moneyChanges =
      amountChanges ||
      differs(input.transferFeeMinor, row.transfer_fee_minor) ||
      differs(input.transferDiscountMinor, row.transfer_discount_minor) ||
      (!!pair && (differs(input.pairFeeMinor, pair.transfer_fee_minor) || differs(input.pairDiscountMinor, pair.transfer_discount_minor)))
    if (pair) {
      if (givesPairFees) {
        pairCtx.q.run(
          'UPDATE transactions SET transfer_fee_minor = coalesce(@feeMinor, transfer_fee_minor), transfer_discount_minor = coalesce(@discountMinor, transfer_discount_minor) WHERE id = @id AND ledger_id = @ledger',
          { id: pair.id, feeMinor: pairFees.feeMinor ?? null, discountMinor: pairFees.discountMinor ?? null },
        )
      }
      const pairFee = pairFees.feeMinor ?? pair.transfer_fee_minor
      const pairDiscount = pairFees.discountMinor ?? pair.transfer_discount_minor
      // Its other side went the way a bank or a file says: this one can't turn round to go the same way.
      if (!follows && now.amount_minor > 0 === pair.amount_minor > 0 && now.amount_minor > 0 !== row.amount_minor > 0) {
        badRequest(far ? 'Its other side is another ledger’s record, so this transfer can’t go the other way.' : 'Its other side is from a bank or a file, so this transfer can’t go the other way.')
      }
      // It names this one's account, when it names one.
      if (now.account_id !== row.account_id) ctx.q.run('UPDATE transactions SET transfer_account_id = ? WHERE id = ? AND ledger_id = @ledger AND transfer_account_id IS NOT NULL', now.account_id, pair.id)
      // Both sides have the same transfer category. Not across ledgers: each side has its own ledger's.
      if (categoryChanged && !far) {
        ctx.q.run("UPDATE transactions SET category_id = ?, category_source = 'user', category_confidence = NULL, needs_review = 0 WHERE id = ? AND ledger_id = @ledger", now.category_id, pair.id)
      }
      if (follows) {
        // Keep a hand-entered other side in step: the same transfer amount (its own fee and discount on top), and for an entered transfer its date, status, payee and name.
        const total = amountTouched
          ? sideTotal(transferAmount(now.amount_minor, now.transfer_fee_minor, now.transfer_discount_minor), now.amount_minor > 0, pairFee, pairDiscount)
          : pair.amount_minor
        if (amountTouched && (total === 0 || total > 0 === now.amount_minor > 0)) badRequest(NOTHING_TO_TRANSFER)
        const pairPart = splitPartOf(ctx, pair.id)
        if (pairPart) checkSplitEdit(ctx, pairPart, { amountMinor: total !== pair.amount_minor ? total : undefined, date: whole && dateChanges, payee: whole && payeeChanges, status: whole && statusChanges })
        ctx.q.run(
          'UPDATE transactions SET date = @date, datetime = @datetime, amount_minor = @amount, status = @status, payee = @payee, payee_key = @payeeKey, name = @name WHERE id = @id AND ledger_id = @ledger',
          {
            id: pair.id,
            // A recurring item's name is its payment's only: the other side keeps its own.
            name: whole && newName !== undefined && !nameItemId ? newName : pair.name,
            date: (whole ? input.date : undefined) ?? pair.date,
            datetime: whole && datetime !== undefined ? datetime : pair.datetime,
            amount: total,
            status: (whole ? input.status : undefined) ?? pair.status,
            payee: (whole ? input.payee : undefined) ?? pair.payee,
            payeeKey: whole && input.payee !== undefined ? payeeKey : pair.payee_key,
          },
        )
        // The other side is a recurring item's payment, and it changed: the item works its payments out again.
        if (pair.recurring_item_id && (total !== pair.amount_minor || (whole && (dateChanges || payeeChanges || statusChanges)))) {
          recalculateRecurring(pairCtx, pair.recurring_item_id, { removed: true, followAmount: true })
        }
      } else if (amountTouched && handEntered(now) && input.amountMinor === undefined) {
        // The other side is the bank's or a file's, so its total stays: this one, entered here, follows the transfer's amount.
        const total = sideTotal(transferAmount(pair.amount_minor, pairFee, pairDiscount), pair.amount_minor > 0, now.transfer_fee_minor, now.transfer_discount_minor)
        if (total === 0 || total > 0 === pair.amount_minor > 0) badRequest(NOTHING_TO_TRANSFER)
        ctx.q.run('UPDATE transactions SET amount_minor = ? WHERE id = ? AND ledger_id = @ledger', total, id)
      }
    }
    // A fee and a discount are a transfer's: one that's no transfer any more loses them.
    const end = getRow(ctx, id)
    const isTransfer = !!end.transfer_pair_id || end.transfer_account_id !== null
    // Whether it counts, written last so it holds through a link made or ended above (each sets it back to follow its category).
    // A transfer inside the ledger, or one waiting for its other side, always follows its category: it never counts. A side
    // with another ledger's record takes `counting`. The older `notCounted` is for an expense or income only: true excludes
    // it, and false takes an Exclude off and leaves an Include.
    const legacy = input.notCounted === undefined || isTransfer ? undefined : input.notCounted ? 'exclude' : end.not_counted ? 'category' : undefined
    const counting = isTransfer && !pairedElsewhere(ctx, end) ? 'category' : (input.counting ?? legacy)
    if (counting !== undefined && counting !== countingOf(end)) setCounting(ctx, id, counting)
    if (!isTransfer && (input.transferFeeMinor || input.transferDiscountMinor)) badRequest('Only a transfer has a fee or a discount.')
    // A row that was no transfer before (a legacy one, from when a transfer could have no other side) keeps what it has until its category changes.
    if (!isTransfer && (wasTransfer || categoryChanged || outside) && (end.transfer_fee_minor || end.transfer_discount_minor)) {
      ctx.q.run('UPDATE transactions SET transfer_fee_minor = 0, transfer_discount_minor = 0 WHERE id = ? AND ledger_id = @ledger', id)
    }
    if (isTransfer && (end.transfer_fee_minor || end.transfer_discount_minor) && transferAmount(end.amount_minor, end.transfer_fee_minor, end.transfer_discount_minor) <= 0) {
      badRequest(NOTHING_TO_TRANSFER)
    }
    // What leaves, less its fee, plus its discount, is what arrives, plus its fee, less its discount. Checked only when
    // this request changed an amount, a fee, a discount or the link: a pair a bank sync left unbalanced holds nothing else up.
    if ((moneyChanges || makes || picks) && end.transfer_pair_id) {
      // A record another ledger holds is read there: the one just chosen, or the one it had. One just made is this ledger's.
      const endFar = picks || makes ? ctx.accountWide.otherSides([end.transfer_pair_id]).find((o) => o.ledgerId !== ctx.ledger.id) : far
      const other = getRow(endFar && across ? ctxThere(ctx, across, endFar.ledgerId) : ctx, end.transfer_pair_id, true)
      const [out, into] = end.amount_minor < 0 ? [end, other] : [other, end]
      const leaves = out.amount_minor < 0 ? transferAmount(out.amount_minor, out.transfer_fee_minor, out.transfer_discount_minor) : 0
      const arrives = into.amount_minor > 0 ? transferAmount(into.amount_minor, into.transfer_fee_minor, into.transfer_discount_minor) : 0
      // A side of zero is neither: nothing leaves and nothing arrives, which balances.
      if (leaves === arrives && leaves <= 0) badRequest(NOTHING_TO_TRANSFER)
      if (leaves !== arrives) {
        const names = accountNames(ctx, true)
        const nameOf = (r: TxRow) => (r === other && endFar ? `${endFar.accountName} in ${endFar.name}` : names.get(r.account_id))
        badRequest(
          `The two sides are ${formatMoney(Math.abs(leaves - arrives), end.currency)} apart: ${formatMoney(leaves, out.currency)} leaves ${nameOf(out)} and ${formatMoney(arrives, into.currency)} reaches ${nameOf(into)}, with each side’s fee and discount counted. Change an amount, a fee or a discount so they match.`,
        )
      }
    }
    // "It's not a transfer": the mark goes, for good (NOT_A_TRANSFER), and what your history says of
    // its payee is suggested, transfer categories passed over. (A category or another account given
    // to it took the mark off already: the transfer_hint_goes trigger.)
    if (input.transferHint === false && end.transfer_hint) {
      ctx.q.run('UPDATE transactions SET transfer_hint = 0, needs_review = 0 WHERE id = ? AND ledger_id = @ledger', id)
      ctx.q.run('INSERT OR IGNORE INTO transfer_rejections (in_id, out_id) VALUES (?, ?)', id, id)
      const s = historySuggestion(ctx, end.payee, end.amount_minor, { noTransfer: true })
      if (s?.categoryId && !isSplitIntoCategories(ctx, id)) {
        ctx.q.run(
          "UPDATE transactions SET category_id = ?, category_source = 'history', category_confidence = ?, needs_review = ? WHERE id = ? AND ledger_id = @ledger",
          s.categoryId,
          s.confidence,
          s.autoApply ? 0 : 1,
          id,
        )
      }
    }
    // Made a transfer: its payee no longer learns the category you gave it before.
    const becameTransfer = !wasTransfer && (!!end.transfer_pair_id || end.transfer_account_id !== null)
    if (becameTransfer && row.category_source === 'user' && row.category_id && row.category_id !== end.category_id && !wasSplit && row.split_of === null) {
      learn(ctx, row.payee_key, row.amount_minor, row.category_id, -1)
    }

    // A recurring item's payments share one category: this one's goes to the item and its other payments.
    // Not a transfer's: its transfer category is its own, and the item's is for its payments that aren't transfers.
    const itemId = input.recurringItemId !== undefined ? input.recurringItemId : row.recurring_item_id
    if (categoryChanged && itemId && !isTransfer && !toTransferCategory) setItemCategory(ctx, itemId, input.categoryId ?? null)
    // And one name: naming this one renames the item.
    if (newName !== undefined && nameItemId && newName !== row.item_name) updateRecurring(ctx, nameItemId, { name: newName })

    // A split row is the split's: nothing learns from it, and no recurring item takes it. Nor does anything learn from a transfer.
    if (!row.transfer_pair_id && !end.transfer_pair_id && end.transfer_account_id === null && row.split_of === null) {
      if (categoryChanged) {
        // A split's category was its largest part's: nothing learned it.
        if (row.category_source === 'user' && row.category_id && !wasSplit) learn(ctx, row.payee_key, row.amount_minor, row.category_id, -1)
        learn(ctx, payeeKey, input.amountMinor ?? row.amount_minor, input.categoryId ?? null)
      } else if (confirmsSuggestion) {
        learn(ctx, payeeKey, input.amountMinor ?? row.amount_minor, row.category_id)
      } else if (parts && !wasSplit) {
        // Split for the first time: its payee no longer learns the category you gave it, as it was before this change.
        if (row.category_source === 'user') learn(ctx, row.payee_key, row.amount_minor, row.category_id, -1)
      } else if (wasSplit && !isSplitIntoCategories(ctx, id)) {
        // Undone with its category kept (by an empty list, or by its new amount): that one is yours, and its payee learns it again.
        learnOwn(ctx, id, 1)
      }
    }
    if (row.split_of === null && input.recurringItemId === undefined) {
      // No longer pending counts too: a recurring item takes it then, as it would a new one.
      const moved =
        input.amountMinor !== undefined || input.date !== undefined || input.payee !== undefined || (input.status !== undefined && input.status !== row.status)
      // A transfer now and not before, or the other way, or no longer waiting for review ("It's not a transfer").
      const turned = isTransfer !== wasTransfer || end.transfer_pair_id !== row.transfer_pair_id || (input.transferHint === false && !!row.transfer_hint)
      // A payment of an item that changed: the item works its payments out again.
      if (moved && row.recurring_item_id) recalculateRecurring(ctx, row.recurring_item_id, { removed: true, followAmount: true, wasPaidOff: itemWasPaidOff })
      // A transfer's side is its item's payment still, or an item takes one side of it. Any other record is taken as a new one.
      else if (turned || (moved && isTransfer)) settleTransferSide(ctx, id)
      else if (moved) matchRecurring(ctx, id)
    }
    // Moved to another item, or taken off one: the old one doesn't take it back, and recalculates.
    if (input.recurringItemId !== undefined && input.recurringItemId !== row.recurring_item_id) {
      if (row.recurring_item_id) {
        ctx.q.run('INSERT OR IGNORE INTO recurring_not_payments (item_id, transaction_id) VALUES (?, ?)', row.recurring_item_id, id)
        giveBackPaidBefore(ctx, row.recurring_item_id, [id])
        ctx.q.run(
          'DELETE FROM recurring_payment_dues WHERE transaction_id IN (SELECT id FROM transactions WHERE ledger_id = @ledger AND id = ?) AND item_id = ?',
          id,
          row.recurring_item_id,
        )
        recalculateRecurring(ctx, row.recurring_item_id, { removed: true, followAmount: true, wasPaidOff: itemWasPaidOff })
      }
      // Onto an item: as adding it by hand there, whatever its amount, and refused as that is.
      if (input.recurringItemId) addPayment(ctx, input.recurringItemId, id)
    }
  })
  return getTransaction(ctx, id)
}

export function acceptSuggestion(ctx: AppContext, id: number): Transaction {
  const row = getRow(ctx, id)
  // One that looks like a transfer has no suggestion to accept: it waits for a category, a link, or "It's not a transfer".
  if (row.needs_review && !row.transfer_hint) {
    ctx.q.run('UPDATE transactions SET needs_review = 0 WHERE id = ? AND ledger_id = @ledger', id)
    learn(ctx, row.payee_key, row.amount_minor, row.category_id)
  }
  return getTransaction(ctx, id)
}

export function acceptAllSuggestions(ctx: AppContext): number {
  const rows = ctx.q.all<{ id: number; payeeKey: string; amountMinor: number; categoryId: number | null }>(
    `SELECT id, payee_key AS payeeKey, amount_minor AS amountMinor, category_id AS categoryId FROM transactions
     WHERE ledger_id = @ledger AND needs_review = 1 AND transfer_hint = 0 AND deleted_at IS NULL`,
  )
  ctx.q.transaction(() => {
    for (const r of rows) {
      ctx.q.run('UPDATE transactions SET needs_review = 0 WHERE id = ? AND ledger_id = @ledger', r.id)
      learn(ctx, r.payeeKey, r.amountMinor, r.categoryId)
    }
  })
  return rows.length
}

/**
 * Deletes it (soft, so it can be restored). An entered transfer is one thing: both sides go, and
 * come back together. A matched transfer's side goes alone, and its other side is unlinked as
 * "not a transfer" unlinks it (unpairTransfer: an expense or income again, with no category),
 * unless that side is a record the app added for the transfer, which goes with it. One another
 * ledger holds always stays there, let go through `across` (403 for a key that can't use that ledger). Not a split
 * payment or a split row, nor a transfer whose other side would go with it and is a split
 * payment: 409 (refuseSplitDelete). Its refund and payback links stay, as inside a ledger: money in
 * another ledger holds that paid it back counts again there until it is restored (sumLinksAcross:
 * 403 for a key that can't use that ledger).
 */
export function deleteTransaction(ctx: AppContext, id: number, across?: Across) {
  const row = getRow(ctx, id)
  refuseSplitDeletes(ctx, row)
  const itemWasPaidOff = row.recurring_item_id ? paidOff(ctx, row.recurring_item_id) : false
  const stamp = new Date().toISOString()
  guardLinksAcross(ctx, [id])
  if (row.transfer_pair_id && !pairAdded(row)) {
    // The other side is a record of its own, which stays.
    ctx.q.transaction(() => {
      unpairTransfer(ctx, id, { reject: true, across, why: 'was deleted' })
      ctx.q.run(`UPDATE transactions SET deleted_at = ?, transfer_fee_minor = 0, transfer_discount_minor = 0, ${NO_TRANSFER_CATEGORY} WHERE id = ? AND ledger_id = @ledger`, stamp, id)
    })
    if (row.recurring_item_id) recalculateRecurring(ctx, row.recurring_item_id, { removed: true, followAmount: true, wasPaidOff: itemWasPaidOff })
    return
  }
  // An entered transfer's other side goes with it, and may be the one a recurring item has.
  const pairItem = pairItemOf(ctx, row)
  const pairItemPaidOff = pairItem ? paidOff(ctx, pairItem) : false
  ctx.q.transaction(() => {
    ctx.q.run('UPDATE transactions SET deleted_at = ? WHERE ledger_id = @ledger AND id IN (?, ?)', stamp, id, row.transfer_pair_id ?? -1)
    sumLinksAcross(ctx, [id])
  })
  if (row.recurring_item_id) recalculateRecurring(ctx, row.recurring_item_id, { removed: true, followAmount: true, wasPaidOff: itemWasPaidOff })
  if (pairItem) recalculateRecurring(ctx, pairItem, { removed: true, followAmount: true, wasPaidOff: pairItemPaidOff })
}

/** The recurring item a transfer's other side in this ledger is a payment of, when it isn't this side's own. */
function pairItemOf(ctx: AppContext, row: TxRow): number | null {
  if (!row.transfer_pair_id) return null
  const itemId = ctx.q.pluck<number | null>('SELECT recurring_item_id FROM transactions WHERE ledger_id = @ledger AND id = ?', row.transfer_pair_id) ?? null
  return itemId !== row.recurring_item_id ? itemId : null
}

/**
 * Restores it, with the other side of a transfer that was deleted with it. Another ledger holds that
 * side once one of the two went there with its account: it is restored there through `across`, and
 * its ledger's activity says so, so the two come back paired across the ledgers. A key that can't
 * use that ledger restores neither (403, and without `across`): one side alone would be half a
 * transfer. A transfer that was waiting for its other side looks for it again.
 */
export function restoreTransaction(ctx: AppContext, id: number, across?: Across): Transaction {
  const row = getRow(ctx, id, true)
  const far = row.deleted_at && row.transfer_pair_id ? ctx.accountWide.otherSides([row.transfer_pair_id]).find((o) => o.ledgerId !== ctx.ledger.id && o.deleted) : undefined
  if (far && (!across || !mayUse(ctx, far.ledgerId))) forbidden(RESTORE_NEEDS_BOTH)
  guardLinksAcross(ctx, [id])
  ctx.q.transaction(() => {
    ctx.q.run('UPDATE transactions SET deleted_at = NULL, removed_at = NULL WHERE ledger_id = @ledger AND id IN (?, ?)', id, row.transfer_pair_id ?? -1)
    if (far) {
      const there = across!.ctxOf(far.ledgerId)
      there.q.run('UPDATE transactions SET deleted_at = NULL, removed_at = NULL WHERE ledger_id = @ledger AND id = ?', far.id)
      const t = getTransaction(there, far.id)
      recordActivity(there, across!.actor, { action: 'restore', entity: 'transaction', entityId: far.id, summary: `Restored ${t.payee} ${formatMoney(t.amountMinor, t.currency)} on ${t.date} with its other side in ${ctx.ledger.name}` })
    }
    sumLinksAcross(ctx, [id])
  })
  if (!row.transfer_pair_id && row.transfer_account_id !== null) bondNamed(ctx, id)
  if (row.recurring_item_id) recalculateRecurring(ctx, row.recurring_item_id, { followAmount: true })
  const pairItem = pairItemOf(ctx, row)
  if (pairItem) recalculateRecurring(ctx, pairItem, { followAmount: true })
  return getTransaction(ctx, id)
}

/** Refuses (409) deleting a split payment or a split row, or a transfer whose other side goes with it and is a split payment. */
function refuseSplitDeletes(ctx: AppContext, row: TxRow) {
  refuseSplitDelete(ctx, row.id)
  if (pairAdded(row)) refuseSplitDelete(ctx, row.transfer_pair_id!)
}

export function bulkUpdate(ctx: AppContext, input: BulkInput, across?: Across): { updated: number } {
  // What's refused for any of them, before anything changes: deleting part of a split, a split row's category counted in
  // totals, or a transfer category for one that's no transfer (an outside transfer may take another).
  const toTransferCategory = input.categoryId != null && isTransferCategory(ctx, input.categoryId)
  if (input.delete || input.categoryId !== undefined) {
    for (const id of input.ids) {
      const row = ctx.q.get<TxRow>(`SELECT ${ROW} FROM transactions t WHERE t.id = ? AND t.ledger_id = @ledger AND t.deleted_at IS NULL`, id)
      if (!row) continue
      if (input.delete) refuseSplitDeletes(ctx, row)
      else if (!row.adjustment && row.category_source !== 'linked' && row.split_of === null && !row.transfer_pair_id && row.transfer_account_id === null && !row.outside && input.categoryId !== row.category_id && toTransferCategory) {
        badRequest(TRANSFER_CATEGORY_ONLY)
      } else if (row.split_of !== null && row.category_source !== 'linked') {
        const edit: SplitEdit = { categoryId: input.categoryId ?? null }
        checkSplitEdit(ctx, splitPartOf(ctx, id)!, edit)
      }
    }
  }
  let updated = 0
  // All of them or none: one that is refused (a link with a ledger the key can't use, say) leaves the ones before it as they were.
  ctx.q.transaction(() => {
    for (const id of input.ids) {
      const row = ctx.q.get<{ id: number; deleted_at: string | null; category_source: string | null; with_account: number; split_of: number | null; adjustment: number }>(
        'SELECT id, deleted_at, category_source, transfer_pair_id IS NOT NULL OR transfer_account_id IS NOT NULL AS with_account, split_of, adjustment FROM transactions WHERE id = ? AND ledger_id = @ledger',
        id,
      )
      if (!row || row.deleted_at) continue
      if (input.delete) {
        deleteTransaction(ctx, id, across)
        updated++
        continue
      }
      // Money in linked in full keeps what it pays back's category. A transfer stays one: an expense or
      // income category would take its other side off, which is for one edit at a time.
      const keepsTransfer = !!row.with_account && !toTransferCategory
      // A balance adjustment has no category and never counts: it is skipped for both, and takes the tags.
      if (input.categoryId !== undefined && row.category_source !== 'linked' && !keepsTransfer && !row.adjustment) updateTransaction(ctx, id, { categoryId: input.categoryId }, across)
      // A share of a split payment never counts, and a transfer inside the ledger is left as it is (updateTransaction). The older `notCounted` skips every transfer.
      if (input.counting !== undefined) {
        if (row.split_of === null && !row.adjustment) updateTransaction(ctx, id, { counting: input.counting })
      } else if (input.notCounted !== undefined && !row.with_account && !row.adjustment) updateTransaction(ctx, id, { notCounted: input.notCounted })
      if (input.acceptSuggestions) acceptSuggestion(ctx, id)
      if (input.addTags?.length || input.removeTags?.length) {
        const current = (tagsFor(ctx, [id]).get(id) ?? []).map((t) => t.name)
        const remove = new Set((input.removeTags ?? []).map((t) => t.replace(/^#/, '').toLowerCase()))
        const next = [...new Set([...current.filter((t) => !remove.has(t)), ...(input.addTags ?? [])])]
        setTags(ctx, id, next)
      }
      updated++
    }
  })
  return { updated }
}

/** Every transaction (deleted ones included) by id, in id order, for before/after comparisons. */
function snapshot(ctx: AppContext, ids: number[]): Map<number, Transaction & { deleted: boolean }> {
  const out = new Map<number, Transaction & { deleted: boolean }>()
  if (!ids.length) return out
  const rows = ctx.q.all<TxRow>(
    `SELECT ${ROW} FROM transactions t WHERE t.ledger_id = @ledger AND t.id IN (SELECT value FROM json_each(?)) ORDER BY t.id`,
    JSON.stringify(ids),
  )
  const list = dtos(ctx, rows)
  rows.forEach((r, i) => out.set(r.id, { ...list[i]!, deleted: !!r.deleted_at }))
  return out
}

/** Applies `fn` to the given transactions and reports exactly which fields changed on each. */
export function withChanges(ctx: AppContext, ids: number[], fn: () => void): Omit<BulkResult, 'dryRun'> {
  const before = snapshot(ctx, ids)
  fn()
  const after = snapshot(ctx, ids)
  const changes: BulkResult['changes'] = []
  for (const [id, b] of before) {
    const a = after.get(id)
    if (!a || b.deleted) continue
    const d = diff(b, a)
    if (!d) continue
    changes.push({ id, payee: b.payee, date: b.date, amountMinor: b.amountMinor, deleted: a.deleted, before: d.before, after: d.after })
  }
  return { updated: changes.length, changes }
}

/**
 * Purges soft-deleted transactions older than `days` (called by the nightly job). Not the rows
 * kept only for their bank ids (bank_id_only): those stay as long as their account does. A record
 * another ledger holds that still names one of them as its transfer's other side is let go first
 * (endLinksAcross, with `across`): deleting a side ends its link, so this finds none. A refund or
 * payback link stays with a deleted record, so the ones with records other ledgers hold are let go
 * here, before the rows go (releaseLinksAcross).
 */
export function purgeDeleted(ctx: AppContext, days = 30, across?: Across) {
  const cutoff = new Date(ctx.now().getTime() - days * 86_400_000).toISOString()
  ctx.q.transaction(() => {
    endLinksAcross(ctx, across, 'was deleted', ctx.q.column<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND deleted_at IS NOT NULL AND deleted_at < ? AND bank_id_only = 0', cutoff))
    releaseLinksAcross(ctx, across, 'was deleted', ctx.q.column<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND deleted_at IS NOT NULL AND deleted_at < ? AND bank_id_only = 0', cutoff))
    releaseLinks(ctx, 'deleted_at IS NOT NULL AND deleted_at < ? AND bank_id_only = 0', cutoff)
    ctx.q.run('DELETE FROM transactions WHERE ledger_id = @ledger AND deleted_at IS NOT NULL AND deleted_at < ? AND bank_id_only = 0', cutoff)
  })
}
