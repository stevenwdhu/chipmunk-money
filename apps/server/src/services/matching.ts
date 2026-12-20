import { addDays, daysBetween, payeeSimilarity, type CategorySource } from '@chipmunk/shared'
import { HELD_FOR_REVIEW } from './categorize'
import { noParts } from './category-splits'
import type { AppContext } from './context'
import { releaseTransactionLinks } from './links'
import { settleTransferSide, TRANSFER_SIDE } from './recurring'
import { today } from './settings'

/** How far back a refund looks for the purchase it refunds. */
const REFUND_DAYS = 60
/** Money onto a card from a merchant you bought from in this many days isn't a card payment, refund or not. */
const MERCHANT_DAYS = 365
/** A card payment and the withdrawal that paid it are at most this many days apart. */
const PAYMENT_DAYS = 5
/** Payees this similar (after store numbers and the like are removed) are the same merchant. */
const SAME_MERCHANT = 0.8
/** Accounts a credit card is paid from. */
const PAYS_CARDS = ['chequing', 'savings', 'cash']
/** A partial refund smaller than this is an adjustment, not a refund. */
const MIN_PARTIAL_REFUND = 100

/** Money sent to or from a person (Interac e-Transfer): neither a merchant purchase nor a card payment. */
export const isPersonTransfer = (payee: string) => /e-?transfer|interac|\bemt\b/i.test(payee)
/** Cash back and rewards a card pays out: money onto the card that isn't a payment. */
export const isCardReward = (payee: string) => /cash ?back|reward|redeem|redemption|bonus|points/i.test(payee)

interface Row {
  id: number
  /** The rules may change its category (OPEN), not only pair it. */
  open: number
  accountId: number
  accountType: string
  date: string
  amount: number
  payee: string
  payeeKey: string
  categoryId: number | null
  source: CategorySource | null
  needsReview: number
  /** It has the "looks like a transfer" mark. */
  hint: number
  /** In a transfer category (a legacy row, with no other side). */
  filed: number
  /** You said it isn't a transfer. */
  notTransfer: number
}

export interface MatchResult {
  refunds: number
  /** Transfers bonded: card payments with the withdrawal that paid them, and other transfers with their other side. */
  transfers: number
  /** Card payments without a withdrawal (yet), marked as looking like a transfer. */
  payments: number
  /** Earlier payment calls that no longer hold (cash back, a merchant's credit): uncategorized again. */
  cleared: number[]
}

/**
 * From a bank or a CSV file, not deleted, and not already a transfer, a refund or a payback, nor split
 * into categories. One that names its other account is the transfer rule's (matchTransfers), and one
 * a review rule holds is the person's.
 */
const LINKABLE = `t.deleted_at IS NULL AND t.transfer_pair_id IS NULL AND t.transfer_account_id IS NULL AND t.origin IN ('sync', 'import')
  AND NOT EXISTS (SELECT 1 FROM transaction_links l WHERE l.money_in_id = t.id) AND ${noParts('t')} AND NOT ${HELD_FOR_REVIEW('t')}`
/**
 * Rows the rules may still change: uncategorized, an earlier rule's, or a suggestion still waiting
 * for review. A category you chose or accepted, or that your history is sure of, stays.
 */
const OPEN = `${LINKABLE}
  AND (t.category_source IS NULL OR t.category_source = 'rule' OR (t.category_source IN ('history', 'ai') AND t.needs_review = 1))`
/** You said the row isn't a transfer ("It's not a transfer"): kept as a rejection of the row with itself, so no rule marks it again. */
export const NOT_A_TRANSFER = (t: string) => `EXISTS (SELECT 1 FROM transfer_rejections x WHERE x.in_id = ${t}.id AND x.out_id = ${t}.id)`
/** In a transfer category. That alone doesn't make a row a transfer (its pair or the account it names does): it's what a legacy row or a transfer's side is filed under. */
const MOVES_MONEY = 't.category_id IN (SELECT id FROM ledger_categories WHERE ledger_id = @ledger AND exclude_from_totals = 1)'
/**
 * Money onto a card in a transfer category already (a legacy row): still paired with the
 * withdrawal that paid it, keeping its category.
 */
const PAID = `${LINKABLE} AND a.type = 'credit' AND ${MOVES_MONEY}`

/**
 * Every read of the rules starts here. Split rows (the pieces of a card payment split between the
 * ledgers that share its account) are left out: none is a refund, a payment or a purchase, and what
 * the payment's holder gave would otherwise count as a purchase from a merchant of its own. So are
 * balance adjustments: none is a refund, a payment, a purchase or a withdrawal.
 */
