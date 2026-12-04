import { eq } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import { accountTypeInfo, addDays, addMonths, formatMoney, monthOf, monthRange, statementBalance, type Account, type AccountSharing, type AccountType, type ISODate } from '@chipmunk/shared'
import { aiEnabled } from '../ai/runner'
import { ledgers as ledgersTable } from '../db/schema'
import { badRequest } from '../lib/http'
import type { AccountLedger } from './account-rows'
import type { UsableLedgers } from './bank/service'
import { balancesAt, currentParts, getAccount, requireHome, setBalance, usableTotal } from './accounts'
import { recordActivity, type ActivityActor } from './activity'
import type { AppContext, CtxOf } from './context'
import { remapAccountRefs } from './custom-reports'
import { categorizeUncategorized } from './import'
import { getInstitution, removeIfEmpty, resolveInstitution } from './institutions'
import { MOVE_LIMIT, moveTransactions, sendAsDeleted, type MoveResult } from './moves'
import { today } from './settings'
import { leaveSplits, type LeftSplit } from './splits'

/**
 * Sharing an account with other ledgers. The account stays in its home (accounts.ledger_id), and
 * each other ledger it's shared with has a member row (account_ledgers) with its own institution,
 * sort order and archive, written through that ledger's own context. Sharing is changed in the
 * home only. Nothing moves when a ledger is added: each ledger holds the rows it held. The home can
 * change to a ledger the account is shared with, and nothing already recorded moves then either. A
 * ledger that stops sharing it gives its rows to the home, or keeps them on an account of its own.
 * setSharing does all three in one go. A list of one ledger that isn't the home is a move: the
 * account, of any type, ends in that ledger alone, with its transactions and their recurring items,
 * and its transfers stay linked with their other sides.
 */

/** "3 transactions", "1 recurring item". */
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

/** Thrown to end a dry run's transaction: a throw out of a transaction rolls it back. */
const ROLL_BACK = new Error('dry run')

/** A ledger, by name, as the answers give it. */
interface LedgerName {
  slug: string
  name: string
}

const named = (l: LedgerName): LedgerName => ({ slug: l.slug, name: l.name })

function ledgerArchived(ctx: AppContext, ledgerId: string): boolean {
  return !!ctx.app.db.select({ archivedAt: ledgersTable.archivedAt }).from(ledgersTable).where(eq(ledgersTable.id, ledgerId)).get()?.archivedAt
}

/** A ledger by its slug, if there is one. */
function findLedger(ctx: AppContext, slug: string): (LedgerName & { id: string }) | undefined {
  return ctx.app.db.select({ id: ledgersTable.id, slug: ledgersTable.slug, name: ledgersTable.name }).from(ledgersTable).where(eq(ledgersTable.slug, slug)).get()
}

/**
 * A ledger named in a sharing change, by its slug. One that has the account already is known to
 * the caller (the account lists them). Any other is a ledger the caller adds, which a caller limited
 * to some ledgers (`usable`) must be allowed in: a 403, the same for a ledger that doesn't exist, so
 * the answer doesn't say which ledgers there are. A 400 when there's none.
 */
function ledgerNamed(ctx: AppContext, account: Account, ledgers: AccountLedger[], slug: string, usable: UsableLedgers): LedgerName & { id: string } {
  const has = ledgers.find((l) => l.slug === slug)
  if (has) return { id: has.ledgerId, slug: has.slug, name: has.name }
  const row = findLedger(ctx, slug)
  if (usable && !(row && usable.includes(row.id))) throw new HTTPException(403, { message: `This key can’t use “${slug}”, so it can’t share ${account.name} with it.` })
  if (!row) badRequest(`There’s no ledger “${slug}”.`)
  return row
}

/** The account, as this ledger sees it, and the ledgers that have it. A 409 naming the home when this ledger isn't the home. */
function inHome(ctx: AppContext, accountId: number): { account: Account; ledgers: AccountLedger[]; home: AccountLedger } {
  requireHome(ctx, accountId, 'sharing')
  const account = getAccount(ctx, accountId)
  const ledgers = ctx.accountWide.ledgers(accountId)
  return { account, ledgers, home: ledgers.find((l) => l.isHome)! }
}

/**
 * Refuses to clear a ledger that has a shared account, as its home or as a ledger it's shared with,
 * where there's nobody to ask what happens to the account and to this ledger's transactions on it
 * (`pnpm seed:demo --force`). A 409 naming the account and another ledger that has it, then what to
 * do instead (`then`). Run it before the safety copy and the transaction. Deleting, erasing or
 * archiving a ledger in the app asks its questions first instead (questions.ts).
 */
export function refuseWhileSharing(ctx: AppContext, then: string): void {
  for (const accountId of ctx.accountWide.sharedAccounts(ctx.ledger.id)) {
    const other = ctx.accountWide.ledgers(accountId).find((l) => l.ledgerId !== ctx.ledger.id)!
    throw new HTTPException(409, { message: `${ctx.accountWide.account(accountId)!.name} is shared with ${other.name}. ${then}` })
  }
}

/**
 * How an account of this ledger is shared: its home (this ledger), its opening ledger, and each
 * other ledger it's shared with, each with how many transactions it holds on it and its part of
 * the balance. An account that isn't shared, of any type, has no members. A caller limited to some
 * ledgers (`usable`, by id, or null for every ledger) gets a ledger it can't use by name only: its
 * count and its part are null, and the total is of the ledgers it may use.
 */
export function getSharing(ctx: AppContext, accountId: number, usable: UsableLedgers = null): AccountSharing {
  const { ledgers, home } = inHome(ctx, accountId)
  const { totalMinor, parts } = currentParts(ctx, accountId)
  const counts = new Map(ctx.accountWide.held(accountId).map((h) => [h.ledgerId, h.count]))
  const part = (l: AccountLedger) => {
    const shown = !usable || usable.includes(l.ledgerId)
    return {
      slug: l.slug,
      name: l.name,
      archived: l.archived,
      transactionCount: shown ? (counts.get(l.ledgerId) ?? 0) : null,
      balanceMinor: shown ? (parts.get(l.ledgerId) ?? 0) : null,
    }
  }
  const opening = ledgers.find((l) => l.isOpening) ?? home
  return {
    accountId,
    home: part(home),
    opening: { slug: opening.slug, name: opening.name },
    members: ledgers.filter((l) => !l.isHome).map(part),
    totalBalanceMinor: usableTotal({ totalMinor, parts }, usable),
  }
}

