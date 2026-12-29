import { addDays, daysBetween, payeeSimilarity, type BankPayload, type BankProviderKind, type ISODate } from '@chipmunk/shared'
import { arrivalSuggestion } from '../categorize'
import type { BankRow } from '../account-rows'
import type { AppContext, CtxOf } from '../context'
import type { ActivityActor } from '../activity'
import { sumLinksAcross } from '../links'
import { followBankSide } from '../matching'
import { matchRecurring, paidOff, recalculateRecurring } from '../recurring'
import { isSplitIntoCategories, learnOwn } from '../category-splits'
import { followBankPayee } from '../payee-names'
import { payeeKeyOf } from '../payee-namer'
import { followPayment, splitLedgers, splitPartOf, undoSplit } from '../splits'
import { insertTransaction, NO_TRANSFER_CATEGORY, unpairTransfer } from '../transactions'
import type { RemoteTransaction } from './types'

/** Who the activity log says a sync's changes were made by. */
export const syncActor = (provider: BankProviderKind): ActivityActor => ({
  name: { simplefin: 'SimpleFIN sync', plaid: 'Plaid sync', wealthsimple: 'Wealthsimple sync' }[provider],
  apiKeyId: null,
})

/** What a sync changed, in all or in one ledger that holds the account's rows. */
export interface LedgerChanges {
  added: number
  updated: number
  /** Matched to a transaction you entered or imported, which now carries the bank's id. */
  adopted: number
  /** Pending transactions the bank no longer reports. */
  removed: number
}

export interface ApplyResult extends LedgerChanges {
  /** New transactions, for AI categorization afterwards. All in the home. */
  newIds: number[]
  /** The home's transactions that were pending and no longer are: each may be another ledger's recurring item's, as a new one. */
  posted: number[]
  /**
   * What changed, by the ledger that holds the rows (its id): new ones in the home, and the rest
   * where each row is. Only ledgers where something changed. For each one's activity and matching.
   */
  byLedger: Map<string, LedgerChanges>
  /**
   * Every ledger a row changed in (its id): byLedger's, and those whose split rows followed a payment
   * the bank changed, or went when it removed one. Each settles afterwards.
   */
  ledgers: Set<string>
}

type LocalRow = BankRow

/** How long a pending row the bank removed can still come back as itself, posted. */
const RESTORE_DAYS = 7

/** A pending charge often posts with a different amount (tips, gas holds) and date. */
function couldBePosted(pending: LocalRow, r: RemoteTransaction, key: string) {
  const sameSign = Math.sign(pending.amount) === Math.sign(r.amountMinor)
  const close = Math.abs(r.amountMinor - pending.amount) <= Math.max(500, Math.abs(pending.amount) * 0.25)
  const days = daysBetween(pending.date, r.date)
  return sameSign && close && days >= -1 && days <= 7 && (pending.payeeKey === key || payeeSimilarity(pending.payeeKey, key) >= 0.5)
}

/** The bank's row is one you already have (entered by hand or imported): same amount, close date, similar payee. */
function sameTransaction(local: LocalRow, r: RemoteTransaction, key: string) {
  if (local.amount !== r.amountMinor || Math.abs(daysBetween(local.date, r.date)) > 3) return false
  // A transfer you recorded rarely has the bank's wording ("PAYMENT - THANK YOU"), so the amount and date are enough.
  if (local.transferPairId !== null || local.transferAccountId !== null) return true
  return local.payeeKey === key || payeeSimilarity(local.payeeKey, key) >= 0.5
}

/** A write by id changes that one row: through the wrong ledger's context it would change none, and look done. */
function one(result: { changes: number }, what: string, id: number) {
  if (result.changes !== 1) throw new Error(`Bank sync's ${what} of transaction ${id} changed ${result.changes} rows, not 1`)
}