const SELECT = `SELECT t.id, t.account_id AS accountId, a.type AS accountType, t.date, t.amount_minor AS amount,
  t.payee, t.payee_key AS payeeKey, t.category_id AS categoryId, t.category_source AS source, t.needs_review AS needsReview,
  (${OPEN}) AS open, t.transfer_hint AS hint, (${MOVES_MONEY}) AS filed, ${NOT_A_TRANSFER('t')} AS notTransfer
  FROM transactions t JOIN ledger_accounts a ON a.id = t.account_id AND a.ledger_id = t.ledger_id
  WHERE t.ledger_id = @ledger AND t.split_of IS NULL AND t.adjustment = 0`

/**
 * A withdrawal that could have paid a card: not already a transfer or split into categories, not
 * held by a review rule, and categorized by the app (its recurring item's category is the app's
 * too: ITEM_ALLOWS says which items' payments, and not one left by an item that was deleted), or in a transfer category.
 */
const APP_FILED = `(t.category_source IS NULL OR t.category_source IN ('history', 'ai', 'rule') OR (t.category_source = 'recurring' AND t.recurring_item_id IS NOT NULL) OR ${MOVES_MONEY})`
const COULD_PAY = `t.deleted_at IS NULL AND t.transfer_pair_id IS NULL AND ${noParts('t')} AND ${APP_FILED} AND NOT ${HELD_FOR_REVIEW('t')}`

const sameMerchant = (a: string, b: string) => a === b || payeeSimilarity(a, b) >= SAME_MERCHANT

/**
 * Rules for what arrives from a bank or a CSV file, run after each sync and import:
 *
 * 1. **Refund.** Money back on the same account from a merchant you bought from in the last 60 days
 *    is linked to that purchase (a refund link for all of it), so it takes the purchase's category,
 *    and always has it: when the purchase's changes, its refunds' do too (the database's
 *    links_follow_bill trigger). A smaller one counts too (a partial refund, $1 or more). Its category
 *    is the purchase's, so it isn't one to review: the Refund tag shows the link, to undo if it's wrong.
 *    Interac e-Transfers are money to and from people, not purchases, so they're never refunds.
 * 2. **Credit card payment.** Other money onto a credit card (but not cash back or rewards, or
 *    money from a merchant you bought from in the last year, in any ledger for a shared account)
 *    is a payment. It's paired as a transfer with the withdrawal from chequing or savings that paid
 *    it (the same amount, within 5 days), and both take the ledger's "Credit card payment"
 *    category (transferCategoryId). Without one (yet) it has no other side, so it gets no transfer
 *    category: it's marked as looking like a transfer (transfer_hint), with no category, to review,
 *    and doesn't count in totals meanwhile. Money back on a shared account whose purchase another
 *    ledger holds is neither: it stays an uncategorized credit where it is.
 *
 * Only what's uncategorized or still waiting for review changes (see OPEN): never a category you
 * chose or accepted, or one your history is sure of (cash back, say). Money onto a card that's in
 * a transfer category already (a legacy row) is still paired, keeping its category. A payment
 * marked before its withdrawal arrived is paired by a later pass, and one that turns out to be cash
 * back or a merchant's credit loses the mark. A pair you said isn't one never
 * is, and a row you said isn't a transfer is left alone. So is a row a review rule holds.
 *
 * 3. **Transfer.** After those, transfers bond with their other side (matchTransfers): one that
 *    names its other account with the row that arrived there, and two rows from banks or files that
 *    each look like a transfer.
 *
 * It looks at the last 60 days, from `since` on instead when given, and from `earliest` on too: the
 * earliest date of what just arrived, however old (a CSV file of last year, a bank's first sync).
 */
export function matchTransactions(ctx: AppContext, opts: { since?: string; earliest?: string | null } = {}): MatchResult {
  const recent = addDays(today(ctx), -REFUND_DAYS)
  const since = opts.since ?? (opts.earliest && opts.earliest < recent ? opts.earliest : recent)
  const result = matchCards(ctx, since)
  result.transfers += matchTransfers(ctx, since)
  return result
}

