import { formatMoney, type LinkKind, type TransactionLink, type TransactionLinksSet } from '@chipmunk/shared'
import { HTTPException } from 'hono/http-exception'
import { badRequest } from '../lib/http'
import type { LinkHeld } from './account-rows'
import { recordActivity } from './activity'
import { ADJUSTMENT_ONLY, saveParts } from './category-splits'
import type { AppContext } from './context'
import { refuseSplitLink } from './splits'
import type { Across } from './transactions'

/**
 * Links between money in and the money out it pays back (`transaction_links`): a refund from the
 * merchant, or a payback (a friend's share of a bill you paid). One payback can cover several bills,
 * and a bill can be paid back by several, each link with how much of the money in it takes. Reports
 * count each link in its bill's category (the transaction_lines view).
 *
 * Money in linked in full to one bill takes its category and follows it (category source `linked`,
 * kept so by the links_follow_bill trigger). Linked in full to several, it has none of its own. Partly
 * linked, the rest is in its own category.
 *
 * A link belongs to its two records, and two ledgers hold them once one of the two has moved to
 * another ledger (moves.ts), or once one is linked by hand to a record another ledger holds (setLinks),
 * by a caller who may use that ledger. Nothing links across ledgers by itself. It then counts in the
 * bill's ledger (the view's line carries it), and the linked part of the money in is no income in
 * its own. Such a link is read with every ledger in scope (ctx.accountWide.links) and written in
 * the scope of the ledgers that hold its records (ctx.accountWide.writeLinks), since it is a child
 * of both. Its money in's category settles through the money in's own ledger's context and is never
 * a category of the bill's ledger: linked in full to one bill another ledger holds, it keeps its
 * own. A caller limited to some ledgers must be allowed in both to change or remove one (403), and
 * is told of a record in a ledger it can't use only that the link is there, and its amount.
 */

const NEEDS_BOTH =
  'This record is linked as a refund or payback with a record in another ledger. Changing, unlinking or deleting it needs a key that can use both ledgers, or do it in the app.'
const forbidden = (message: string): never => {
  throw new HTTPException(403, { message })
}
/** The caller may use that ledger (ctx.usable: a key limited to some ledgers). */
const mayUse = (ctx: AppContext, ledgerId: string) => !ctx.usable || ctx.usable.includes(ledgerId)

type Held = LinkHeld['in']

/** This ledger's links with records other ledgers hold, of these records or of all it holds: each with its record here and the one there. */
function linksElsewhere(ctx: AppContext, ids?: readonly number[]): Array<LinkHeld & { mine: Held; theirs: Held }> {
  if (ids && !ids.length) return []
  const wanted = ids && new Set(ids)
  return ctx.accountWide.links(ids ? { ids } : { ledgerId: ctx.ledger.id }).flatMap((l) => {
    if (l.in.ledgerId === l.out.ledgerId) return []
    const [mine, theirs] = l.in.ledgerId === ctx.ledger.id ? [l.in, l.out] : [l.out, l.in]
    return mine.ledgerId === ctx.ledger.id && (!wanted || wanted.has(mine.id)) ? [{ ...l, mine, theirs }] : []
  })
}

/** Another ledger's activity says what became of its record's link, the record named as its ledger has it. */
function sayThere(there: AppContext, across: Across, id: number, what: string) {
  const t = there.q.get<{ payee: string; amountMinor: number; currency: string; date: string }>(
    'SELECT payee, amount_minor AS amountMinor, currency, date FROM transactions WHERE ledger_id = @ledger AND id = ?',
    id,
  )!
  recordActivity(there, across.actor, { action: 'update', entity: 'transaction', entityId: id, summary: `${t.payee} ${formatMoney(t.amountMinor, t.currency)} on ${t.date} ${what}` })
}

interface Side {
  id: number
  amount_minor: number
  currency: string
  payee: string
  name: string | null
  date: string
  transfer_pair_id: number | null
  recurring_item_id: number | null
  category_id: number | null
  category_source: string | null
  /** Part of a split between ledgers: a split row, or a payment that's split. */
  split: number
  /** A balance adjustment: never linked. */
  adjustment: number
}