/**
 * What a sync brought for one account:
 * - SimpleFIN, Wealthsimple: everything the bank reports for [from, to]; a pending one it stopped reporting there is gone.
 *   `pendingFrom` is how far back the fetch went for the account's pending rows (on or before `from`): a charge can stay
 *   pending for longer than the window and then fall off, or post at last with its first date. So those rows are still
 *   checked, and a bank row that old is read only for the pending row it is (the same id, or posted under a new one):
 *   nothing that old is adopted, restored or added.
 * - Plaid: what's new or changed since the last sync, and the ids Plaid says were removed.
 * - A check of the account's pending rows (Plaid): everything the bank lists from `checkFrom` to `to`, read only to
 *   settle the pending rows that can be judged (checkablePending) dated in those days. One the bank lists as posted
 *   (its id, a posted row that names it, or one matched as in 2) is that row, cleared. One it lists as pending stays.
 *   One it doesn't list is removed (5). Nothing else: no row is adopted, restored or added, and no other row changes.
 */
export type ApplyScope =
  | { from: ISODate; to: ISODate; floor: ISODate | null; pendingFrom?: ISODate | null }
  | { removed: Array<{ remoteId: string; raw?: unknown }>; floor: ISODate | null }
  | { checkFrom: ISODate; to: ISODate }

/**
 * The account's pending rows the bank can be asked about (of `rows`, or of all its rows with a bank id), in every
 * ledger that holds them: live, from a sync, and last sent by this service (`ctx` is the account's home, which has its payloads). A row
 * with another service's id, from before the account moved to this one, is never in this service's lists, so that
 * says nothing about it. Neither does it about a row nothing was kept for.
 */
export function checkablePending(ctx: AppContext, accountId: number, provider: BankProviderKind, rows: BankRow[] = ctx.accountWide.bankRows(accountId, '9999-12-31')): BankRow[] {
  const sentBy = (remoteId: string) =>
    ctx.q.pluck<BankProviderKind>(
      `SELECT p.provider FROM ledger_accounts a JOIN bank_payloads p ON p.account_id = a.id
       WHERE a.ledger_id = @ledger AND a.id = @accountId AND p.remote_id = @remoteId
       ORDER BY p.id DESC LIMIT 1`,
      { accountId, remoteId },
    )
  return rows.filter((t) => !t.frozen && !t.deletedAt && !t.bankIdOnly && t.status === 'pending' && t.origin === 'sync' && !!t.externalId && sentBy(t.externalId) === provider)
}

/**
 * Brings one account in line with what the bank reports, run in its home (`ctx`). A shared
 * account's rows are matched in every ledger that holds them (ctx.accountWide.bankRows), and each
 * row is written where it's held, through that ledger's context (`ctxOf`):
 *
 * 1. Known transactions (same externalId) get the bank's date, amount, pending status and payee
 *    (followBankPayee: one you entered keeps yours). Your category, notes and tags stay as you set
 *    them. Ones you deleted stay deleted. One that was pending and no longer is, here or under a new
 *    id (2), is matched to its ledger's recurring items then, as a new one is (`posted`).
 * 2. A transaction that comes back under a new id (posted replacing pending, or an id the provider
 *    re-issued) updates the earlier row, so your edits carry over. Plaid says which pending one a
 *    posted transaction replaces; otherwise it's matched by amount, date and payee.
 * 3. One you entered or imported yourself is adopted (it gets the bank's id) instead of being added twice.
 * 4. Anything else is added, in the home, categorized from its history.
 * 5. Pending transactions the bank no longer reports are deleted (soft, so they can be restored, with
 *    removed_at saying the bank removed them), and so is anything Plaid says was removed.
 *
 * A pending row another ledger holds that the bank removed in the last 7 days, and then sends again
 * (under its id, or posted under a new one), is restored where it is: otherwise the posted one would
 * land in the home, in the wrong ledger. Under a new id it's matched by its payee and amount. However
 * the bank sends it again, one entered by hand for the same charge has its chance first: that one is
 * adopted, and the removed row stays deleted, or one charge would be two rows. One a person deleted
 * is never restored. A pending row of the home's that the bank removed is restored only when a posted
 * transaction names it (Plaid), whenever that is: unnamed, the posted one is added as new.
 *
 * A row kept only for its bank id (bank_id_only: a ledger that left the account had it, and a sync
 * must not add it again) stays deleted whatever the bank sends. A pending one the bank stops
 * reporting can still post under a new id: the posted one is matched to it by its payee and amount
 * when nothing live is the bank's row, and it takes the new id, so nothing is added.
 *
 * A frozen row, which a ledger that stopped sharing the account kept on an account of its own
 * (`frozen`), is only known: nothing is added for its bank id, and it's never updated, adopted,
 * restored or removed.
 *
 * A payment split between the ledgers (splits.ts) is the bank's row like any other, and its split
 * follows it: a new date, time or status (and payee) is copied to its split rows, each through its
 * holder's context (followPayment). A new amount stays with the ledger that holds the payment, since
 * the shares are what was typed (its DTO's keptMinor goes below zero when they're more than the
 * payment now). Posted under a new id, it's still the same row, and keeps its split. When the bank
 * removes it, its split is undone first (undoSplit, with activity in each ledger), then it's
 * deleted. Split rows themselves have no bank id, and a sync never sees them.
 *
 * Transactions before `floor` (the account's "sync from" date), or well before a window's `from`, are ignored,
 * and so are trades (a buy or sell inside an investment account isn't money in or out).
 * What the provider sent for each one is logged (`logPayloads`).
 */