/** Rules 1 and 2 of matchTransactions: refunds and credit card payments, from `since` on. */
function matchCards(ctx: AppContext, since: string): MatchResult {
  const result: MatchResult = { refunds: 0, transfers: 0, payments: 0, cleared: [] }
  const credits = ctx.q.all<Row>(`${SELECT} AND (${OPEN} OR ${PAID}) AND t.amount_minor > 0 AND t.date >= ? ORDER BY t.date, t.id`, since)
  if (!credits.length) return result

  const purchases = (accountId: number, from: string, to: string) =>
    ctx.q.all<Row>(
      `${SELECT} AND t.account_id = ? AND t.amount_minor < 0 AND t.deleted_at IS NULL AND t.transfer_pair_id IS NULL
         AND t.date BETWEEN ? AND ?
       ORDER BY t.date DESC, t.id DESC`,
      accountId,
      from,
      to,
    )
  /** What's already been paid back of a purchase: refunds and paybacks, whichever ledger holds the money in (a link's lines are in its bill's ledger). */
  const refunded = (purchaseId: number) =>
    ctx.q.pluck<number>(
      'SELECT coalesce(sum(amount_minor), 0) FROM transaction_lines WHERE ledger_id = @ledger AND owner_id = ? AND link_kind IS NOT NULL AND deleted_at IS NULL',
      purchaseId,
    )!
  const linkRefund = (values: { id: number; purchase: number; amount: number }) =>
    ctx.q.run(`INSERT INTO transaction_links (kind, money_in_id, money_out_id, amount_minor) VALUES ('refund', @id, @purchase, @amount)`, values)
  const markRefund = (values: { id: number; categoryId: number | null }) =>
    ctx.q.run(
      `UPDATE transactions SET category_id = @categoryId, category_source = 'linked', transfer_hint = 0,
         category_confidence = NULL, needs_review = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = @id AND ledger_id = @ledger`,
      values,
    )
  const withdrawals = (...params: unknown[]) =>
    ctx.q.all<Row>(
      `${SELECT} AND ${COULD_PAY} AND ${ITEM_ALLOWS('t')} AND t.transfer_account_id IS NULL AND t.amount_minor = ? AND t.account_id != ? AND a.type IN (${PAYS_CARDS.map(() => '?').join(', ')})
         AND t.date BETWEEN ? AND ? AND NOT EXISTS (SELECT 1 FROM transfer_rejections r WHERE r.in_id = ? AND r.out_id = t.id)`,
      ...params,
    )
  const setPayment = (values: { id: number; pair: number; categoryId: number | null; source: string | null }) =>
    ctx.q.run(
      `UPDATE transactions SET transfer_pair_id = @pair, category_id = @categoryId, category_source = @source,
         category_confidence = NULL, needs_review = 0, not_counted = 0, included = 0, transfer_hint = 0, transfer_linked = 1,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = @id AND ledger_id = @ledger`,
      values,
    )
  // No other side yet, so no transfer category: it looks like a transfer, to review.
  const mark = (id: number) =>
    ctx.q.run(
      `UPDATE transactions SET transfer_hint = 1, category_id = NULL, category_source = NULL, category_confidence = NULL, needs_review = 1,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND ledger_id = @ledger`,
      id,
    )
  const clear = (id: number) =>
    ctx.q.run(
      `UPDATE transactions SET category_id = NULL, category_source = NULL, category_confidence = NULL, needs_review = 0, transfer_hint = 0,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND ledger_id = @ledger`,
      id,
    )
  // The money in side too: an ordinary item's payment is never paired by the app.
  const itemAllows = (id: number) => !!ctx.q.pluck(`SELECT 1 FROM transactions t WHERE t.ledger_id = @ledger AND t.id = ? AND ${ITEM_ALLOWS('t')}`, id)
  const paymentCategory = transferCategoryId(ctx, 'credit')
  const shared = new Map<number, boolean>()
  /**
   * A shared account's purchases from this merchant that other ledgers hold (one moved there), or
   * that a ledger kept on an account of its own when it stopped sharing it: money back from it is
   * still no card payment, though it can't be linked to them across ledgers.
   */
  const boughtElsewhere = (c: Row) => {
    if (!shared.has(c.accountId)) shared.set(c.accountId, ctx.accountWide.isShared(c.accountId) || ctx.accountWide.splitOffs(c.accountId).length > 0)
    if (!shared.get(c.accountId)) return false
    return ctx.accountWide
      .purchasePayees(c.accountId, addDays(c.date, -MERCHANT_DAYS), c.date)
      .some((p) => !isPersonTransfer(p.payee) && sameMerchant(p.payeeKey, c.payeeKey))
  }

  ctx.q.transaction(() => {
    const paired = new Set<number>()
    for (const c of credits) {
      if (paired.has(c.id)) continue
      // 1. A refund of a recent purchase from the same merchant, on the same account. (Money to and from
      // people isn't: their names would match any e-Transfer.)
      const fromMerchant = !c.open || isPersonTransfer(c.payee)
        ? []
        : purchases(c.accountId, addDays(c.date, -MERCHANT_DAYS), c.date).filter(
            (p) => !isPersonTransfer(p.payee) && sameMerchant(p.payeeKey, c.payeeKey),
          )
      const refundFrom = addDays(c.date, -REFUND_DAYS)
      const purchase = fromMerchant
        .filter((p) => p.date >= refundFrom && -p.amount - refunded(p.id) >= c.amount && (-p.amount === c.amount || c.amount >= MIN_PARTIAL_REFUND))
        // The exact amount first, then the most recent.
        .sort((a, b) => Number(-b.amount === c.amount) - Number(-a.amount === c.amount))[0]
      if (purchase) {
        linkRefund({ id: c.id, purchase: purchase.id, amount: c.amount })
        markRefund({ id: c.id, categoryId: purchase.categoryId })
        result.refunds++
        continue
      }

      // 2. Money onto a credit card: a payment. Cash back, rewards and other credits from a merchant
      // you buy from (on a shared account, in any ledger) aren't; an earlier pass that called them
      // payments is undone. One whose purchase another ledger holds stays an ordinary credit here.
      if (c.accountType !== 'credit' || c.notTransfer) continue
      if (isCardReward(c.payee) || fromMerchant.length || (c.open && !isPersonTransfer(c.payee) && boughtElsewhere(c))) {
        // Marked by an earlier pass too: the mark goes, and it's an ordinary credit for AI to look at.
        if ((c.source === 'rule' || c.hint) && !paired.has(c.id)) {
          clear(c.id)
          result.cleared.push(c.id)
        }
        continue
      }
      if (!itemAllows(c.id)) continue
      const withdrawal = withdrawals(-c.amount, c.accountId, ...PAYS_CARDS, addDays(c.date, -PAYMENT_DAYS), addDays(c.date, PAYMENT_DAYS), c.id)
        .filter((w) => !paired.has(w.id) && !isPersonTransfer(w.payee))
        .sort((a, b) => Math.abs(daysBetween(a.date, c.date)) - Math.abs(daysBetween(b.date, c.date)) || a.id - b.id)[0]
      if (withdrawal) {
        // Both sides in one transfer category: the one the credit is in already (a legacy row), else the ledger's.
        const categoryId = c.filed ? c.categoryId : paymentCategory
        const category = { categoryId, source: categoryId ? 'rule' : null }
        setPayment({ id: c.id, pair: withdrawal.id, ...(c.open ? category : { categoryId, source: c.source }) })
        setPayment({ id: withdrawal.id, pair: c.id, ...category })
        settleTransferSide(ctx, c.id)
        paired.add(withdrawal.id)
        result.transfers++
      } else if (c.open && !c.hint && !c.filed) {
        // Not paired yet: a later pass pairs it once the withdrawal arrives.
        mark(c.id)
        result.payments++
      }
    }
  })
  return result
}