const WORD: Record<LinkKind, string> = { refund: 'refund', payback: 'pay back' }

/**
 * Each transaction's links (either side), by transaction, in the order they were made. The other
 * side may be a record another ledger holds: then with that ledger, for a caller who may use it,
 * and else with neither the record nor its ledger.
 */
export function linksFor(ctx: AppContext, ids: number[]): Map<number, TransactionLink[]> {
  const map = new Map<number, TransactionLink[]>()
  const wanted = new Set(ids)
  for (const l of ctx.accountWide.links({ ids })) {
    for (const [mine, theirs] of [[l.in, l.out], [l.out, l.in]] as const) {
      if (mine.ledgerId !== ctx.ledger.id || !wanted.has(mine.id)) continue
      const here = theirs.ledgerId === ctx.ledger.id
      const shown = here || mayUse(ctx, theirs.ledgerId)
      const link = { id: l.id, kind: l.kind, transactionId: shown ? theirs.id : null, amountMinor: l.amountMinor, ledger: here || !shown ? null : { slug: theirs.slug, name: theirs.name } }
      map.set(mine.id, [...(map.get(mine.id) ?? []), link])
    }
  }
  return map
}

function side(ctx: AppContext, id: number): Side {
  return ctx.q.mustGet<Side>(
    `SELECT t.id, t.amount_minor, t.currency, t.payee, t.name, t.date, coalesce(t.transfer_pair_id, t.transfer_account_id) AS transfer_pair_id, t.recurring_item_id, t.category_id, t.category_source, t.adjustment,
       (t.split_of IS NOT NULL OR EXISTS (SELECT 1 FROM transactions g WHERE g.ledger_id = t.ledger_id AND g.split_of = t.id)) AS split
     FROM transactions t WHERE t.id = ? AND t.ledger_id = @ledger AND t.deleted_at IS NULL`,
    'Transaction not found',
    id,
  )
}

/**
 * Money in that can pay something back: not a transfer, nor a recurring item's payment (which has the
 * item's category), nor part of a split between ledgers (409).
 */
function checkMoneyIn(ctx: AppContext, t: Side) {
  if (t.adjustment) badRequest(ADJUSTMENT_ONLY)
  if (t.split) refuseSplitLink(ctx, t.id)
  if (t.amount_minor <= 0) badRequest('Only money in can pay back a purchase or bill.')
  if (t.transfer_pair_id) badRequest('A transfer can’t pay anything back. Say it’s not a transfer first.')
  if (t.recurring_item_id) badRequest('A recurring item’s payment can’t pay anything back. Take it out of the item first.')
}

/** What can be paid back: money out that isn't a transfer, nor part of a split between ledgers (409). */
function checkBill(ctx: AppContext, t: Side) {
  if (t.adjustment) badRequest(ADJUSTMENT_ONLY)
  if (t.split) refuseSplitLink(ctx, t.id)
  if (t.amount_minor >= 0 || t.transfer_pair_id) badRequest('Only a purchase or bill can be paid back: money out that isn’t a transfer.')
}

const describe = (t: Side) => `${t.name ?? t.payee} (${formatMoney(t.amount_minor, t.currency)} on ${t.date})`

/** How much of `t` is linked, leaving out its link with `except`: to records of any ledger, not deleted ones. */
function linkedAmount(ctx: AppContext, t: Side, except: number) {
  return ctx.accountWide.links({ ids: [t.id] }).reduce((sum, l) => {
    const [mine, other] = t.amount_minor > 0 ? [l.in, l.out] : [l.out, l.in]
    return mine.id === t.id && other.id !== except && !other.deleted ? sum + l.amountMinor : sum
  }, 0)
}

/**
 * Sets all of a transaction's links, from either side: money in's purchases or bills, or a bill's
 * money in. Together they can't be more than its amount, nor more than what's left on each other side.
 * Except a refund: all of it refunds its purchase, even more than the purchase has left (a currency's
 * rate moved, say), as long as it has something left.
 */