export function applyRemoteTransactions(
  ctx: AppContext,
  ctxOf: CtxOf,
  accountId: number,
  remote: RemoteTransaction[],
  scope: ApplyScope,
  provider: BankProviderKind,
): ApplyResult {
  const home = ctx.ledger.id
  const homeOf = ctx.accountWide.account(accountId)?.homeLedgerId
  if (homeOf !== undefined && homeOf !== home) throw new Error(`Account ${accountId} syncs in its home ${homeOf}, not in ${home}`)
  const result: ApplyResult = { added: 0, updated: 0, adopted: 0, removed: 0, newIds: [], posted: [], byLedger: new Map(), ledgers: new Set() }
  /** Recurring items that lose a payment, and whether each was a paid-off plan before, by ledger. */
  const losing = new Map<string, Map<number, boolean>>()
  /** Recurring items that get a payment back (a row restored), by ledger. */
  const gaining = new Map<string, Set<number>>()
  const window = 'from' in scope ? scope : null
  const check = 'checkFrom' in scope ? scope : null
  // Only this account's window: when another account needs older data, the fetch reaches further
  // back, but what's older than this window was handled by earlier syncs.
  const earliest = window ? addDays(window.from, -3) : null
  /** A live pending row of the bank's dated from here on was asked about: not reported, it's gone. */
  const asked = (t: { status: string; date: string }) => !!window && (t.date >= earliest! || (t.status === 'pending' && !!window.pendingFrom && t.date >= window.pendingFrom))
  const floor = 'checkFrom' in scope ? null : earliest && (!scope.floor || scope.floor < earliest) ? earliest : scope.floor
  /**
   * A bank row from before the window, read only for a pending row it is: earlier syncs handled everything else that
   * old. In a check every bank row is read that way, whatever its date.
   */
  const old = (r: RemoteTransaction) => !!check || (!!floor && r.date < floor)
  const incoming = remote
    .filter((r) => !r.trade && (!old(r) || !!check || (!!window?.pendingFrom && r.date >= window.pendingFrom)))
    .sort((a, b) => a.date.localeCompare(b.date))
  /** The old ones that were no pending row's: left as they are, and not logged. */
  const passed = new Set<string>()
  const reported = new Set(remote.map((r) => r.remoteId))
  const removedIds = new Set('removed' in scope ? scope.removed.map((r) => r.remoteId) : [])

  // Rows the bank's data can touch, in every ledger: anything with a bank id, and recent ones that could be adopted.
  const since = check ? addDays(check.to, 1) : window ? addDays(window.from, -10) : incoming.length ? addDays(incoming[0]!.date, -10) : '9999-12-31'
  const local = ctx.accountWide.bankRows(accountId, since)
  // The account's own row first, should a frozen one have the same bank id.
  const byExternalId = new Map(
    [...local.filter((t) => t.frozen), ...local.filter((t) => !t.frozen)].filter((t) => t.externalId).map((t) => [t.externalId!, t]),
  )
  const used = new Set<number>()

  const contexts = new Map<string, AppContext>([[home, ctx]])
  /** The context of the ledger that holds a row: every write to it goes through that. */
  const holder = (row: { ledgerId: string }) => {
    let c = contexts.get(row.ledgerId)
    if (!c) contexts.set(row.ledgerId, (c = ctxOf(row.ledgerId)))
    return c
  }
  const counted = (ledgerId: string, what: keyof LedgerChanges) => {
    const changes = result.byLedger.get(ledgerId) ?? { added: 0, updated: 0, adopted: 0, removed: 0 }
    changes[what]++
    result.byLedger.set(ledgerId, changes)
    result.ledgers.add(ledgerId)
    result[what]++
  }
  const restoreSince = new Date(ctx.now().getTime() - RESTORE_DAYS * 86_400_000).toISOString()
  /** A pending row another ledger holds, which the bank (not a person) removed in the last 7 days. */
  const restorable = (t: LocalRow) =>
    t.ledgerId !== home && t.status === 'pending' && !!t.externalId && !!t.deletedAt && !!t.removedAt && t.removedAt >= restoreSince
  /**
   * A pending row of the home's that the bank (not a person) removed, which a posted row then names: it's that
   * charge for sure, however long ago, and left deleted it would be counted nowhere.
   */
  const named = (t: LocalRow) => t.ledgerId === home && t.status === 'pending' && !t.bankIdOnly && !!t.deletedAt && !!t.removedAt

  // The bank's category comes along when it has one (Plaid); otherwise what's there stays. An amount
  // and date you corrected stay too.
  const updateFromBank = `UPDATE transactions SET date = CASE WHEN corrected_at IS NULL THEN @date ELSE date END,
       datetime = CASE WHEN corrected_at IS NOT NULL THEN datetime WHEN @datetime IS NOT NULL THEN @datetime
         WHEN datetime IS NOT NULL THEN @date || substr(datetime, 11) END,
       amount_minor = CASE WHEN corrected_at IS NULL THEN @amount ELSE amount_minor END,
       status = @status, external_id = @externalId,
       bank_category = coalesce(@bankCategory, bank_category),
       bank_category_confident = CASE WHEN @bankCategory IS NULL THEN bank_category_confident ELSE @bankConfident END,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = @id AND ledger_id = @ledger`
  const bank = (r: RemoteTransaction) => ({ bankCategory: r.category?.name ?? null, bankConfident: r.category?.confident ? 1 : 0 })
  /** Split payments the bank's facts were written to: their splits follow, once every row is written. */
  const following = new Map<number, LocalRow>()
  const write = (row: LocalRow, r: RemoteTransaction) => {
    const at = holder(row)
    const values = { id: row.id, date: r.date, datetime: r.datetime ?? null, amount: r.amountMinor, status: r.pending ? 'pending' : 'cleared', externalId: r.remoteId, ...bank(r) }
    const wasSplit = isSplitIntoCategories(at, row.id)
    one(at.q.run(updateFromBank, values), 'update', row.id)
    // An amount that undid its split into categories: the category it keeps is yours, and its payee learns it again.
    if (wasSplit && !isSplitIntoCategories(at, row.id)) learnOwn(at, row.id, 1)
    followBankPayee(at, row, r.payee)
    // The other side of its transfer, when that one was entered here, stays in step.
    if (row.transferPairId !== null) followBankSide(at, row.id)
    if (row.splitPayment) following.set(row.id, row)
    // No longer pending: a recurring item of its ledger takes it now, as it would a new one.
    if (row.status === 'pending' && !r.pending) {
      matchRecurring(at, row.id)
      if (row.ledgerId === home) result.posted.push(row.id)
    }
  }
  /** A row the bank removed, back where it is: no longer deleted, and its recurring item works it out again. */
  const restore = (row: LocalRow) => {
    const at = holder(row)
    one(at.q.run('UPDATE transactions SET deleted_at = NULL, removed_at = NULL WHERE id = @id AND ledger_id = @ledger AND deleted_at IS NOT NULL', { id: row.id }), 'restore', row.id)
    sumLinksAcross(at, [row.id])
    const itemId = at.q.pluck<number | null>('SELECT recurring_item_id FROM transactions WHERE id = @id AND ledger_id = @ledger', { id: row.id })
    if (itemId) gaining.set(row.ledgerId, (gaining.get(row.ledgerId) ?? new Set()).add(itemId))
  }
  const setBankCategory = (id: number, r: RemoteTransaction) =>
    one(ctx.q.run('UPDATE transactions SET bank_category = @bankCategory, bank_category_confident = @bankConfident WHERE id = @id AND ledger_id = @ledger', { id, ...bank(r) }), 'bank category', id)

  const own = local.filter((t) => !t.frozen)
  /** A check's pending rows: the ones the bank was asked about. */
  const judged = new Set(check ? checkablePending(ctx, accountId, provider, own).filter((t) => t.date >= check.checkFrom && t.date <= check.to).map((t) => t.id) : [])
  /** What you entered or imported yourself, which the bank's row can turn out to be. */
  const candidates = own.filter((t) => !t.externalId && !t.deletedAt && t.origin !== 'sync')
  /**
   * Adopts the one you entered or imported that is the bank's row, in whichever ledger holds it.
   * False when there's none. `before` runs first when there is one.
   */
  const adopt = (r: RemoteTransaction, key: string, before?: () => void) => {
    const mine = candidates.find((t) => !used.has(t.id) && sameTransaction(t, r, key))
    if (!mine) return false
    before?.()
    used.add(mine.id)
    write(mine, r)
    counted(mine.ledgerId, 'adopted')
    return true
  }

  ctx.q.transaction(() => {
    const fresh: RemoteTransaction[] = []
    // 1. Known ones.
    for (const r of incoming) {
      const row = byExternalId.get(r.remoteId)
      if (!row) {
        fresh.push(r)
        continue
      }
      if (old(r) && (row.status !== 'pending' || row.deletedAt || row.frozen)) {
        passed.add(r.remoteId)
        continue
      }
      used.add(row.id)
      if (row.frozen || (row.deletedAt && !restorable(row))) continue
      // One the bank removed and sends again: the one entered by hand meanwhile is the bank's row
      // now, with its id. The removed row stays deleted, without the id, so it's on one row only.
      const handOver = () =>
        one(holder(row).q.run('UPDATE transactions SET external_id = NULL WHERE id = @id AND ledger_id = @ledger AND deleted_at IS NOT NULL', { id: row.id }), 'handing over', row.id)
      if (row.deletedAt && adopt(r, payeeKeyOf(ctx, r.payee), handOver)) continue
      const status = r.pending ? 'pending' : 'cleared'
      const differs =
        !!row.deletedAt ||
        (row.correctedAt ? row.status !== status : row.date !== r.date || row.amount !== r.amountMinor || row.status !== status) ||
        (row.origin !== 'manual' && row.payee !== r.payee)
      if (differs) {
        if (row.deletedAt) restore(row)
        write(row, r)
        counted(row.ledgerId, 'updated')
      }
    }

    // Rows whose id the bank no longer reports (inside the window we fetched), or that Plaid says were
    // removed: a pending one that posted under a new id (or was dropped), or one with a re-issued id.
    // And the pending ones other ledgers hold that the bank removed lately, which can come back.
    const orphaned = own.filter((t) =>
      check
        ? judged.has(t.id) && !reported.has(t.externalId!)
        : window
        ? t.origin === 'sync' && !t.deletedAt && t.externalId && !reported.has(t.externalId) && asked(t) && t.date <= window.to
        : !t.deletedAt && t.externalId && removedIds.has(t.externalId),
    )
    const returning = own.filter((t) => restorable(t) && !used.has(t.id))
    // And the pending ones kept only for their bank ids, which the bank stopped reporting the same
    // way: each can post under a new id, which it must then know.
    const known = own.filter(
      (t) =>
        t.bankIdOnly &&
        t.status === 'pending' &&
        !!t.externalId &&
        !used.has(t.id) &&
        (window ? !reported.has(t.externalId) && t.date >= addDays(window.from, -3) && t.date <= window.to : removedIds.has(t.externalId)),
    )

    for (const r of fresh) {
      // 2. The same transaction under a new id. Plaid names the pending one a posted one replaces
      // (if you deleted that one, the posted one stays deleted too). One another ledger holds that the
      // bank removed lately comes back, unless one entered by hand is the charge: then that's adopted.
      const key = payeeKeyOf(ctx, r.payee)
      const replaced = r.replaces ? byExternalId.get(r.replaces) : undefined
      // A check settles live pending rows only. A posted row that names one which isn't (deleted, cleared already, or
      // another account's now) is that one's, so it's no other pending row's either.
      if (check && replaced && (replaced.frozen || replaced.deletedAt || replaced.status !== 'pending' || used.has(replaced.id))) {
        passed.add(r.remoteId)
        continue
      }
      if (replaced && !replaced.frozen && !used.has(replaced.id)) {
        used.add(replaced.id)
        const back = restorable(replaced) || named(replaced)
        if (back && adopt(r, key)) continue
        if (back) restore(replaced)
        write(replaced, r)
        if (!replaced.deletedAt || back) counted(replaced.ledgerId, 'updated')
        continue
      }
      // A check matches by amount and payee only what's dated in its days. One with a known id, or that names a
      // pending row, is read whatever its date: a posted row's date can be days before its pending one's.
      if (check && r.date < check.checkFrom) {
        passed.add(r.remoteId)
        continue
      }
      // Otherwise: posted replacing pending, or a re-issued id, matched by amount, date and payee. Or,
      // when the payee is worded differently (another service's ids, after an account moves to it:
      // Plaid's "Golden Noodle" is Wealthsimple's "Tst-Golden Noodle House"), the only one with that amount
      // within 3 days.
      const unused = orphaned.filter((p) => !used.has(p.id) && (!old(r) || p.status === 'pending'))
      const sameAmount = unused.filter((p) => p.amount === r.amountMinor && Math.abs(daysBetween(p.date, r.date)) <= 3)
      const previous =
        unused.find((p) => (p.status === 'pending' && !r.pending ? couldBePosted(p, r, key) : sameTransaction(p, r, key))) ??
        (sameAmount.length === 1 ? sameAmount[0] : undefined)
      if (previous) {
        used.add(previous.id)
        write(previous, r)
        counted(previous.ledgerId, 'updated')
        continue
      }
      if (old(r)) {
        passed.add(r.remoteId)
        continue
      }
      // 3. Adopt what you entered or imported, in whichever ledger holds it.
      if (adopt(r, key)) continue
      // A pending row another ledger holds that the bank removed lately, back (posted, or under a new
      // id): only when nothing live is the bank's row, and only by its payee, never by the amount
      // alone. It was removed in an earlier sync, so any later charge of that amount could share it.
      const back = returning.find((p) => !used.has(p.id) && (!r.pending ? couldBePosted(p, r, key) : sameTransaction(p, r, key)))
      if (back) {
        used.add(back.id)
        restore(back)
        write(back, r)
        counted(back.ledgerId, 'updated')
        continue
      }
      // A pending row kept only for its bank id, posted (or sent again) under a new one: it takes the
      // new id and status and stays deleted, as when Plaid names it, and nothing is added.
      const kept = known.find((p) => !used.has(p.id) && (!r.pending ? couldBePosted(p, r, key) : sameTransaction(p, r, key)))
      if (kept) {
        used.add(kept.id)
        write(kept, r)
        continue
      }
      // 4. New, in the home.
      const id = insertTransaction(
        ctx,
        {
          accountId,
          date: r.date,
          datetime: r.datetime ?? null,
          amountMinor: r.amountMinor,
          payee: r.payee,
          categoryId: null,
          notes: null,
          tags: [],
          status: r.pending ? 'pending' : 'cleared',
          transferAccountId: null,
          externalId: r.remoteId,
        },
        { origin: 'sync', suggestion: arrivalSuggestion(ctx, r.payee, r.amountMinor, r.category) },
      )
      if (r.category) setBankCategory(id, r)
      counted(home, 'added')
      result.newIds.push(id)
    }

    // The splits of the payments written follow them, in every ledger with a split row.
    for (const row of following.values()) {
      if (followPayment(holder(row), ctxOf, row.id)) for (const ledgerId of splitLedgers(holder(row), row.id)) result.ledgers.add(ledgerId)
    }

    // 5. Vanished pending ones inside the window we fetched. (Posted ones are kept: banks drop old
    // transactions from their listings, and a posted transaction doesn't un-happen.) Plaid says
    // outright what was removed, posted or not. Each is deleted where it's held.
    const now = ctx.now().toISOString()
    for (const p of orphaned) {
      if (used.has(p.id) || p.correctedAt) continue
      if (window && (p.status !== 'pending' || p.date < (window.pendingFrom && window.pendingFrom < window.from ? window.pendingFrom : window.from))) continue
      const at = holder(p)
      const itemId = at.q.pluck<number | null>('SELECT recurring_item_id FROM transactions WHERE id = @id AND ledger_id = @ledger', { id: p.id })
      const items = losing.get(p.ledgerId) ?? new Map<number, boolean>()
      if (itemId && !items.has(itemId)) items.set(itemId, paidOff(at, itemId))
      losing.set(p.ledgerId, items)
      // A split payment's split goes first: each share back with the holder, which then loses the payment.
      if (p.splitPayment) {
        for (const ledgerId of splitLedgers(at, p.id)) result.ledgers.add(ledgerId)
        undoSplit(at, ctxOf, p.id, syncActor(provider))
      }
      // A transfer's side: the transfer ends as when a person deletes one side. The other side is an expense or income
      // again with no category, or goes too when the app added it (unless it's a split payment, which stays). One another
      // ledger holds is let go there, and stays.
      if (p.transferPairId !== null) {
        unpairTransfer(at, p.id, { reject: true, deleteEntered: !splitPartOf(at, p.transferPairId), across: { ctxOf, actor: syncActor(provider) }, why: 'was removed by the bank' })
        at.q.run(`UPDATE transactions SET transfer_fee_minor = 0, transfer_discount_minor = 0, ${NO_TRANSFER_CATEGORY} WHERE id = ? AND ledger_id = @ledger`, p.id)
      }
      one(at.q.run('UPDATE transactions SET deleted_at = @now, removed_at = @now WHERE id = @id AND ledger_id = @ledger AND deleted_at IS NULL', { now, id: p.id }), 'removal', p.id)
      // Its refund and payback links stay, as when a person deletes it: money in another ledger holds that paid it back counts again there.
      sumLinksAcross(at, [p.id])
      counted(p.ledgerId, 'removed')
    }

    logPayloads(ctx, accountId, provider, incoming.filter((r) => !passed.has(r.remoteId)), 'removed' in scope ? scope.removed : [])
  })
  // A removed payment of a recurring item: the item works its payments out again, in its own ledger.
  // So does one whose payment came back.
  for (const [ledgerId, items] of losing) {
    for (const [itemId, wasPaidOff] of items) recalculateRecurring(holder({ ledgerId }), itemId, { removed: true, followAmount: true, wasPaidOff })
  }
  for (const [ledgerId, items] of gaining) for (const itemId of items) recalculateRecurring(holder({ ledgerId }), itemId, { followAmount: true })
  return result
}