/** A side's transfer amount, worked out from its total (amount_minor) and its own fee and discount. */
const TRANSFER_AMOUNT = (t: string) =>
  `(CASE WHEN ${t}.amount_minor < 0 THEN -${t}.amount_minor - ${t}.transfer_fee_minor + ${t}.transfer_discount_minor
     ELSE ${t}.amount_minor + ${t}.transfer_fee_minor - ${t}.transfer_discount_minor END)`
/** Not a refund or payback, nor paid back by one, not part of a payment split between ledgers, and no balance adjustment. A recurring item's payment is free to be chosen by hand (ITEM_ALLOWS for the app). */
const FREE = (t: string) =>
  `NOT EXISTS (SELECT 1 FROM transaction_links l WHERE l.money_in_id = ${t}.id) AND NOT EXISTS (SELECT 1 FROM transaction_links l WHERE l.money_out_id = ${t}.id)
   AND ${t}.split_of IS NULL AND NOT EXISTS (SELECT 1 FROM transactions g WHERE g.ledger_id = ${t}.ledger_id AND g.split_of = ${t}.id) AND ${t}.adjustment = 0`
/**
 * What the app pairs by itself: no recurring item's payment, but one of an item that has a transfer
 * among its other payments. Not only its newest: several may wait for their other sides at once.
 * A Netflix payment is never paired by itself.
 */