export function setLinks(ctx: AppContext, id: number, input: TransactionLinksSet['links'], across?: Across) {
  const self = side(ctx, id)
  const isIn = self.amount_minor > 0
  if (isIn) checkMoneyIn(ctx, self)
  else checkBill(ctx, self)
  // Its links with records other ledgers hold: all of its links are set, so the caller must be allowed in each of those.
  const elsewhere = linksElsewhere(ctx, [id])
  if (elsewhere.length && (!across || elsewhere.some((l) => !mayUse(ctx, l.theirs.ledgerId)))) forbidden(NEEDS_BOTH)
  const there = new Map(elsewhere.map((l) => [l.theirs.id, across!.ctxOf(l.theirs.ledgerId)]))
  const seen = new Set<number>()
  const others = input.map((l) => {
    if (seen.has(l.transactionId) || l.transactionId === id) badRequest('Link each transaction once.')
    seen.add(l.transactionId)
    // A record another ledger holds is read and checked through that ledger's context. One in a ledger the caller
    // can't use gets the words of one that doesn't exist (side, in this ledger).
    const far = there.has(l.transactionId) ? undefined : ctx.accountWide.otherSides([l.transactionId])[0]
    const at = there.get(l.transactionId) ?? (across && far && far.ledgerId !== ctx.ledger.id && mayUse(ctx, far.ledgerId) ? across.ctxOf(far.ledgerId) : ctx)
    if (far && at !== ctx && at.ledger.archived) badRequest(`${at.ledger.name} is archived. Restore it to link a record there.`)
    const other = side(at, l.transactionId)
    if (isIn) checkBill(at, other)
    else checkMoneyIn(at, other)
    if (other.currency !== self.currency) badRequest(`${describe(other)} is in another currency.`)
    const left = Math.abs(other.amount_minor) - linkedAmount(ctx, other, id)
    const overRefund = l.kind === 'refund' && isIn && left > 0
    if (l.amountMinor > left && !overRefund) {
      badRequest(left > 0 ? `Only ${formatMoney(left, other.currency)} of ${describe(other)} is left to ${WORD[l.kind]}.` : `Nothing of ${describe(other)} is left to ${WORD[l.kind]}.`)
    }
    return { ...other, at }
  })
  const total = input.reduce((sum, l) => sum + l.amountMinor, 0)
  // A bill's refunds can come to more than it cost: only its paybacks are held to it.
  const billOverRefunded = !isIn && input.every((l) => l.kind === 'refund')
  if (total > Math.abs(self.amount_minor) && !billOverRefunded) {
    badRequest(`That’s ${formatMoney(total, self.currency)}, more than the ${formatMoney(Math.abs(self.amount_minor), self.currency)} ${isIn ? 'that came in' : 'it cost'}.`)
  }

  ctx.q.transaction(() => {
    const before = ctx.accountWide.links({ ids: [id] }).filter((l) => (isIn ? l.in : l.out).id === id)
    ctx.accountWide.writeLinks({
      remove: before.map((l) => l.id),
      add: input.map((l, i) => ({ kind: l.kind, moneyIn: isIn ? id : others[i]!.id, moneyOut: isIn ? others[i]!.id : id, amountMinor: l.amountMinor })),
    })
    // Each money in settles its category in its own ledger.
    const moneyIn = new Map<number, AppContext>(isIn ? [[id, ctx]] : [...before.map((l) => [l.in.id, there.get(l.in.id) ?? ctx] as const), ...others.map((o) => [o.id, o.at] as const)])
    for (const [moneyInId, at] of moneyIn) settleLinkedCategory(at, moneyInId)
    // The other ledger's activity says what became of its record's link.
    for (const l of elsewhere) {
      const now = input.find((n) => n.transactionId === l.theirs.id)
      if (now?.amountMinor === l.amountMinor && now.kind === l.kind) continue
      const what = now
        ? `is linked as a ${now.kind} with a record in ${ctx.ledger.name} for ${formatMoney(now.amountMinor, self.currency)} now`
        : `is no longer linked as a ${l.kind}: its other record in ${ctx.ledger.name} was unlinked`
      sayThere(there.get(l.theirs.id)!, across!, l.theirs.id, what)
    }
    // And of a record of another ledger linked just now.
    others.forEach((o, i) => {
      if (o.at !== ctx && !there.has(o.id)) sayThere(o.at, across!, o.id, `is linked as a ${input[i]!.kind} with a record in ${ctx.ledger.name} for ${formatMoney(input[i]!.amountMinor, self.currency)} now`)
    })
  })
}