/** What the provider sent for a transaction (deleted ones too), oldest first: logged on it, or under its bank id. */
/**
 * What its current sync service last sent for a transaction, as it sent it: the latest for the bank
 * id it has now (a service it was synced with before had other ids). Null when there's none.
 * Payloads are the account's, so a row a ledger the account is shared with holds finds them too.
 */
export function latestBankPayload(ctx: AppContext, transactionId: number): BankPayload | null {
  ctx.q.mustGet('SELECT 1 FROM transactions WHERE id = @id AND ledger_id = @ledger', 'Transaction not found', { id: transactionId })
  const row = ctx.q.get<Omit<BankPayload, 'payload'> & { payload: string }>(
    `SELECT p.id, p.provider, p.remote_id AS remoteId, p.event, p.received_at AS receivedAt, p.payload
     FROM transactions t
     JOIN ledger_accounts a ON a.id = t.account_id AND a.ledger_id = t.ledger_id
     JOIN bank_payloads p ON p.account_id = a.id AND p.remote_id = t.external_id
     WHERE t.id = @id AND t.ledger_id = @ledger
     ORDER BY p.id DESC LIMIT 1`,
    { id: transactionId },
  )
  return row ? { ...row, payload: JSON.parse(row.payload) as unknown } : null
}

/**
 * Keeps what the provider sent for each transaction: when it's new, and each time it's different
 * from what was last kept (SimpleFIN sends the same ones every sync), plus what Plaid said when
 * removing one. Payloads are the account's, written in its home (`ctx`). Each is tied to the
 * transaction it landed on when the home holds that one, and to none when another ledger holds it
 * (a payload can't point across ledgers): it's found by the account and the bank id instead. What's
 * sent for a frozen row's bank id isn't kept: that row is another account's, which nothing syncs.
 */