const ITEM_ALLOWS = (t: string) =>
  `(${t}.recurring_item_id IS NULL OR EXISTS (SELECT 1 FROM transactions p
     WHERE p.ledger_id = @ledger AND p.recurring_item_id = ${t}.recurring_item_id AND p.deleted_at IS NULL AND p.id <> ${t}.id AND ${TRANSFER_SIDE('p')}))`
/** `t` and `o` are within 5 days of each other, and you never said the two aren't a transfer. */
const NEAR = (t: string, o: string) =>
  `${t}.date BETWEEN date(${o}.date, '-${PAYMENT_DAYS} days') AND date(${o}.date, '+${PAYMENT_DAYS} days')
   AND NOT EXISTS (SELECT 1 FROM transfer_rejections x WHERE x.in_id = ${t}.id AND x.out_id = ${o}.id)
   AND NOT EXISTS (SELECT 1 FROM transfer_rejections x WHERE x.in_id = ${o}.id AND x.out_id = ${t}.id)`
/** Neither names another account than the other's. */
const NAMED_FOR = (t: string, o: string) => `(${t}.transfer_account_id IS NULL OR ${t}.transfer_account_id = ${o}.account_id)`
const NEAREST = (t: string, o: string) => `abs(julianday(${t}.date) - julianday(${o}.date)), ${t}.id`

/**
 * The ledger's transfer category for a transfer: "Credit card payment" for a payment onto a credit
 * card (`targetType` credit), else "Transfer", else its first transfer category.
 */
export function transferCategoryId(ctx: AppContext, targetType?: string): number | null {
  const name = targetType === 'credit' ? 'Credit card payment' : 'Transfer'
  return (
    ctx.q.pluck<number>('SELECT id FROM ledger_categories WHERE ledger_id = @ledger AND exclude_from_totals = 1 AND archived_at IS NULL AND name = ?', name) ??
    ctx.q.pluck<number>('SELECT id FROM ledger_categories WHERE ledger_id = @ledger AND exclude_from_totals = 1 AND archived_at IS NULL ORDER BY id LIMIT 1') ??
    null
  )
}

/**
 * A transfer that names its other account (transfer_account_id) and has no other side yet looks
 * for it there, and bonds with it. The row that fits: not deleted, not a transfer's side already,
 * the other direction, the same transfer amount (its own fee and discount counted, or
 * `pair`'s when given, which it then takes), within 5 days, not split or linked, no recurring
 * item's payment but a transfer item's (ITEM_ALLOWS), not named for another account, never said not to be this one's other side, not
 * held by a review rule, and not in a spending or income category you chose (COULD_PAY). The nearest date first, then the
 * lowest id. Both sides name each other's account, and take the ledger's transfer category as
 * yours ("Credit card payment" when a credit card receives) unless one is in a transfer category
 * already. Returns the other side's id, or null when nothing fits (or it isn't such a transfer).
 */
export function bondNamed(ctx: AppContext, id: number, pair: { feeMinor?: number; discountMinor?: number } = {}): number | null {
  const fee = pair.feeMinor ?? null
  const discount = pair.discountMinor ?? null
  const pairId = ctx.q.pluck<number>(
    `SELECT t.id FROM transactions t JOIN transactions r ON r.id = @id AND r.ledger_id = t.ledger_id
     WHERE t.ledger_id = @ledger AND r.deleted_at IS NULL AND r.transfer_pair_id IS NULL AND t.account_id = r.transfer_account_id
       AND ${COULD_PAY} AND ${FREE('t')} AND ${ITEM_ALLOWS('t')} AND ${NAMED_FOR('t', 'r')} AND ${NEAR('t', 'r')}
       AND ((t.amount_minor > 0 AND r.amount_minor < 0) OR (t.amount_minor < 0 AND r.amount_minor > 0))
       AND ${TRANSFER_AMOUNT('r')} = CASE WHEN t.amount_minor < 0 THEN -t.amount_minor - coalesce(@fee, t.transfer_fee_minor) + coalesce(@discount, t.transfer_discount_minor)
         ELSE t.amount_minor + coalesce(@fee, t.transfer_fee_minor) - coalesce(@discount, t.transfer_discount_minor) END
     ORDER BY ${NEAREST('t', 'r')} LIMIT 1`,
    { id, fee, discount },
  )
  if (pairId === undefined) return null
  ctx.q.transaction(() => {
    ctx.q.run(
      'UPDATE transactions SET transfer_fee_minor = coalesce(@fee, transfer_fee_minor), transfer_discount_minor = coalesce(@discount, transfer_discount_minor) WHERE id = @pairId AND ledger_id = @ledger',
      { pairId, fee, discount },
    )
    bond(ctx, id, pairId, { named: true })
  })
  return pairId
}