/**
 * Sets the links of several money in at once (paybacks from a few people for the same bills, say):
 * all of them or, if one doesn't hold, none. Their links go first, so each is checked against the
 * others' new links, not their old ones.
 */
export function setLinksTogether(ctx: AppContext, sets: Array<{ id: number; links: TransactionLinksSet['links'] }>) {
  if (new Set(sets.map((s) => s.id)).size !== sets.length) badRequest('Set each transaction once.')
  for (const s of sets) checkMoneyIn(ctx, side(ctx, s.id))
  // shortcut: this stays inside one ledger. Money in linked with a bill in another ledger, or to be linked with one, is refused here: its links are set by itself (PUT /transactions/{id}/links). Take them together when someone needs it.
  const far = linksElsewhere(ctx, sets.map((s) => s.id))[0]
  if (far) badRequest(`${describe(side(ctx, far.mine.id))} is linked with a record in another ledger. Set its links by itself, not together with others.`)
  // One in a ledger the caller can't use, or deleted there, gets the words of a record that doesn't exist (setLinks).
  const there = ctx.accountWide.otherSides(sets.flatMap((s) => s.links.map((l) => l.transactionId))).find((o) => o.ledgerId !== ctx.ledger.id && !o.deleted && mayUse(ctx, o.ledgerId))
  if (there) badRequest(`One of these records is in ${there.name}. A record in another ledger is linked from one record at a time, not several together.`)
  ctx.q.transaction(() => {
    for (const s of sets) ctx.q.run('DELETE FROM transaction_links WHERE money_in_id IN (SELECT id FROM transactions WHERE ledger_id = @ledger AND id = ?)', s.id)
    for (const s of sets) setLinks(ctx, s.id, s.links)
  })
}

/**
 * Money in's category after its links change: linked in full to one bill, that bill's (following it);
 * to several, none of its own. Linked in full, a split of it into categories is undone. No longer
 * linked in full: unlinked, it keeps its category as yours; partly linked, the rest is uncategorized,
 * for you (or AI) to say.
 */
export function settleLinkedCategory(ctx: AppContext, moneyInId: number) {
  const t = ctx.q.get<{ amount: number; categoryId: number | null; source: string | null }>(
    'SELECT amount_minor AS amount, category_id AS categoryId, category_source AS source FROM transactions WHERE id = ? AND ledger_id = @ledger',
    moneyInId,
  )
  if (!t) return
  const links = ctx.accountWide.links({ ids: [moneyInId] }).filter((l) => l.in.id === moneyInId)
  // A bill this ledger holds gives its category. One another ledger holds never does.
  const here = ctx.q.all<{ categoryId: number | null }>(
    `SELECT b.category_id AS categoryId FROM transaction_links l JOIN transactions b ON b.id = l.money_out_id
     WHERE b.ledger_id = @ledger AND l.money_in_id = ?`,
    moneyInId,
  )
  const total = links.reduce((sum, l) => sum + l.amountMinor, 0)
  const set = (values: { id: number; categoryId: number | null; source: string | null }) =>
    ctx.q.run(
      `UPDATE transactions SET category_id = @categoryId, category_source = @source, category_confidence = NULL, needs_review = 0, transfer_hint = 0,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = @id AND ledger_id = @ledger`,
      values,
    )
  const own = (categoryId: number | null) => set({ id: moneyInId, categoryId, source: categoryId ? 'user' : null })
  if (links.length && total >= t.amount) {
    // Nothing of it is left for parts to say: a split into categories is undone.
    saveParts(ctx, moneyInId, [])
    if (links.length > 1) set({ id: moneyInId, categoryId: null, source: 'linked' })
    else if (here.length) set({ id: moneyInId, categoryId: here[0]!.categoryId, source: 'linked' })
    // Its one bill is another ledger's: it keeps its own category, as yours, and follows nothing.
    else if (t.source === 'linked') own(t.categoryId)
    // Linked, it's a refund or payback: it no longer looks like a transfer, as `set` says for the others.
    else ctx.q.run('UPDATE transactions SET transfer_hint = 0, needs_review = 0 WHERE id = ? AND ledger_id = @ledger AND transfer_hint = 1', moneyInId)
  } else if (t.source === 'linked') {
    if (links.length) set({ id: moneyInId, categoryId: null, source: null })
    else own(t.categoryId)
  }
}