/** Each ledger's part of the account today, by slug: of the ledgers the caller can use (`usable`, null for every one). */
function partsToday(ctx: AppContext, accountId: number, usable: UsableLedgers): Record<string, number> {
  const { parts } = currentParts(ctx, accountId)
  const shown = ctx.accountWide.ledgers(accountId).filter((l) => !usable || usable.includes(l.ledgerId))
  return Object.fromEntries(shown.map((l) => [l.slug, parts.get(l.ledgerId) ?? 0]))
}

/**
 * Shares the account with one more ledger, in a transaction. It gets the account under an
 * institution of its own with the home institution's name (found, or added), after its other
 * accounts. Refused (400) unless the account is a credit card, or when the ledger is archived. In a
 * `move` the account ends in that ledger alone and is never left shared, so any type goes, archived there if it is archived.
 */
function addLedger(ctx: AppContext, ctxOf: CtxOf, account: Account, home: AccountLedger, ledgerId: string, actor: ActivityActor, move = false) {
  if (account.type !== 'credit' && !move) badRequest(`Only credit cards can be shared for now, and ${account.name} isn’t one.`)
  const member = ctxOf(ledgerId)
  if (ledgerArchived(ctx, ledgerId)) badRequest(`${member.ledger.name} is archived, so ${account.name} can’t be shared with it.`)

  ctx.q.transaction(() => {
    const placed = resolveInstitution(member, { institution: account.institution })
    const sort = member.q.pluck<number>('SELECT coalesce(max(sort), -1) FROM ledger_accounts WHERE ledger_id = @ledger')! + 1
    member.q.run('INSERT INTO account_ledgers (ledger_id, account_id, institution_id, sort, archived_at) VALUES (@ledger, @accountId, @institutionId, @sort, @archivedAt)', {
      accountId: account.id,
      institutionId: placed.id,
      sort,
      // A move leaves the account as it was: the home change gives it this row's archive, so an archived account stays archived.
      archivedAt: move ? (ctx.q.pluck<string | null>('SELECT archived_at FROM ledger_accounts WHERE ledger_id = @ledger AND id = ?', account.id) ?? null) : null,
    })
    if (placed.created) {
      const i = getInstitution(member, placed.id)
      recordActivity(member, actor, { action: 'create', entity: 'institution', entityId: i.id, summary: `Added the institution ${i.name}`, after: i })
    }
    recordActivity(ctx, actor, {
      action: 'share',
      entity: 'account',
      entityId: account.id,
      summary: `Shared ${account.name} with ${member.ledger.name}`,
      after: { ledger: member.ledger.slug },
    })
    recordActivity(member, actor, {
      action: 'share',
      entity: 'account',
      entityId: account.id,
      summary: `${home.name} shared ${account.name} with this ledger, at ${account.institution}`,
      after: { home: home.slug },
    })
  })
}

/**
 * Shares a credit card of this ledger (its home) with another ledger. The other ledger gets it under
 * an institution of its own with the home institution's name (found, or added), after its other
 * accounts. Nothing moves, so no balance changes. Activity in both ledgers. The API and MCP share
 * through setSharing.
 */
export function addMember(ctx: AppContext, ctxOf: CtxOf, accountId: number, ledgerId: string, actor: ActivityActor): AccountSharing {
  const { account, ledgers, home } = inHome(ctx, accountId)
  if (account.type !== 'credit') badRequest(`Only credit cards can be shared for now, and ${account.name} isn’t one.`)
  if (ledgerArchived(ctx, home.ledgerId)) badRequest(`${home.name} is archived. Restore it before sharing ${account.name}.`)
  const already = ledgers.find((l) => l.ledgerId === ledgerId)
  if (already) throw new HTTPException(409, { message: `${already.name} already has ${account.name}.` })
  addLedger(ctx, ctxOf, account, home, ledgerId, actor)
  return getSharing(ctx, accountId)
}

/**
 * The dates a home change is checked at: today, each month's end over the last two years, and each
 * recorded balance's day and the day before it, and the opening date's (read in the home).
 */
function checkedDates(home: AppContext, accountId: number): ISODate[] {
  const t = today(home)
  const months = Array.from({ length: 24 }, (_, i) => monthRange(addMonths(monthOf(t), -(i + 1))).to)
  const recorded = home.q.column<ISODate>(
    'SELECT s.date FROM balance_snapshots s JOIN ledger_accounts a ON a.id = s.account_id AND a.ledger_id = @ledger WHERE s.account_id = ?',
    accountId,
  )
  const opening = home.accountWide.account(accountId)?.openingDate
  const around = [...recorded, ...(opening ? [opening] : [])].flatMap((d) => [addDays(d, -1), d])
  return [...new Set([...months, ...around, t])].sort()
}