/** How far from the transfer's date a person may choose its other side. */
const CHOICE_DAYS = 31

export interface TransferCandidateQuery {
  /** The other account. */
  accountId: number
  /** The transaction's own account, when known: none of its rows fit, nor rows waiting for a different account. */
  ownAccountId?: number
  /** The transfer's amount, more than zero. */
  amountMinor: number
  /** The side looked for. */
  side: 'in' | 'out'
  date: string
  /** Typed for the other side: left out, each row's own counts. */
  feeMinor?: number
  discountMinor?: number
  /** The transaction itself: never a candidate, and its present other side is one. */
  exceptId?: number
  /** Also the rows that fit in all but the amount. */
  near?: boolean
}

/**
 * The rows a person may choose as a transfer's other side, in the other account: what bondNamed
 * picks from, but within 31 days, in any category, any recurring item's payment too, and whatever was said before of the pair.
 * `auto` is the one the app would pick by itself, `current` the present other side: always one of
 * them, whatever is typed, as it follows or keeps the bank's total. What was said before of a pair
 * counts for `auto` only while the transaction names that account (makeTransfer forgets it when
 * the account is named anew). The nearest date first, then the lowest id. With `near`, the rows
 * with another amount come after those (`exact` false, never `auto`): the closest amount first.
 * With `only`, that row alone (none when it doesn't fit).
 */
export function transferCandidates(ctx: AppContext, q: TransferCandidateQuery, only?: number): Array<{ id: number; auto: boolean; current: boolean; exact: boolean }> {
  // A row's transfer amount, with the fee and discount typed for it or its own.
  const amount = `CASE WHEN t.amount_minor < 0 THEN -t.amount_minor - coalesce(@fee, t.transfer_fee_minor) + coalesce(@discount, t.transfer_discount_minor)
           ELSE t.amount_minor + coalesce(@fee, t.transfer_fee_minor) - coalesce(@discount, t.transfer_discount_minor) END`
  const rows = ctx.q.all<{ id: number; fits: number; current: number; exact: number }>(
    `SELECT t.id, t.transfer_pair_id IS NOT NULL AS current, (t.transfer_pair_id IS NOT NULL OR @amount = ${amount}) AS exact,
       (${APP_FILED} AND ${ITEM_ALLOWS('t')} AND NOT ${HELD_FOR_REVIEW('t')} AND julianday(t.date) BETWEEN julianday(@date) - ${PAYMENT_DAYS} AND julianday(@date) + ${PAYMENT_DAYS}
         AND ((SELECT r.transfer_account_id FROM transactions r WHERE r.ledger_id = @ledger AND r.id = @exceptId) IS NOT @accountId
           OR (NOT EXISTS (SELECT 1 FROM transfer_rejections x WHERE x.in_id = t.id AND x.out_id = @exceptId)
             AND NOT EXISTS (SELECT 1 FROM transfer_rejections x WHERE x.out_id = t.id AND x.in_id = @exceptId)))) AS fits
     FROM transactions t JOIN ledger_accounts a ON a.id = t.account_id AND a.ledger_id = t.ledger_id
     WHERE t.ledger_id = @ledger AND t.account_id = @accountId AND t.account_id IS NOT @own AND t.id IS NOT @exceptId AND t.id = coalesce(@only, t.id)
       AND t.deleted_at IS NULL AND t.bank_id_only = 0 AND (t.transfer_pair_id IS NULL OR t.transfer_pair_id = @exceptId) AND ${noParts('t')} AND ${FREE('t')}
       AND (t.transfer_account_id IS NULL OR t.transfer_account_id IS @own OR t.transfer_pair_id IS NOT NULL)
       AND (t.transfer_pair_id IS NOT NULL OR (CASE WHEN @side = 'in' THEN t.amount_minor > 0 ELSE t.amount_minor < 0 END
         AND (@near = 1 OR @amount = ${amount})
         AND julianday(t.date) BETWEEN julianday(@date) - ${CHOICE_DAYS} AND julianday(@date) + ${CHOICE_DAYS}))
     ORDER BY exact DESC, CASE WHEN exact THEN 0 ELSE abs(@amount - ${amount}) END, abs(julianday(t.date) - julianday(@date)), t.id`,
    {
      accountId: q.accountId,
      own: q.ownAccountId ?? null,
      amount: q.amountMinor,
      side: q.side,
      date: q.date,
      fee: q.feeMinor ?? null,
      discount: q.discountMinor ?? null,
      exceptId: q.exceptId ?? null,
      only: only ?? null,
      near: q.near ? 1 : 0,
    },
  )
  const auto = rows.find((r) => r.fits && r.exact)?.id
  return rows.map((r) => ({ id: r.id, auto: r.id === auto, current: !!r.current, exact: !!r.exact }))
}