/**
 * Before transactions are deleted for good (`doomed` picks them, a condition on the ledger's
 * transactions with positional parameters): their links go, and the money in they paid back settles.
 * Their links inside this ledger: the ones with records other ledgers hold go first, with
 * releaseLinksAcross (the write guards refuse this otherwise, and whatever would delete the rows).
 */
export function releaseTransactionLinks(ctx: AppContext, doomed: string, ...params: unknown[]) {
  const ids = `SELECT id FROM transactions WHERE ledger_id = @ledger AND (${doomed})`
  const moneyIn = ctx.q.column<number>(
    `SELECT DISTINCT money_in_id FROM transaction_links WHERE money_out_id IN (${ids}) AND money_in_id NOT IN (${ids})`,
    ...params,
    ...params,
  )
  // Each side on its own: a pin can't be under OR.
  ctx.q.run(`DELETE FROM transaction_links WHERE money_in_id IN (${ids})`, ...params)
  ctx.q.run(`DELETE FROM transaction_links WHERE money_out_id IN (${ids})`, ...params)
  for (const id of moneyIn) settleLinkedCategory(ctx, id)
}

/**
 * Lets go of the links that rows of this ledger (`ids`, or every row of it) have with records other
 * ledgers hold, before those rows are deleted for good: nothing leaves half a link. The money in
 * settles its category in its own ledger, and counts again there when it is the other ledger's.
 * The other ledger's activity says so, with `why` (after "its other record in Personal"). A caller
 * limited to some ledgers must be allowed in each of those ledgers: 403 otherwise, and without
 * `across`. Returns how many were let go.
 */
export function releaseLinksAcross(ctx: AppContext, across: Across | undefined, why: string, ids?: readonly number[]): number {
  const links = linksElsewhere(ctx, ids)
  if (!links.length) return 0
  if (!across || links.some((l) => !mayUse(ctx, l.theirs.ledgerId))) return forbidden(NEEDS_BOTH)
  return ctx.q.transaction(() => {
    ctx.accountWide.writeLinks({ remove: links.map((l) => l.id) })
    for (const l of links) {
      const there = across.ctxOf(l.theirs.ledgerId)
      settleLinkedCategory(l.in === l.mine ? ctx : there, l.in.id)
      sayThere(there, across, l.theirs.id, `is no longer linked as a ${l.kind}: its other record in ${ctx.ledger.name} ${why}`)
    }
    return links.length
  })
}

/**
 * Before these rows of this ledger are deleted or restored, or money in among them is marked Not
 * counted or given another date or amount: a link with a record another ledger holds counts in its
 * bill's ledger by what its money in is, and a deleted bill gives its money in back to the other
 * ledger, so either changes what that ledger counts. A caller limited to some ledgers must be
 * allowed there (403).
 */
export function guardLinksAcross(ctx: AppContext, ids: readonly number[]) {
  if (ctx.usable && linksElsewhere(ctx, ids).some((l) => !mayUse(ctx, l.theirs.ledgerId))) forbidden(NEEDS_BOTH)
}

/**
 * After these rows of this ledger were deleted or restored (deleted_at): the money in other ledgers
 * hold that pays them back is summed again, as the links_sum_bill trigger does inside a ledger (a
 * deleted bill's links don't count, and count again once it's restored). The link stays. A caller
 * limited to some ledgers must be allowed in those ledgers (403), so run it in the transaction
 * that deleted or restored them.
 */
export function sumLinksAcross(ctx: AppContext, ids: readonly number[]) {
  guardLinksAcross(ctx, ids)
  const links = linksElsewhere(ctx, ids).filter((l) => l.out === l.mine)
  if (links.length) ctx.accountWide.writeLinks({ sum: links.map((l) => l.id) })
}