export function logPayloads(
  ctx: AppContext,
  accountId: number,
  provider: BankProviderKind,
  incoming: RemoteTransaction[],
  removed: Array<{ remoteId: string; raw?: unknown }>,
) {
  const last = (remoteId: string) =>
    ctx.q.get<{ event: string; payload: string; transactionId: number | null }>(
      `SELECT p.event, p.payload, p.transaction_id AS transactionId
       FROM ledger_accounts a JOIN bank_payloads p ON p.account_id = a.id
       WHERE a.ledger_id = @ledger AND a.id = @accountId AND p.remote_id = @remoteId
       ORDER BY p.id DESC LIMIT 1`,
      { accountId, remoteId },
    )
  const receivedAt = ctx.now().toISOString()
  const keep = (remoteId: string, raw: unknown, removal: boolean) => {
    if (raw === undefined) return
    const payload = JSON.stringify(raw)
    const before = last(remoteId)
    if (before?.payload === payload && (before.event === 'removed') === removal) return
    const event = removal ? 'removed' : before ? 'changed' : 'added'
    // A pending one that posted under a new id isn't found by its old id any more: it's where it was.
    const landed = ctx.accountWide.holder(accountId, remoteId)
    if (landed?.frozen) return
    const transactionId = landed ? (landed.ledgerId === ctx.ledger.id ? landed.id : null) : (before?.transactionId ?? null)
    ctx.q.run(
      `INSERT INTO bank_payloads (account_id, provider, remote_id, transaction_id, event, payload, received_at)
       VALUES (@accountId, @provider, @remoteId, @transactionId, @event, @payload, @receivedAt)`,
      { accountId, provider, remoteId, transactionId, event, payload, receivedAt },
    )
  }
  for (const r of incoming) keep(r.remoteId, r.raw, false)
  for (const r of removed) keep(r.remoteId, r.raw, true)
}