/** Each ledger's part of the account, by slug in order: today's (every live row), then at each of `dates`. */
function partsAt(ctx: AppContext, ctxOf: CtxOf, accountId: number, dates: ISODate[]): Array<[string, number[]]> {
  const { parts } = currentParts(ctx, accountId)
  return ctx.accountWide
    .ledgers(accountId)
    .map((l): [string, number[]] => [l.slug, [parts.get(l.ledgerId) ?? 0, ...(balancesAt(ctxOf(l.ledgerId), dates).get(accountId) ?? [])]])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

/**
 * The home change itself, in the caller's transaction: checks the new home, runs the change
 * (changeHome, through ctx.accountWide), and checks that no ledger's part changed at any date it
 * can tell, or throws. Activity in both ledgers.
 */
function swapHome(ctx: AppContext, ctxOf: CtxOf, account: Account, toLedgerId: string, actor: ActivityActor): { from: LedgerName; to: LedgerName } {
  const ledgers = ctx.accountWide.ledgers(account.id)
  const home = ledgers.find((l) => l.isHome)!
  if (toLedgerId === home.ledgerId) badRequest(`${home.name} is ${account.name}’s home already.`)
  const to = ledgers.find((l) => l.ledgerId === toLedgerId)
  if (!to) badRequest(`${account.name} isn’t shared with that ledger.`)
  if (to.archived) badRequest(`${to.name} is archived, so it can’t be ${account.name}’s home.`)

  const toCtx = ctxOf(to.ledgerId)
  const dates = checkedDates(ctx, account.id)
  const before = partsAt(ctx, ctxOf, account.id, dates)
  const { payloadsCleared } = ctx.accountWide.changeHome(account.id, toCtx)
  const after = partsAt(toCtx, ctxOf, account.id, dates)
  // Nothing already recorded moves, so no ledger's balance on it changes, today or before.
  if (JSON.stringify(after) !== JSON.stringify(before)) {
    throw new Error(`Changing ${account.name}’s home from ${home.slug} to ${to.slug} would change its parts: ${JSON.stringify({ dates, before, after })}`)
  }

  const change = { before: { home: home.slug }, after: { home: to.slug, payloadsCleared } }
  recordActivity(ctx, actor, { action: 'change_home', entity: 'account', entityId: account.id, summary: `Made ${to.name} ${account.name}’s home`, ...change })
  recordActivity(toCtx, actor, { action: 'change_home', entity: 'account', entityId: account.id, summary: `${home.name} made this ledger ${account.name}’s home`, ...change })
  return { from: named(home), to: named(to) }
}

/**
 * Makes another ledger the account is shared with its home, in one transaction. New transactions
 * from sync and CSV land there from now on, and its bank link, recorded balances, import mapping
 * and the account's own settings go with it. Every row stays in the ledger that holds it, every
 * import batch in the ledger that made it, and the opening balance where it is, so no ledger's
 * balance on it changes at any date (checked, or it all rolls back). The old home is a member from
 * then on, and keeps being the opening ledger. Refused under a member (409), and when the ledger
 * isn't a member, is archived, or is the home already (400). Activity in both ledgers. Returns the
 * sharing as the new home has it.
 */
export function changeHome(homeCtx: AppContext, ctxOf: CtxOf, accountId: number, toLedgerId: string, actor: ActivityActor): AccountSharing {
  const { account } = inHome(homeCtx, accountId)
  homeCtx.q.transaction(() => swapHome(homeCtx, ctxOf, account, toLedgerId, actor))
  return getSharing(ctxOf(toLedgerId), accountId)
}

/** What happens to a leaving ledger's transactions on the account: they go home, or stay in it on an account of their own. */
export type RowsChoice = 'home' | 'keep'

/** What a ledger that stopped sharing the account gave up. */
export interface Left {
  ledger: LedgerName
  /** What was said of its transactions, or null when it had none. */
  rows: RowsChoice | null
  /** Live transactions it moved home: with "keep", its pending ones with a bank id, which the bank will post again. */
  moved: number
  /** Deleted transactions it sent home, still deleted, each with its transfer, links and category kept for a restore: with "keep", its pending ones with a bank id. */
  sentAsDeleted: number
  /** With "keep": its transactions now on its own account, deleted ones included. */
  kept: number
  /** With "keep": its own account they're on, made for them, and that account's balance. Null otherwise. */
  account: { id: number; name: string; balanceMinor: number } | null
  /** Its recurring items that stay in it and were on the account: on none now, or with "keep" on its own account. */
  recurringItems: number
  /** In a move: the recurring items that went to the home with their payments (moveTransactions). */
  recurringItemsMoved: MoveResult['recurringItems']
  /** The transfers its rows that went home are a side of, deleted ones too, all kept. */
  transfers: number
  /** The refund and payback links of its rows that went home, deleted ones too, all kept. */
  links: number
  /** Its rows that went home whose category there isn't the one they had (by name), or that have none there, and the categories those had, by name. */
  recategorized: number
  recategorizedFrom: string[]
  /** What the home's matching found among the rows that came, summed over the moves (MoveResult.matched). */
  matched: MoveResult['matched']
  /** Its transfers that were waiting for their other side and wait for nothing now: the account they named and the row are no longer in one ledger. */
  waiting: number
  /** Its imports into the account (it had some only if it was the home once), deleted. */
  importBatches: number
  /**
   * The split payments it took part in, let go of before its rows went: a payment it held has its
   * split detached (each split row an ordinary row where it is), and its share of another ledger's
   * payment is detached too, or with "home" dropped when the home holds the payment.
   */
  splits: LeftSplit[]
}

/**
 * The leaving ledger's live rows on the account, in chunks of at most MOVE_LIMIT. Rows linked to
 * each other (a purchase and its refund) go in one chunk, so their links are carried home with them,
 * and so do the payments of one recurring item on the account, which a move takes together.
 */
export function moveChunks(member: AppContext, accountId: number): number[][] {
  const live = member.q.all<{ id: number; itemId: number | null }>(
    'SELECT id, recurring_item_id AS itemId FROM transactions WHERE ledger_id = @ledger AND account_id = ? AND deleted_at IS NULL ORDER BY date, id',
    accountId,
  )
  const ids = live.map((r) => r.id)
  if (ids.length <= MOVE_LIMIT) return ids.length ? [ids] : []
  const links = member.q.all<{ a: number; b: number }>(
    `SELECT l.money_in_id AS a, l.money_out_id AS b FROM transaction_links l
       JOIN transactions i ON i.id = l.money_in_id JOIN transactions o ON o.id = l.money_out_id
     WHERE i.ledger_id = @ledger AND o.ledger_id = i.ledger_id AND i.account_id = ? AND o.account_id = i.account_id
       AND i.deleted_at IS NULL AND o.deleted_at IS NULL`,
    accountId,
  )
  const parent = new Map(ids.map((id) => [id, id]))
  const root = (id: number): number => {
    let r = id
    while (parent.get(r) !== r) r = parent.get(r)!
    parent.set(id, r)
    return r
  }
  for (const { a, b } of links) parent.set(root(a), root(b))
  const firstOf = new Map<number, number>()
  for (const r of live) {
    if (r.itemId === null) continue
    if (firstOf.has(r.itemId)) parent.set(root(r.id), root(firstOf.get(r.itemId)!))
    else firstOf.set(r.itemId, r.id)
  }
  const groups = new Map<number, number[]>()
  for (const id of ids) {
    const r = root(id)
    groups.set(r, [...(groups.get(r) ?? []), id])
  }
  const chunks: number[][] = [[]]
  for (let group of groups.values()) {
    while (group.length) {
      let last = chunks[chunks.length - 1]!
      if (last.length + Math.min(group.length, MOVE_LIMIT) > MOVE_LIMIT) chunks.push((last = []))
      const take = group.slice(0, MOVE_LIMIT - last.length)
      last.push(...take)
      group = group.slice(take.length)
    }
  }
  return chunks.filter((c) => c.length)
}

/**
 * Split payments, before a ledger's rows leave the account (leaveSplits): a payment it holds that's
 * split has its split detached, and so do its shares of other ledgers' payments, so no other
 * ledger's part changes at any date. With "home", a share of a payment the home holds is dropped
 * instead: its rows go to the home, so the balances come out the same, with fewer rows. Then it
 * holds no split row on the account, or it all rolls back: neither a move nor sending rows away as
 * deleted takes one.
 */
function letSplitsGo(home: AppContext, member: AppContext, ctxOf: CtxOf, accountId: number, rows: RowsChoice | null, actor: ActivityActor): LeftSplit[] {
  const { splits } = leaveSplits(member, ctxOf, accountId, { shares: (holder) => (rows === 'home' && holder === home.ledger.id ? 'drop' : 'detach'), actor })
  const left = member.q.pluck<number>('SELECT count(*) FROM transactions WHERE ledger_id = @ledger AND account_id = ? AND split_of IS NOT NULL', accountId)!
  if (left) throw new Error(`${member.ledger.name} still holds ${left} split rows on account ${accountId} after letting its splits go`)
  return splits
}

/** What keeping a leaving ledger's rows on an account of its own did, for `leave` to finish and report. */
interface Kept {
  account: { id: number; name: string }
  kept: number
  moved: number
  sentAsDeleted: number
  recurringItems: number
  reports: number
  /** Its live rows now on that account: what comes off the recorded balances. */
  live: Array<{ date: ISODate; amount: number }>
  /** The account's total at today, read before anything changed (what's recorded as its balance today). */
  totalToday: number
  deferred: number[]
}

/**
 * The leaving ledger's rows stay in it, on a new manual account (A′) of its own, in the caller's
 * transaction:
 * 1. The account's total at today is read: every live row in every ledger, less those dated after
 *    today.
 * 2. Its pending rows with a bank id move home (moveTransactions, the categorizing deferred): the bank
 *    will post them under new ids, and only the account is synced. The ones a person deleted go
 *    home still deleted (a move with `trash`), so that the posted one Plaid says replaces one stays deleted
 *    too. One the bank removed stays with the rest (sent home it would pass for one a person
 *    deleted): the posted one that replaces it is new, in the home.
 * 3. A′ is made through its context: the account's name, type, currency, notes and opening date, its
 *    own institution, place and archive (its member row's), opening balance 0, no bank link and no
 *    import mapping. split_from_id names the account, the one it's split off from directly (which
 *    may be split off from another in turn), so the account's bank matching still knows these rows.
 * 4. One UPDATE puts its rows on the account, deleted ones too, on A′, out of their imports. It
 *    changes the account within one ledger, so it goes through its context.
 * 5. Its recurring items on the account are on A′, and so are its reports' filters.
 * The leaving ledger's imports and member row go next (leave), then the recorded balances (rebalance).
 */
function keepOnOwnAccount(home: AppContext, member: AppContext, ctxOf: CtxOf, account: Account, actor: ActivityActor): Kept {
  const accountId = account.id
  const t = today(home)
  const totalToday = currentParts(home, accountId).totalMinor - home.accountWide.held(accountId, { split: t }).reduce((sum, h) => sum + h.afterMinor, 0)

  let moved = 0
  const deferred: number[] = []
  const pending = member.q.column<number>(
    "SELECT id FROM transactions WHERE ledger_id = @ledger AND account_id = ? AND deleted_at IS NULL AND status = 'pending' AND external_id IS NOT NULL ORDER BY date, id",
    accountId,
  )
  for (let i = 0; i < pending.length; i += MOVE_LIMIT) {
    const result = moveTransactions(member, ctxOf, { ids: pending.slice(i, i + MOVE_LIMIT), to: home.ledger.id, defer: true, plain: true }, actor)
    moved += result.moved
    deferred.push(...result.deferred!)
  }
  let sentAsDeleted = 0
  const gone = member.q.column<number>(
    "SELECT id FROM transactions WHERE ledger_id = @ledger AND account_id = ? AND deleted_at IS NOT NULL AND removed_at IS NULL AND status = 'pending' AND external_id IS NOT NULL ORDER BY id",
    accountId,
  )
  for (let i = 0; i < gone.length; i += MOVE_LIMIT) sentAsDeleted += moveTransactions(member, ctxOf, { ids: gone.slice(i, i + MOVE_LIMIT), to: home.ledger.id, trash: true }, actor).moved

  const facts = home.accountWide.account(accountId)!
  const place = member.q.get<{ institutionId: number; sort: number; archivedAt: string | null }>(
    'SELECT institution_id AS institutionId, sort, archived_at AS archivedAt FROM ledger_accounts WHERE ledger_id = @ledger AND id = ?',
    accountId,
  )!
  const id = Number(
    member.q.run(
      `INSERT INTO accounts (ledger_id, name, type, currency, opening_balance_minor, opening_date, institution_id, notes, archived_at, sort, split_from_id)
       VALUES (@ledger, @name, @type, @currency, 0, @openingDate, @institutionId, @notes, @archivedAt, @sort, @splitFrom)`,
      { name: facts.name, type: facts.type, currency: facts.currency, openingDate: facts.openingDate, notes: facts.notes, ...place, splitFrom: accountId },
    ).lastInsertRowid,
  )

  const rows = member.q.all<{ date: ISODate; amount: number; deleted: number }>(
    'SELECT date, amount_minor AS amount, deleted_at IS NOT NULL AS deleted FROM transactions WHERE ledger_id = @ledger AND account_id = ?',
    accountId,
  )
  const { changes } = member.q.run('UPDATE transactions SET account_id = @to, import_batch_id = NULL WHERE ledger_id = @ledger AND account_id = @from', {
    from: accountId,
    to: id,
  })
  if (changes !== rows.length) throw new Error(`Expected to keep ${rows.length} transactions of account ${accountId} on account ${id}, kept ${changes}`)
  const recurringItems = member.q.run('UPDATE recurring_items SET account_id = ? WHERE ledger_id = @ledger AND account_id = ?', id, accountId).changes
  // Transfers that named the shared account name its own account now, where their other sides are.
  member.q.run('UPDATE transactions SET transfer_account_id = ? WHERE ledger_id = @ledger AND transfer_account_id = ?', id, accountId)
  const reports = remapAccountRefs(member, accountId, id)

  const made = getAccount(member, id)
  recordActivity(member, actor, {
    action: 'create',
    entity: 'account',
    entityId: id,
    summary: `Added the account ${made.name} for this ledger’s transactions on ${home.ledger.name}’s ${account.name}`,
    after: made,
  })
  return {
    account: { id, name: made.name },
    kept: rows.length,
    moved,
    sentAsDeleted,
    recurringItems,
    reports,
    live: rows.filter((r) => !r.deleted).map((r) => ({ date: r.date, amount: r.amount })),
    totalToday,
    deferred,
  }
}

/**
 * After a ledger kept its rows (keepOnOwnAccount), the account's total has dropped by them. Each
 * recorded balance is the account's total on its day, so the kept rows dated on or before it come
 * off it, and the other ledgers' balances at past dates stay as they were. Then today's balance is
 * recorded as the account's total read before (`totalToday`): the whole bank balance again (as a
 * sync's when the account is linked, otherwise as one set by hand). It leaves out rows dated after
 * today, which would otherwise be counted twice. Returns how many recorded balances changed.
 */
function rebalance(home: AppContext, accountId: number, kept: Kept): number {
  const recorded = home.q.all<{ id: number; date: ISODate; balance: number }>(
    `SELECT s.id, s.date, s.balance_minor AS balance FROM balance_snapshots s JOIN ledger_accounts a ON a.id = s.account_id AND a.ledger_id = @ledger
     WHERE s.account_id = ? ORDER BY s.date`,
    accountId,
  )
  let changed = 0
  for (const s of recorded) {
    const off = kept.live.filter((r) => r.date <= s.date).reduce((sum, r) => sum + r.amount, 0)
    if (!off) continue
    home.q.run(
      'UPDATE balance_snapshots SET balance_minor = ? WHERE id = ? AND account_id IN (SELECT id FROM ledger_accounts WHERE ledger_id = @ledger)',
      s.balance - off,
      s.id,
    )
    changed++
  }
  const linked = getAccount(home, accountId).bank !== null
  setBalance(home, accountId, { date: today(home), balanceMinor: kept.totalToday }, linked ? 'sync' : 'manual')
  return changed
}

/**
 * Stops sharing the account with a ledger, in the caller's transaction, through the home's context
 * (`home`) and the leaving ledger's own:
 * 1. If it's the opening ledger, the home becomes the opening ledger. What that alone adds to the
 *    home's part today is returned (`openingBase`): measured before the rows move home, it's the
 *    opening balance and recorded balances' share, not the whole change in the home's part.
 * 2. Its rows. First its split payments (letSplitsGo): a payment it holds has its split detached,
 *    and its shares of other ledgers' payments are detached, or with "home" dropped when the home
 *    holds the payment, so every row it then has on the account is an ordinary one. The rows it
 *    has only for their bank ids (bank_id_only) go home, as they are, whatever it chose. With "home":
 *    its live rows on the account move home (moveTransactions, in chunks, the
 *    categorizing deferred to the caller), their transfers kept, its deleted ones go home still
 *    deleted, with their transfers, links and categories kept for a restore (a move with `trash`),
 *    and its recurring items on the account are on no account from then on.
 *    In a `move` (the account ends in the home alone) a recurring item goes home with its payments
 *    on the account instead (its payments on other accounts stay, with the item), and only an item
 *    with no payment that could go stays, on no account. With "keep": they stay
 *    in it, on an account of its own (keepOnOwnAccount), but for its pending ones with a bank id,
 *    which go home (the ones a person deleted still deleted, and not the ones the bank removed).
 * 3. Its imports into the account go (it has some only if it was the home once).
 * 4. Its member row goes, then its institution if no other account is there (with "keep" its own
 *    account is).
 * 5. With "keep", the recorded balances (rebalance).
 * Activity in both ledgers. `deferred` is what to categorize in the home once committed.
 */
function leave(
  home: AppContext,
  ctxOf: CtxOf,
  account: Account,
  ledgerId: string,
  rows: RowsChoice | null,
  actor: ActivityActor,
  opts: { move: boolean; usable: UsableLedgers },
): { left: Left; openingBase: number | null; deferred: number[] } {
  const accountId = account.id
  const leaving = home.accountWide.ledgers(accountId).find((l) => l.ledgerId === ledgerId)!
  // The caller's ledgers go along: a transfer's other side in a third ledger is written only by a caller allowed there.
  const member: AppContext = { ...ctxOf(ledgerId), usable: opts.usable }

  // 1. The opening ledger, measured before any row moves.
  let openingBase: number | null = null
  if (leaving.isOpening) {
    const before = currentParts(home, accountId).parts.get(home.ledger.id) ?? 0
    const { changes } = home.q.run('UPDATE accounts SET opening_ledger_id = NULL WHERE ledger_id = @ledger AND id = ?', accountId)
    if (changes !== 1) throw new Error(`Expected to give account ${accountId}'s opening balance to its home, changed ${changes}`)
    openingBase = (currentParts(home, accountId).parts.get(home.ledger.id) ?? 0) - before
  }

  // 2. Its rows: its splits first, then home, live then deleted, or kept on its own account.
  const splits = letSplitsGo(home, member, ctxOf, accountId, rows, actor)
  // The rows it has only for their bank ids are the account's, not its own: they go home whatever it chose.
  const known = member.q.column<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND account_id = ? AND bank_id_only = 1 ORDER BY id', accountId)
  for (let i = 0; i < known.length; i += MOVE_LIMIT) sendAsDeleted(member, ctxOf, { ids: known.slice(i, i + MOVE_LIMIT), to: home.ledger.id, actor })
  let moved = 0
  let sentAsDeleted = 0
  let recurringItems = 0
  let transfers = 0
  let waiting = 0
  // By its two records: a link whose records move in two chunks is one link.
  const links = new Set<string>()
  const recurringItemsMoved: MoveResult['recurringItems'] = []
  let recategorized = 0
  const recategorizedFrom = new Set<string>()
  const matched: MoveResult['matched'] = { refunds: 0, transfers: 0, payments: 0, cleared: 0 }
  const deferred: number[] = []
  /** What a move of its rows kept and changed, added to the report: the live rows' moves and the trash's alike. */
  const tally = (result: MoveResult) => {
    transfers += result.transfers.length
    for (const l of result.links) links.add(`${l.moneyIn}:${l.moneyOut}`)
    waiting += result.dropped.waiting.length
    recategorized += result.recategorized
    for (const name of result.recategorizedFrom) recategorizedFrom.add(name)
    for (const k of ['refunds', 'transfers', 'payments', 'cleared'] as const) matched[k] += result.matched[k]
  }
  const kept = rows === 'keep' ? keepOnOwnAccount(home, member, ctxOf, account, actor) : null
  if (kept) {
    moved = kept.moved
    sentAsDeleted = kept.sentAsDeleted
    recurringItems = kept.recurringItems
    deferred.push(...kept.deferred)
  } else {
    for (const ids of moveChunks(member, accountId)) {
      const result = moveTransactions(member, ctxOf, { ids, to: home.ledger.id, defer: true, plain: !opts.move, account: accountId }, actor)
      moved += result.moved
      tally(result)
      recurringItemsMoved.push(...result.recurringItems)
      deferred.push(...result.deferred!)
    }
    // Its rows in the trash go as they are, still deleted, each keeping what a restore brings back.
    const gone = member.q.column<number>('SELECT id FROM transactions WHERE ledger_id = @ledger AND account_id = ? AND deleted_at IS NOT NULL ORDER BY id', accountId)
    for (let i = 0; i < gone.length; i += MOVE_LIMIT) {
      const result = moveTransactions(member, ctxOf, { ids: gone.slice(i, i + MOVE_LIMIT), to: home.ledger.id, trash: true }, actor)
      sentAsDeleted += result.moved
      tally(result)
    }
    recurringItems = member.q.run('UPDATE recurring_items SET account_id = NULL WHERE ledger_id = @ledger AND account_id = ?', accountId).changes
    // Transfers still waiting for a row on the account wait for nothing here now: this ledger can't name it. The ones
    // with their other side are across ledgers by now, and name no account.
    waiting += member.q.run('UPDATE transactions SET transfer_account_id = NULL WHERE ledger_id = @ledger AND transfer_account_id = ?', accountId).changes
  }

  // 3. Its imports.
  const importBatches = member.q.run('DELETE FROM import_batches WHERE ledger_id = @ledger AND account_id = ?', accountId).changes

  // 4. Its member row, and its institution.
  const institutionId = member.q.pluck<number>('SELECT institution_id FROM ledger_accounts WHERE ledger_id = @ledger AND id = ?', accountId)!
  const { changes } = member.q.run('DELETE FROM account_ledgers WHERE ledger_id = @ledger AND account_id = ?', accountId)
  if (changes !== 1) throw new Error(`Expected to remove one member row of account ${accountId}, removed ${changes}`)

  // 5. The recorded balances.
  const rebalanced = kept ? rebalance(home, accountId, kept) : 0

  const ownAccount = kept ? { ...kept.account, balanceMinor: getAccount(member, kept.account.id).balanceMinor } : null
  const left: Left = {
    ledger: named(leaving),
    rows,
    moved,
    sentAsDeleted,
    kept: kept?.kept ?? 0,
    account: ownAccount,
    recurringItems,
    recurringItemsMoved,
    transfers,
    links: links.size,
    recategorized,
    recategorizedFrom: [...recategorizedFrom].sort(),
    matched,
    waiting,
    importBatches,
    splits,
  }
  // Each ledger's log has the amount of a payment it holds itself, never of one another ledger holds.
  const splitsFor = (ledger: { slug: string }) => splits.map(({ paymentMinor, ...s }) => (s.holder.slug === ledger.slug ? { ...s, paymentMinor } : s))
  const after = (ledger: { slug: string }) => ({
    rows,
    ...(splits.length ? { splits: splitsFor(ledger) } : {}),
    moved,
    sentAsDeleted,
    recurringItems,
    ...(transfers ? { transfersKept: transfers } : {}),
    ...(links.size ? { linksKept: links.size } : {}),
    importBatches,
    ...(openingBase === null ? {} : { openingBaseMinor: openingBase }),
    ...(kept && ownAccount
      ? { kept: kept.kept, account: ownAccount, reports: kept.reports, recordedBalances: rebalanced, balanceToday: { date: today(home), balanceMinor: kept.totalToday } }
      : {}),
  })
  const keeps = ownAccount ? `, which keeps its ${count(kept!.kept, 'transaction')} on an account of its own` : ''
  recordActivity(home, actor, {
    action: 'stop_sharing',
    entity: 'account',
    entityId: accountId,
    summary: `Stopped sharing ${account.name} with ${member.ledger.name}${keeps}`,
    before: { ledger: member.ledger.slug },
    after: after(home.ledger),
  })
  recordActivity(member, actor, {
    action: 'stop_sharing',
    entity: 'account',
    entityId: accountId,
    summary: `${home.ledger.name} stopped sharing ${account.name} with this ledger${ownAccount ? `. Its transactions here are on ${ownAccount.name}, an account of this ledger’s own` : ''}`,
    before: { home: home.ledger.slug },
    after: after(member.ledger),
  })
  const removed = kept ? null : removeIfEmpty(member, institutionId)
  if (removed) {
    recordActivity(member, actor, {
      action: 'delete',
      entity: 'institution',
      entityId: removed.id,
      summary: `Removed the institution ${removed.name}, which had no accounts left`,
      before: removed,
    })
  }
  return { left, openingBase, deferred }
}

/** What the sentences about an account's balance need of it. */
type Worded = { name: string; type: AccountType; currency: string }

/**
 * A balance on an account in words, the way its page shows it: what's owed on a credit card or a
 * loan ("$200.00 owed", or "$5.00 in credit"), and the balance itself on any other account.
 */
export function balanceWords(minor: number, a: Pick<Worded, 'type' | 'currency'>): string {
  if (!accountTypeInfo(a.type).liability) return formatMoney(minor, a.currency)
  const owed = statementBalance(minor, a.type)
  return owed < 0 ? `${formatMoney(0 - owed, a.currency)} in credit` : `${formatMoney(owed, a.currency)} owed`
}

/**
 * How far a balance moves, by its direction: "$200.00 more" or "$50.00 less" owed, "up by $200.00"
 * or "down by $50.00" otherwise. A step on top of one already said is `another` ("another $200.00
 * more", "up by another $200.00"), so it isn't read as the whole change.
 */
export function stepWords(minor: number, a: Pick<Worded, 'type' | 'currency'>, another = false): string {
  const money = `${another ? 'another ' : ''}${formatMoney(Math.abs(minor), a.currency)}`
  if (accountTypeInfo(a.type).liability) return `${money} ${minor < 0 ? 'more' : 'less'}`
  return `${minor > 0 ? 'up' : 'down'} by ${money}`
}

/**
 * A change to a ledger's balance on an account, by its direction: "Personal owes $200.00 more on
 * Visa" for a credit card or a loan, "Personal’s balance on Savings goes up by $200.00" otherwise.
 */
export function changeWords(who: string, minor: number, a: Worded, done = false): string {
  if (accountTypeInfo(a.type).liability) return `${who} owes ${stepWords(minor, a)} on ${a.name}`
  return `${who}’s balance on ${a.name} ${done ? 'went' : 'goes'} ${stepWords(minor, a)}`
}

/**
 * What happened to a split payment a ledger that left took part in, in words. The amount of a
 * payment another ledger holds is left out: the words are kept in the leaving ledger's activity
 * (an erase's `changes`), where only its own rows' amounts belong.
 */
export function splitNotice(leaving: LedgerName, s: LeftSplit): string {
  const money = (minor: number) => formatMoney(minor, s.currency)
  switch (s.done) {
    case 'detachedSplit':
      return `The split of ${leaving.name}’s ${money(s.paymentMinor)} payment on ${s.date} ends. Each share of it is an ordinary transaction where it is, and no balance changes.`
    case 'droppedShare':
      return `${leaving.name}’s share of ${money(s.amountMinor)} of ${s.holder.name}’s payment on ${s.date} goes back to ${s.holder.name}.`
    case 'detachedShare':
      return `${leaving.name}’s share of ${money(s.amountMinor)} of ${s.holder.name}’s payment on ${s.date} is an ordinary transaction now, and so is what ${s.holder.name} gave for it. No balance changes.`
  }
}

/**
 * What a ledger that leaves must be told about its transactions on the account: nothing when it
 * holds none (deleted ones count, rows kept only for their bank ids don't), else `rows` must say. A
 * 400 when it doesn't.
 */
function rowsChoiceFor(ctx: AppContext, account: Account, leaving: AccountLedger, choice: string | undefined): RowsChoice | null {
  const has = ctx.accountWide.holdings(account.id, leaving.ledgerId)
  if (!has.transactions && !has.deletedTransactions) return null
  if (choice === undefined) {
    const n = has.transactions || has.deletedTransactions
    const what = count(n, has.transactions ? 'transaction' : 'deleted transaction')
    const [go, stay] = n === 1 ? ['goes', 'stays'] : ['go', 'stay']
    badRequest(`Say whether ${leaving.name}’s ${what} ${go} home or ${stay} in ${leaving.name}.`)
  }
  if (choice !== 'home' && choice !== 'keep') badRequest(`Say “home” or “keep” for ${leaving.name}’s transactions.`)
  return choice
}

export interface SharingInput {
  /** Every ledger that will have the account, by slug, the home included. */
  ledgers: string[]
  /** The home's slug: the current home when left out. It must be in `ledgers`. */
  home?: string
  /** For each ledger taken out that holds transactions on the account, by slug: where they go. */
  rows?: Record<string, string>
}

/** What a sharing change did, or would do in a dry run. */
export interface SharingChange {
  dryRun: boolean
  /** The sharing afterwards, as the home (the new one, after a home change) has it. */
  sharing: AccountSharing
  added: LedgerName[]
  home: { from: LedgerName; to: LedgerName } | null
  removed: Left[]
  /**
   * The opening balance going to the home, because the ledger that had it left. `baseMinor` is what
   * the opening balance and recorded balances alone add to the home's part today, before the leaving
   * ledger's rows come home: not the whole change in its part, which `parts` has.
   */
  opening: { from: LedgerName; to: LedgerName; baseMinor: number } | null
  /** Each ledger's part today, by slug, before and after (a ledger that left has none after, and one the caller can't use has neither). */
  parts: { before: Record<string, number>; after: Record<string, number> }
  /** What to tell the owner about it, in words. */
  notices: string[]
}

/**
 * Changes how an account of this ledger (its home) is shared, in one transaction: `ledgers` is every
 * ledger that will have it, the home included, and `home` the one that will be its home (the current
 * one when left out). A list with only the home ends the sharing. A list with one ledger that isn't
 * the home moves the account there, whatever its type: it is added, becomes the home, and every
 * ledger that had the account leaves. Any other list that adds a ledger needs a credit card. In this order:
 * 1. Ledgers added (addLedger).
 * 2. The home change (swapHome), when `home` names another ledger.
 * 3. Ledgers taken out (leave), through the home's context, the new one after a change. A ledger that
 *    holds transactions on it must be told where they go in `rows` (a 400 otherwise): "home" sends
 *    them to the home, and "keep" keeps them in that ledger, on a new manual account of its own, its
 *    pending ones with a bank id aside (they go home). Either way its split payments are let go of
 *    first (letSplitsGo), which changes the part of no ledger but the home's and its own. The
 *    account's total is then the whole bank balance again, recorded as its balance today, so what
 *    that ledger kept is in both ledgers until someone records how it was settled. The notices say so.
 * Refused: under a member (409), while the home ledger is archived, a ledger that doesn't exist, the
 * current home left out without naming a new one, a home not in the list (400), and what each step
 * refuses. A caller limited to some ledgers (`usable`, null for every ledger) must be allowed in the
 * home and in every ledger added or made the home, and, when a ledger is taken out, in every ledger
 * that has the account, since letting a split go can write in any of them: 403 otherwise. What it
 * answers of a ledger the caller can't use is its name only (getSharing, and no part). A dry run works it all out and reports it (the counts, each ledger's part before and
 * after, what the opening balance going to the home brings it, what happens to each split payment a
 * leaving ledger took part in, and with "keep" what's kept, what goes home and the new account's
 * balance), then changes nothing. After the commit, and not in a dry run, AI categorizes in the
 * home what came to it uncategorized (when AI is on).
 */
export function setSharing(
  homeCtx: AppContext,
  ctxOf: CtxOf,
  accountId: number,
  input: SharingInput,
  opts: { dryRun?: boolean; actor: ActivityActor; usable: UsableLedgers },
): SharingChange {
  const { account, ledgers, home } = inHome(homeCtx, accountId)
  const usable = opts.usable
  const cant = (message: string): never => {
    throw new HTTPException(403, { message })
  }
  if (usable && !usable.includes(home.ledgerId)) cant(`This key can’t use ${home.name}, so it can’t change how ${account.name} is shared.`)
  if (ledgerArchived(homeCtx, home.ledgerId)) badRequest(`${home.name} is archived. Restore it before changing how ${account.name} is shared.`)
  const wanted = [...new Map(input.ledgers.map((slug) => ledgerNamed(homeCtx, account, ledgers, slug, usable)).map((l) => [l.id, l])).values()]
  if (!wanted.length) badRequest(`List the ledgers that will have ${account.name}, its home included.`)
  if (input.home === undefined && !wanted.some((l) => l.id === home.ledgerId)) {
    badRequest(`${home.name} is ${account.name}’s home. Keep it in the list, or name the new home.`)
  }
  const newHome = input.home === undefined ? { id: home.ledgerId, slug: home.slug, name: home.name } : ledgerNamed(homeCtx, account, ledgers, input.home, usable)
  if (!wanted.some((l) => l.id === newHome.id)) badRequest(`${newHome.name} isn’t in the list, so it can’t be ${account.name}’s home.`)
  if (usable && !usable.includes(newHome.id)) cant(`This key can’t use ${newHome.name}, so it can’t make it ${account.name}’s home.`)
  const adds = wanted.filter((l) => !ledgers.some((m) => m.ledgerId === l.id))
  const leaving = ledgers.filter((m) => !wanted.some((l) => l.id === m.ledgerId))
  // Before anything is said of a leaving ledger's transactions: how many it has isn't this key's to know.
  if (usable && leaving.length && ![...ledgers.map((l) => l.ledgerId), ...adds.map((l) => l.id)].every((id) => usable.includes(id))) {
    cant(`This key can’t use every ledger that has ${account.name}, so it can’t stop sharing it with ${leaving[0]!.name}. Do it in the app.`)
  }
  const removes = leaving.map((m) => ({ ledger: m, rows: rowsChoiceFor(homeCtx, account, m, input.rows?.[m.slug]) }))

  // A move: the account ends in one ledger, another than its home, so it is never left shared.
  const move = wanted.length === 1 && newHome.id !== home.ledgerId
  const before = partsToday(homeCtx, accountId, usable)
  const homeAfter = newHome.id === home.ledgerId ? homeCtx : ctxOf(newHome.id)
  let report: SharingChange
  const deferred: number[] = []
  const run = () => {
    for (const l of adds) addLedger(homeCtx, ctxOf, account, home, l.id, opts.actor, move)
    const changed = newHome.id === home.ledgerId ? null : swapHome(homeCtx, ctxOf, account, newHome.id, opts.actor)
    const removed: Left[] = []
    let opening: SharingChange['opening'] = null
    for (const r of removes) {
      const out = leave(homeAfter, ctxOf, account, r.ledger.ledgerId, r.rows, opts.actor, { move, usable })
      removed.push(out.left)
      deferred.push(...out.deferred)
      if (out.openingBase !== null) opening = { from: named(r.ledger), to: named(newHome), baseMinor: out.openingBase }
    }

    const sharing = getSharing(homeAfter, accountId, usable)
    const notices: string[] = []
    if (changed) {
      const kept = sharing.opening.slug === newHome.slug ? '' : ` ${sharing.opening.name} keeps ${account.name}’s opening balance, and differences with the bank still land in ${sharing.opening.name}.`
      notices.push(`${newHome.name} is the home from now on.${kept}`)
    }
    if (opening) {
      notices.push(
        `${account.name}’s opening balance and recorded balances move to ${opening.to.name}: ${balanceWords(opening.baseMinor, account)} of its balance today, and earlier balances shift too.`,
      )
    }
    for (const l of removed) {
      for (const sp of l.splits) notices.push(splitNotice(l.ledger, sp))
      if (l.waiting) {
        const one = l.waiting === 1
        notices.push(
          `${count(l.waiting, 'transfer')} in ${l.ledger.name} ${one ? 'was' : 'were'} waiting for ${one ? 'its' : 'their'} other side and no longer ${one ? 'waits' : 'wait'}: the account ${one ? 'it' : 'they'} named and the record are no longer in one ledger. ${one ? 'It keeps its' : 'They keep their'} transfer category.`,
        )
      }
      for (const i of l.recurringItemsMoved) {
        if (!i.left) continue
        const [stay, go] = [`the ${count(i.left, 'payment')} that ${i.left === 1 ? 'stays' : 'stay'} there`, count(i.payments, 'payment')]
        notices.push(
          i.staysActive
            ? `The recurring item ${i.item} stays active in ${l.ledger.name} with ${stay}, and ${homeAfter.ledger.name} has it too, ended, with the ${go} that ${i.payments === 1 ? 'moves' : 'move'}.`
            : `The recurring item ${i.item} goes to ${homeAfter.ledger.name} with ${go}, and also stays in ${l.ledger.name}, ended, with ${stay}.`,
        )
      }
      if (!l.account) continue
      if (l.moved) {
        const go = l.moved === 1 ? 'goes' : 'go'
        notices.push(`${count(l.moved, 'pending transaction')} ${go} to ${homeAfter.ledger.name}, because the bank will post ${l.moved === 1 ? 'it' : 'them'} again.`)
      }
      // Unlinked, there's no bank balance to speak of: the total just doesn't go down by what was kept.
      const total = account.bank ? `${account.name}’s total is the whole bank balance again` : `${account.name}’s total doesn’t go down by it`
      notices.push(
        `${l.ledger.name}’s new account keeps its balance of ${balanceWords(l.account.balanceMinor, account)}, and ${total}, so that amount is also in ${sharing.opening.name} until you record how it was settled.`,
      )
    }
    report = {
      dryRun: !!opts.dryRun,
      sharing,
      added: adds.map(named),
      home: changed,
      removed,
      opening,
      parts: { before, after: partsToday(homeAfter, accountId, usable) },
      notices,
    }
    if (opts.dryRun) throw ROLL_BACK
  }

  try {
    homeCtx.q.transaction(run)
  } catch (err) {
    if (err !== ROLL_BACK) throw err
  }
  if (!opts.dryRun && deferred.length && aiEnabled(homeAfter)) void categorizeUncategorized(homeAfter, { ids: [...new Set(deferred)] })
  return report!
}

/**
 * Stops sharing an account of this ledger (its home) with another ledger (setSharing with every
 * ledger but that one). A ledger that holds transactions on it must be told where they go (`rows`):
 * "home" moves them to the home. Activity in both ledgers. The API and MCP stop sharing through
 * setSharing.
 */
export function removeMember(
  ctx: AppContext,
  ctxOf: CtxOf,
  accountId: number,
  ledgerId: string,
  actor: ActivityActor,
  opts: { rows?: RowsChoice; dryRun?: boolean; usable?: UsableLedgers } = {},
): AccountSharing {
  const { account, ledgers, home } = inHome(ctx, accountId)
  if (ledgerId === home.ledgerId) badRequest(`${home.name} is ${account.name}’s home, so it keeps the account.`)
  const leaving = ledgers.find((l) => l.ledgerId === ledgerId)
  if (!leaving) badRequest(`${account.name} isn’t shared with that ledger.`)
  const input: SharingInput = { ledgers: ledgers.filter((l) => l !== leaving).map((l) => l.slug), ...(opts.rows ? { rows: { [leaving.slug]: opts.rows } } : {}) }
  return setSharing(ctx, ctxOf, accountId, input, { dryRun: opts.dryRun, actor, usable: opts.usable ?? null }).sharing
}