/**
 * Bonds two rows of the ledger as a transfer's two sides. Both take one transfer category: the one
 * `id` is in, else the one `pairId` is in, else the ledger's (transferCategoryId). `named`: you
 * named the other account, so each side names the other's, and the category is yours (else the
 * rule's). Neither looks like a transfer any more: it is one (transfer_hint). `added`: the app made
 * `pairId` for this transfer just now. Otherwise both rows were there already, and the pair is
 * marked as linked (transfer_linked), which is what makes it a matched transfer and not an entered one.
 * A recurring item one side is a payment of keeps it, and with none an item that fits takes one side (settleTransferSide).
 */
export function bond(ctx: AppContext, id: number, pairId: number, opts: { named: boolean; added?: boolean }) {
  const receives = ctx.q.pluck<string>(
    `SELECT a.type FROM transactions t JOIN ledger_accounts a ON a.id = t.account_id AND a.ledger_id = t.ledger_id
     WHERE t.ledger_id = @ledger AND t.id IN (?, ?) ORDER BY t.amount_minor DESC LIMIT 1`,
    id,
    pairId,
  )
  const own = (rowId: number) => ctx.q.pluck<number>(`SELECT t.category_id FROM transactions t WHERE t.ledger_id = @ledger AND t.id = ? AND ${MOVES_MONEY}`, rowId)
  const categoryId = own(id) ?? own(pairId) ?? transferCategoryId(ctx, receives)
  for (const [a, b] of [
    [id, pairId],
    [pairId, id],
  ]) {
    ctx.q.run(
      `UPDATE transactions SET transfer_pair_id = @b, transfer_linked = @linked, needs_review = 0, not_counted = 0, included = 0, transfer_hint = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         ${opts.named ? ', transfer_account_id = (SELECT p.account_id FROM transactions p WHERE p.id = @b AND p.ledger_id = @ledger)' : ''}
       WHERE id = @a AND ledger_id = @ledger`,
      { a, b, linked: opts.added ? 0 : 1 },
    )
    if (categoryId !== null) {
      ctx.q.run(
        `UPDATE transactions SET category_id = @categoryId, category_source = @source, category_confidence = NULL WHERE id = @a AND ledger_id = @ledger AND category_id IS NOT @categoryId`,
        { a, categoryId, source: opts.named ? 'user' : 'rule' },
      )
    }
  }
  settleTransferSide(ctx, id)
}

/** Puts a transfer in `categoryId` as yours, unless it's already in a transfer category. */
export function setTransferCategory(ctx: AppContext, id: number, categoryId: number) {
  ctx.q.run(
    `UPDATE transactions SET category_id = @categoryId, category_source = 'user', category_confidence = NULL, needs_review = 0
     WHERE id = @id AND ledger_id = @ledger AND (category_id IS NULL OR category_id NOT IN (SELECT id FROM ledger_categories WHERE ledger_id = @ledger AND exclude_from_totals = 1))`,
    { id, categoryId },
  )
}

/**
 * A side entered here follows its other side `id` after a sync changed that one: its date, status
 * and the transfer's amount, keeping its own fee, discount and time of day. Not a side the bank
 * knows (a bank id), a split payment, a side in another currency (it may hold the amount as it was
 * converted, which a sync must not write over), or when its fee and discount would leave nothing to transfer.
 */
export function followBankSide(ctx: AppContext, id: number) {
  const total = `(CASE WHEN b.amount_minor > 0 THEN -(b.amount + transactions.transfer_fee_minor - transactions.transfer_discount_minor)
    ELSE b.amount - transactions.transfer_fee_minor + transactions.transfer_discount_minor END)`
  ctx.q.run(
    `UPDATE transactions SET date = b.date, datetime = CASE WHEN transactions.datetime IS NOT NULL THEN b.date || substr(transactions.datetime, 11) END,
       status = b.status, amount_minor = ${total}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     FROM (SELECT t.id, t.date, t.status, t.amount_minor, t.currency, ${TRANSFER_AMOUNT('t')} AS amount FROM transactions t WHERE t.id = @id AND t.ledger_id = @ledger) b
     WHERE transactions.ledger_id = @ledger AND transactions.transfer_pair_id = b.id AND transactions.origin = 'manual' AND transactions.external_id IS NULL
       AND transactions.currency = b.currency
       AND transactions.deleted_at IS NULL AND b.amount > 0 AND ${total} <> 0 AND (${total} > 0) = (b.amount_minor < 0)
       AND transactions.split_of IS NULL AND NOT EXISTS (SELECT 1 FROM transactions g WHERE g.ledger_id = transactions.ledger_id AND g.split_of = transactions.id)`,
    { id },
  )
}

