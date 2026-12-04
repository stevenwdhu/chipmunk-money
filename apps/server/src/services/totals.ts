import type { ISODate } from '@chipmunk/shared'
import type { AppContext } from './context'

/**
 * What counts toward totals, of `transactions t` or `transaction_lines t` with its category `c`
 * (read from ledger_categories, whose `off_totals` is the Exclude from totals switch as it applies,
 * and whose `exclude_from_totals` says it is a transfer category). A record counts when it is not
 * deleted, does not look like a transfer, is not set to Exclude, is not a share of a split payment,
 * is not a transfer inside this ledger, and either is set to Include or its category is not excluded.
 * - A side of a transfer with another ledger's record counts when it is set to Include or is in a
 *   transfer category (with the switch off, by the line above). In no transfer category it takes
 *   the transfer default: left out.
 * - One that names its other account and waits for its other side never counts in a transfer category.
 */
export const countable = (t = 't', c = 'c') =>
  `${t}.deleted_at IS NULL AND ${t}.transfer_hint = 0 AND ${t}.not_counted = 0 AND ${t}.split_of IS NULL
  AND (${t}.included = 1 OR COALESCE(${c}.off_totals, 0) = 0)
  AND (${t}.transfer_pair_id IS NULL
    OR ((${t}.included = 1 OR COALESCE(${c}.exclude_from_totals, 0) = 1)
      AND NOT EXISTS (SELECT 1 FROM transactions ph WHERE ph.ledger_id = ${t}.ledger_id AND ph.id = ${t}.transfer_pair_id)))
  AND (${t}.transfer_account_id IS NULL OR ${t}.transfer_pair_id IS NOT NULL OR COALESCE(${c}.exclude_from_totals, 0) = 0)`
export const COUNTABLE = countable()

/**
 * Excluded from totals by hand, or by an expense or income category whose switch is on, which the
 * record (`t`, a row or a part of one with its category `c`) follows: what the Excluded tag, the
 * list's filter and the CSV's `notCounted` column say.
 */
export const EXCLUDED = '(t.not_counted = 1 OR (t.included = 0 AND c.off_totals = 1 AND c.exclude_from_totals = 0))'

/**
 * A `transaction_lines` line (t, with its category c) that's spending, or income (see reports.ts).
 * A transfer's side that counts, and anything in a transfer category, goes by its sign: money out
 * is spending and money in is income. A refund's or payback's line follows its bill: less spending.
 */
const BY_SIGN = '(c.exclude_from_totals = 1 OR t.transfer_pair_id IS NOT NULL) AND t.link_kind IS NULL'
export const IS_SPENDING = `(CASE WHEN ${BY_SIGN} THEN t.amount_minor < 0 ELSE (c.is_income = 0 OR (c.id IS NULL AND (t.amount_minor < 0 OR t.link_kind IS NOT NULL))) END)`
export const IS_INCOME = `(CASE WHEN ${BY_SIGN} THEN t.amount_minor > 0 ELSE (c.is_income = 1 OR (c.id IS NULL AND t.amount_minor > 0 AND t.link_kind IS NULL)) END)`

/**
 * Each account's countable transactions from the 1st of the month up to each date (dates ascending).
 * For a credit card that's the month's spending, less refunds: payments are transfers inside the ledger, so they're left out.
 * One split into categories counts by its parts, each by its own category.
 */
export function monthToDate(ctx: AppContext, dates: ISODate[], accountId?: number): Map<number, number[]> {
  const out = new Map<number, number[]>()
  if (!dates.length) return out
  const monthStart = (d: ISODate) => `${d.slice(0, 7)}-01`
  const rows = ctx.q.all<{ accountId: number; date: string; total: number }>(
    `SELECT t.account_id AS accountId, t.date, sum(coalesce(p.amount_minor, t.amount_minor)) AS total
     FROM transactions t LEFT JOIN transaction_parts p ON p.transaction_id = t.id
       LEFT JOIN ledger_categories c ON c.id = CASE WHEN p.transaction_id IS NULL THEN t.category_id ELSE p.category_id END AND c.ledger_id = t.ledger_id
     WHERE t.ledger_id = @ledger AND ${COUNTABLE} AND t.date BETWEEN ? AND ?${accountId === undefined ? '' : ' AND t.account_id = ?'}
     GROUP BY t.account_id, t.date`,
    monthStart(dates[0]!),
    dates[dates.length - 1]!,
    ...(accountId === undefined ? [] : [accountId]),
  )
  for (const r of rows) {
    const sums = out.get(r.accountId) ?? dates.map(() => 0)
    dates.forEach((d, i) => {
      if (r.date >= monthStart(d) && r.date <= d) sums[i]! += r.total
    })
    out.set(r.accountId, sums)
  }
  return out
}