/**
 * From a bank or a file, looking like a transfer (the mark, or a legacy row in a transfer
 * category), free to be a transfer's side, and not held by a review rule.
 */
const CALLED_TRANSFER = (t: string) =>
  `${t}.deleted_at IS NULL AND ${t}.transfer_pair_id IS NULL AND ${t}.origin IN ('sync', 'import') AND ${FREE(t)} AND ${ITEM_ALLOWS(t)} AND ${noParts(t)} AND NOT ${HELD_FOR_REVIEW(t)}
   AND (${t}.transfer_hint = 1 OR ${t}.category_id IN (SELECT id FROM ledger_categories WHERE ledger_id = @ledger AND exclude_from_totals = 1))`

/**
 * Bonds transfers with their other side, after the card payment rule:
 * - **Named.** A transfer that names its other account and is still waiting bonds with the row
 *   that fits there (bondNamed).
 * - **Both look like transfers.** Two rows from a bank or a file that each look like a transfer
 *   (the "looks like a transfer" mark, or a legacy row in a transfer category), in two accounts of
 *   the ledger: one money in and one money out, the same transfer amount, within 5
 *   days, never said not to be a transfer, and neither named for another account or held by a
 *   review rule. The nearest date first, then the lowest id, and each row bonds once. They lose
 *   the mark and take one transfer category (bond). Money in dated from 5 days before `since` on
 *   is looked at.
 * Returns how many transfers it bonded.
 */
export function matchTransfers(ctx: AppContext, since: string): number {
  let bonded = 0
  ctx.q.transaction(() => {
    const waiting = ctx.q.column<number>(
      'SELECT id FROM transactions WHERE ledger_id = @ledger AND transfer_account_id IS NOT NULL AND transfer_pair_id IS NULL AND deleted_at IS NULL ORDER BY date, id',
    )
    for (const id of waiting) if (bondNamed(ctx, id) !== null) bonded++
    const credits = ctx.q.column<number>(
      `SELECT t.id FROM transactions t WHERE t.ledger_id = @ledger AND ${CALLED_TRANSFER('t')} AND t.amount_minor > 0 AND t.date >= ? ORDER BY t.date, t.id`,
      addDays(since, -PAYMENT_DAYS),
    )
    for (const id of credits) {
      // Read as it is now: an earlier turn may have bonded it.
      const out = ctx.q.pluck<number>(
        `SELECT o.id FROM transactions o JOIN transactions t ON t.id = ? AND t.ledger_id = o.ledger_id AND ${CALLED_TRANSFER('t')}
         WHERE o.ledger_id = @ledger AND ${CALLED_TRANSFER('o')} AND o.amount_minor < 0 AND o.account_id <> t.account_id
           AND ${TRANSFER_AMOUNT('o')} = ${TRANSFER_AMOUNT('t')} AND ${NEAR('o', 't')} AND ${NAMED_FOR('o', 't')} AND ${NAMED_FOR('t', 'o')}
         ORDER BY ${NEAREST('o', 't')} LIMIT 1`,
        id,
      )
      if (out === undefined) continue
      bond(ctx, id, out, { named: false })
      bonded++
    }
  })
  return bonded
}

/**
 * Before transactions are deleted for good (`doomed` picks them, a condition on the ledger's
 * transactions with positional parameters), what points at them lets go: a transfer's other side
 * stops being a transfer (so it has no fee or discount, and keeps its category), and refunds and paybacks stop following them.
 */
export function releaseLinks(ctx: AppContext, doomed: string, ...params: unknown[]) {
  const ids = `SELECT id FROM transactions WHERE ledger_id = @ledger AND (${doomed})`
  ctx.q.run(
    `UPDATE transactions SET transfer_pair_id = NULL, transfer_account_id = NULL, transfer_linked = 0, transfer_fee_minor = 0, transfer_discount_minor = 0
     WHERE ledger_id = @ledger AND transfer_pair_id IN (${ids})`,
    ...params,
  )
  releaseTransactionLinks(ctx, doomed, ...params)
}
