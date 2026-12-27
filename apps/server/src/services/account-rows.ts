import { createHash } from 'node:crypto'
import type { AccountType, ISODate, LinkKind } from '@chipmunk/shared'
import type { SQLite } from '../db/client'
import { changeHome, crossLedgerReferences, moveRows, writeLinks, type LinksWrite, type MovedCategory } from '../db/move-rows'
import { allLedgers, type UnscopedQuery } from '../db/scope'
import type { AppContext } from './context'

/**
 * Reads of one account in every ledger that has it (by account_id, not by ledger): a shared
 * account's rows are held by its home and by the ledgers it's shared with. Everything that reads an
 * account across ledgers is here, under one reason in db/unscoped-sites.ts, and goes through
 * `everyLedger`, the module's one unscoped call. What leaves is sums, counts and names, and the
 * account's rows, each with the ledger that holds it, for a few users only. The bank code: sync
 * matches against them and writes each row through its holder's context (bankRows, bankIds,
 * holder), and a switch pairs them the same way (switchRows), its review showing them only to a
 * caller allowed in every ledger that has the account. A CSV import's duplicate check
 * (importedRows), whose preview names no other ledger's row. And the all-ledgers list
 * (accountTransactions, sumAfter), which reads only the rows of the ledgers its caller may use
 * (`usable`), so no row and no sum of another ledger reaches it: beside each row it shows its
 * category by name and colour, its tags by name, and a transfer's other account by id and name with
 * the ledger of its other side, and the record in full comes from the row's own ledger's context
 * (transactions.ts). Other than that list and the
 * switch's review, those never reach a response. Deleting a split-off account (splitOffHistory,
 * for accounts.ts), which leaves the account it was split off from the bank ids it must keep knowing.
 * And a split payment's rows in every ledger (splitRows, for splits.ts), which it writes each through
 * its holder's context: a split's shares reach a response only as ledger names and amounts (splitShares),
 * to any caller that may use the ledger that holds the payment, whichever ledgers have the shares.
 *
 * The reads a bank or a CSV matches against also cover the rows a ledger kept when it stopped
 * sharing the account: the rows of the accounts split off from it, at any depth (each names the one
 * it was split off from in accounts.split_from_id), that were the account's before they left it,
 * marked `frozen` (FROZEN). They still carry the bank's ids, so the account's sync and imports know
 * them and never add them again, and never change them either. Sums never count them.
 *
 * Those reads leave out split rows (NOT_SPLIT): the pieces of a card payment split between the
 * ledgers. They carry no bank id, and to a bank or a CSV each would look like a payment or a
 * purchase of its own. Sums count them, since they're in each ledger's part.
 *
 * A service reaches these through ctx.accountWide: the reads bound to the connection once
 * (accountReadsOn), shared by every context. To add a read, add a function to READS: it takes the
 * unscoped handle first, and is bound like the others. Beside them are the two writes that span two
 * ledgers, a move's UPDATE (moveRows in db/move-rows.ts) and a home change's statements (changeHome
 * there), each in its own two-ledger scope, not with every ledger in scope. Those are bound to the
 * context's own ledger (accountWideOf): it is the ledger the rows move from, or the home that
 * changes, and the other ledger is a context its caller got from ctxOf.
 */

/** A ledger that has the account: its home, or one it's shared with. */
export interface AccountLedger {
  ledgerId: string
  slug: string
  name: string
  /** The ledger itself is archived. */
  archived: boolean
  isHome: boolean
  /** Its part carries the opening balance and the recorded balances. */
  isOpening: boolean
}

/** Where a record is, as a transfer's other side in another ledger is read (otherSides). */
export interface OtherSide {
  id: number
  ledgerId: string
  /** Its ledger's slug and name. */
  slug: string
  name: string
  accountId: number
  accountName: string
  accountType: string
  /** The record it names as its other side. */
  pairId: number | null
  deleted: boolean
}

/** A refund or payback link with where its two records are, as `links` reads it. */
export interface LinkHeld {
  id: number
  kind: LinkKind
  amountMinor: number
  /** The money in, and the purchase or bill it pays back (`out`): each one's id, ledger and whether it's deleted. */
  in: { id: number; ledgerId: string; slug: string; name: string; deleted: boolean }
  out: { id: number; ledgerId: string; slug: string; name: string; deleted: boolean }
}

/** What one ledger holds on the account: its live rows, counted and summed. */
export interface Held {
  ledgerId: string
  count: number
  totalMinor: number
  /** The part of totalMinor dated on or before `split` (all of it without one). */
  onOrBeforeMinor: number
  /** The part of totalMinor dated after `split` (0 without one). */
  afterMinor: number
}

/** The account's own facts, the same in every ledger that has it. */
export interface AccountFacts {
  id: number
  name: string
  type: AccountType
  currency: string
  notes: string | null
  homeLedgerId: string
  openingLedgerId: string
  openingBalanceMinor: number
  openingDate: ISODate | null
  /** The latest recorded balance (on or before `asOf` when given), or null when there's none. */
  recorded: { date: ISODate; balanceMinor: number } | null
}

/** Everything a ledger still has of the account, deleted rows included: what keeps it from leaving. */
export interface Holdings {
  transactions: number
  /** The ones a person or the bank deleted, not the rows kept only for their bank ids. */
  deletedTransactions: number
  /** Rows kept only for their bank ids (bank_id_only): the account's, which go to its home when the ledger leaves. */
  bankIdRows: number
  recurringItems: number
  importBatches: number
}

/**
 * A row of the account as bank sync matches it, in whichever ledger holds it (deleted ones too).
 * For the bank code only: it never reaches a response.
 */
export interface BankRow {
  id: number
  /** The ledger that holds it: the one its writes go through. */
  ledgerId: string
  date: ISODate
  amount: number
  payee: string
  payeeKey: string
  status: 'cleared' | 'pending'
  origin: 'manual' | 'import' | 'sync'
  externalId: string | null
  /** You corrected its amount or date: the bank's don't replace them, and it isn't removed. */
  correctedAt: string | null
  deletedAt: string | null
  /** When a sync deleted it because the bank no longer has it. Null when a person deleted it, or it's live. */
  removedAt: string | null
  transferPairId: number | null
  /** The account its transfer names, when it names one. */
  transferAccountId: number | null
  /** A split-off account's row, kept by a ledger that stopped sharing the account: known by its bank id, never changed. */
  frozen: boolean
  /** It's a payment split between the ledgers (its split rows name it): its split follows what the bank changes. */
  splitPayment: boolean
  /** It's deleted and kept only so the account keeps knowing its bank id (bank_id_only): it stays deleted, whatever the bank sends. */
  bankIdOnly: boolean
}

/** Which row of the account has a bank id, wherever it's held. For the bank code and findByExternalId only. */
export interface BankIdHolder {
  id: number
  ledgerId: string
  deleted: boolean
  /** It's on a split-off account (FROZEN), not on this one. */
  frozen: boolean
}

/**
 * A row of the account as a CSV import's duplicate check sees it, in whichever ledger holds it. For
 * import.ts only: a preview names the row only when the importing ledger holds it.
 */
export interface ImportedRow {
  id: number
  ledgerId: string
  date: ISODate
  amount: number
  payeeKey: string
  externalId: string | null
  deleted: boolean
  /** It's on a split-off account (FROZEN): a duplicate all the same. */
  frozen: boolean
}

/**
 * A row of the account as a bank switch pairs it, in whichever ledger holds it (deleted ones too).
 * For the switch only: its review shows another ledger's rows only to a caller allowed in every
 * ledger that has the account.
 */
export interface SwitchRow {
  id: number
  /** The ledger that holds it: the one its writes go through. */
  ledgerId: string
  date: ISODate
  amountMinor: number
  name: string | null
  payee: string
  payeeKey: string
  origin: 'manual' | 'import' | 'sync'
  externalId: string | null
  deletedAt: string | null
  /**
   * The split-off account it's on, by name, when it's a frozen row (FROZEN): a switch only gives it
   * the new bank id. Null for the account's own.
   */
  splitOff: string | null
  /** It's a payment split between the ledgers: a switch can pair it, and not delete it. */
  splitPayment: boolean
}

/** An account split off from this one, when a ledger stopped sharing it and kept its rows: in that ledger. */
export interface SplitOff {
  id: number
  name: string
  ledgerId: string
}

/**
 * A row with a bank id that a split-off account (or one split off from it in turn) kept, as the
 * account it was split off from must still know it once the split-off account goes. For accounts.ts only.
 */
export interface SplitOffHistoryRow {
  date: ISODate
  datetime: string | null
  amountMinor: number
  currency: string
  payee: string
  payeeKey: string
  status: 'cleared' | 'pending'
  origin: 'manual' | 'import' | 'sync'
  externalId: string
  deletedAt: string | null
  createdAt: string
}

/** A split row of a payment (transactions.split_of), in whichever ledger holds it. For splits.ts only. */
export interface SplitRowHeld {
  id: number
  /** The ledger that holds it: the one its writes go through. */
  ledgerId: string
  amountMinor: number
}

/** A split row of a payment as anyone may see it: the ledger that holds it and its amount, and the ledger that holds the payment. */
export interface SplitShare {
  paymentId: number
  /** The payment's amount. */
  paymentMinor: number
  holder: { ledgerId: string; slug: string; name: string }
  ledgerId: string
  slug: string
  name: string
  amountMinor: number
}

/**
 * A row of a shared account as the all-ledgers list shows it, in whichever ledger holds it: its
 * category by name and colour (and whether it's split into categories, not how), its tags by name,
 * and a transfer's other side by id and the account it names. No ids of its category, tags, links or
 * recurring item there. For listAccountTransactions only.
 */
export interface AccountTransactionRow {
  id: number
  ledgerId: string
  ledgerSlug: string
  ledgerName: string
  date: ISODate
  datetime: string | null
  amountMinor: number
  transferFeeMinor: number
  transferDiscountMinor: number
  /** A transfer's other account, in the row's own ledger: its other side's, or the one it names. */
  otherAccountId: number | null
  currency: string
  payee: string
  /** Its own name, or its recurring item's when it's a payment of one with a name. */
  name: string | null
  category: string | null
  /** Its category's group's colour there. */
  categoryColor: string | null
  /** Its tags' names there, as a JSON array in name order. */
  tags: string
  /** Its transfer's other side (read where it is with otherSides), and the account it names while it waits, by id and name. */
  transferPairId: number | null
  transferAccountId: number | null
  transferAccountName: string | null
  /** It's split into categories there: `category` is its largest part's. */
  splitByCategory: number
  notes: string | null
  status: 'cleared' | 'pending'
  origin: 'manual' | 'import' | 'sync'
  /** Its place in the list, as a register's (the paging cursor). */
  sortKey: string
}

/**
 * The accounts split off from @accountId, at any depth, as `split_offs`: each split-off account
 * names the one it was split off from (split_from_id), so this walks down from the account. Each
 * comes with `bound`, when the account directly below @accountId on its way down was made: the
 * moment its rows left @accountId. A query that reads MATCHED starts with it.
 */
const SPLIT_OFFS = `WITH RECURSIVE split_offs(id, bound) AS (
    SELECT s.id, s.created_at FROM accounts s WHERE s.split_from_id = @accountId
    UNION SELECT s.id, b.bound FROM accounts s JOIN split_offs b ON s.split_from_id = b.id)`

/**
 * The rows a bank or a CSV matches against, as `t`: the account's own (named @accountId), and the
 * frozen ones, which were the account's before they went to an account split off from it
 * (SPLIT_OFFS). A split-off account takes the leaving ledger's rows in the transaction that makes
 * it, so those were created before it was. Rows added to it later, or to one split off from it in
 * turn, aren't the account's history: they're bounded by when the first split-off account below
 * @accountId on their way was made.
 */
const MATCHED = `(t.account_id = @accountId
  OR EXISTS (SELECT 1 FROM split_offs b WHERE b.id = t.account_id AND t.created_at <= b.bound))`

/** `t` isn't a split row (the piece of a split payment a ledger has): what a bank or a CSV matches against. */
const NOT_SPLIT = 't.split_of IS NULL'

/** Whether `t` is a payment split between the ledgers (1): its split rows name it. */
const SPLIT_PAYMENT = '(EXISTS (SELECT 1 FROM transactions g WHERE g.split_of = t.id AND g.account_id = t.account_id))'

/** Of MATCHED, whether `t` is a frozen row (1) or the account's own (0). */
const FROZEN = '(t.account_id <> @accountId)'

/**
 * A shared account's place for each row in its all-ledgers list, as one string (the register's,
 * transactions.ts): its date; then, that day, the ones without a time of day that come first (money
 * in on a bank account, money out on a credit card), then ones with a time in time order, then the
 * rest without one; then the order they were added. A pending one comes after every posted one (a
 * "p" before its date), so it's on top of the list.
 */
const SORT_KEY = `(CASE WHEN t.status = 'pending' THEN 'p' ELSE '' END || t.date || '|' || CASE WHEN t.datetime IS NOT NULL THEN 1 WHEN (CASE WHEN a.type = 'credit' THEN t.amount_minor > 0 ELSE t.amount_minor < 0 END) THEN 2 ELSE 0 END
  || '|' || coalesce(t.datetime, '') || '|' || printf('%012d', t.id))`

/** `x` is a row of a ledger the caller may use (@usable: their ids as a JSON array, or NULL for every ledger). */
const USABLE = (x: string) => `(@usable IS NULL OR ${x}.ledger_id IN (SELECT value FROM json_each(@usable)))`

/**
 * `t` is listed in the all-ledgers list: a row of a ledger the caller may use (USABLE) that isn't a
 * split row. A caller limited to some ledgers also gets a split row whose payment is in a ledger it
 * can't use: with no payment to stand beside, it is listed as the row its ledger holds.
 */
const LISTED = `(${USABLE('t')} AND (t.split_of IS NULL
  OR (@usable IS NOT NULL AND NOT EXISTS (SELECT 1 FROM transactions p WHERE p.id = t.split_of AND ${USABLE('p')}))))`

/** The module's one unscoped call: every read in READS runs through it. */
function everyLedger<T>(sqlite: SQLite, fn: (db: UnscopedQuery) => T): T {
  return allLedgers(sqlite, 'one account in every ledger', fn)
}

const READS = {
  /** The ledgers that have the account, the home first, then the others in the ledgers' order. Empty for an account that isn't there. */
  ledgers(db: UnscopedQuery, accountId: number): AccountLedger[] {
    return db
      .all<{ ledgerId: string; slug: string; name: string; archived: number; isHome: number; isOpening: number }>(
        `SELECT l.id AS ledgerId, l.slug, l.name, l.archived_at IS NOT NULL AS archived,
           a.ledger_id = l.id AS isHome, coalesce(a.opening_ledger_id, a.ledger_id) = l.id AS isOpening
         FROM accounts a
         JOIN ledgers l ON l.id = a.ledger_id OR l.id IN (SELECT m.ledger_id FROM account_ledgers m WHERE m.account_id = a.id)
         WHERE a.id = ?
         ORDER BY a.ledger_id = l.id DESC, l.sort, l.created_at`,
        accountId,
      )
      .map((r) => ({ ...r, archived: !!r.archived, isHome: !!r.isHome, isOpening: !!r.isOpening }))
  },

  /**
   * What each ledger that has the account holds on it, live rows only, one entry per ledger (in the
   * order of `ledgers`, with zeros for one that holds nothing). `to`: only rows dated on or before
   * it. `split`: each sum also split into rows dated on or before it and after it.
   */
  held(db: UnscopedQuery, accountId: number, opts: { to?: ISODate; split?: ISODate } = {}): Held[] {
    const sums = new Map(
      db
        .all<Held>(
          `SELECT t.ledger_id AS ledgerId, count(*) AS count, coalesce(sum(t.amount_minor), 0) AS totalMinor,
             coalesce(sum(CASE WHEN @split IS NULL OR t.date <= @split THEN t.amount_minor ELSE 0 END), 0) AS onOrBeforeMinor
           FROM transactions t
           WHERE t.account_id = @accountId AND t.deleted_at IS NULL AND (@to IS NULL OR t.date <= @to)
           GROUP BY t.ledger_id`,
          { accountId, to: opts.to ?? null, split: opts.split ?? null },
        )
        .map((r) => [r.ledgerId, r]),
    )
    return READS.ledgers(db, accountId).map(({ ledgerId }) => {
      const s = sums.get(ledgerId)
      const totalMinor = s?.totalMinor ?? 0
      const onOrBeforeMinor = s?.onOrBeforeMinor ?? 0
      return { ledgerId, count: s?.count ?? 0, totalMinor, onOrBeforeMinor, afterMinor: totalMinor - onOrBeforeMinor }
    })
  },

  /** The account's own facts, with its latest recorded balance (on or before `asOf` when given). Undefined when there's no such account. */
  account(db: UnscopedQuery, accountId: number, asOf?: ISODate): AccountFacts | undefined {
    const row = db.get<Omit<AccountFacts, 'recorded'>>(
      `SELECT a.id, a.name, a.type, a.currency, a.notes, a.ledger_id AS homeLedgerId, coalesce(a.opening_ledger_id, a.ledger_id) AS openingLedgerId,
         a.opening_balance_minor AS openingBalanceMinor, a.opening_date AS openingDate
       FROM accounts a WHERE a.id = ?`,
      accountId,
    )
    if (!row) return undefined
    const recorded = db.get<{ date: ISODate; balanceMinor: number }>(
      `SELECT s.date, s.balance_minor AS balanceMinor FROM balance_snapshots s
       WHERE s.account_id = @accountId AND (@asOf IS NULL OR s.date <= @asOf)
       ORDER BY s.date DESC, s.id DESC LIMIT 1`,
      { accountId, asOf: asOf ?? null },
    )
    return { ...row, recorded: recorded ?? null }
  },

  /** What a ledger has of the account, deleted transactions and rows kept only for their bank ids included. */
  holdings(db: UnscopedQuery, accountId: number, ledgerId: string): Holdings {
    return db.get<Holdings>(
      `SELECT (SELECT count(*) FROM transactions t WHERE t.account_id = @accountId AND t.ledger_id = @ledgerId AND t.deleted_at IS NULL) AS transactions,
         (SELECT count(*) FROM transactions t WHERE t.account_id = @accountId AND t.ledger_id = @ledgerId AND t.deleted_at IS NOT NULL AND t.bank_id_only = 0) AS deletedTransactions,
         (SELECT count(*) FROM transactions t WHERE t.account_id = @accountId AND t.ledger_id = @ledgerId AND t.bank_id_only = 1) AS bankIdRows,
         (SELECT count(*) FROM recurring_items r WHERE r.account_id = @accountId AND r.ledger_id = @ledgerId) AS recurringItems,
         (SELECT count(*) FROM import_batches b WHERE b.account_id = @accountId AND b.ledger_id = @ledgerId) AS importBatches`,
      { accountId, ledgerId },
    )!
  },

  /** Whether the account is shared: some other ledger than its home has it. */
  isShared(db: UnscopedQuery, accountId: number): boolean {
    return db.pluck('SELECT 1 FROM account_ledgers m WHERE m.account_id = ? LIMIT 1', accountId) !== undefined
  },

  /**
   * What refers across ledgers from or to the rows these ledgers hold, by what it is, with how
   * many: empty when nothing does (crossLedgerReferences). A move checks its two ledgers with it.
   */
  crossings(db: UnscopedQuery, ledgerIds: readonly string[]): Record<string, number> {
    return crossLedgerReferences(db, ledgerIds)
  },

  /** The shared accounts a ledger has, as their home or as a ledger they're shared with. */
  sharedAccounts(db: UnscopedQuery, ledgerId: string): number[] {
    return db.column<number>(
      `SELECT DISTINCT m.account_id FROM account_ledgers m JOIN accounts a ON a.id = m.account_id
       WHERE m.ledger_id = @ledgerId OR a.ledger_id = @ledgerId ORDER BY m.account_id`,
      { ledgerId },
    )
  },

  /**
   * The account's rows a sync can touch, in every ledger, deleted ones included: each with a bank
   * id, and each dated on or after `since` (what can be adopted, or matched to a bank's row under a
   * new id). And the frozen rows with a bank id (MATCHED), which a sync only knows. No split row
   * (NOT_SPLIT) or balance adjustment: a sync must not adopt one as the bank's. For the bank code only.
   */
  bankRows(db: UnscopedQuery, accountId: number, since: ISODate): BankRow[] {
    return db
      .all<Omit<BankRow, 'frozen' | 'splitPayment' | 'bankIdOnly'> & { frozen: number; splitPayment: number; bankIdOnly: number }>(
        `${SPLIT_OFFS}
         SELECT t.id, t.ledger_id AS ledgerId, t.date, t.amount_minor AS amount, t.payee, t.payee_key AS payeeKey, t.status, t.origin,
           t.external_id AS externalId, t.corrected_at AS correctedAt, t.deleted_at AS deletedAt, t.removed_at AS removedAt,
           t.transfer_pair_id AS transferPairId, t.transfer_account_id AS transferAccountId, ${FROZEN} AS frozen, ${SPLIT_PAYMENT} AS splitPayment, t.bank_id_only AS bankIdOnly
         FROM transactions t
         WHERE ${MATCHED} AND ${NOT_SPLIT} AND t.adjustment = 0 AND (t.external_id IS NOT NULL OR (t.account_id = @accountId AND t.date >= @since))
         ORDER BY t.id`,
        { accountId, since },
      )
      .map((r) => ({ ...r, frozen: !!r.frozen, splitPayment: !!r.splitPayment, bankIdOnly: !!r.bankIdOnly }))
  },

  /** The bank ids the account's rows carry, in every ledger, deleted ones and frozen ones (MATCHED) included. For the bank code only. */
  bankIds(db: UnscopedQuery, accountId: number): string[] {
    return db.column<string>(`${SPLIT_OFFS} SELECT t.external_id FROM transactions t WHERE ${MATCHED} AND t.external_id IS NOT NULL ORDER BY t.id`, { accountId })
  },

  /**
   * The row of the account that has this bank id, in whichever ledger holds it (deleted or not), or
   * undefined. A frozen row (MATCHED) counts, the account's own first. The account's own row is one
   * read of the unique index on the account and bank id. The frozen rows are read only when it has
   * none and the account has an account split off from it, from those accounts' rows, by the same
   * index (CROSS JOIN keeps SQLite from reading every row first): the bank code asks this once for
   * each payload a sync logs.
   */
  holder(db: UnscopedQuery, accountId: number, externalId: string): BankIdHolder | undefined {
    type Held = { id: number; ledgerId: string; deleted: number; frozen: number }
    const own = db.get<Held>(
      `SELECT t.id, t.ledger_id AS ledgerId, t.deleted_at IS NOT NULL AS deleted, 0 AS frozen FROM transactions t
       WHERE t.account_id = @accountId AND t.external_id = @externalId`,
      { accountId, externalId },
    )
    const row =
      own ??
      (db.pluck<number>('SELECT 1 FROM accounts WHERE split_from_id = ? LIMIT 1', accountId)
        ? db.get<Held>(
            `${SPLIT_OFFS}
             SELECT t.id, t.ledger_id AS ledgerId, t.deleted_at IS NOT NULL AS deleted, 1 AS frozen
             FROM split_offs b CROSS JOIN transactions t ON t.account_id = b.id AND t.external_id = @externalId
             WHERE t.created_at <= b.bound ORDER BY t.id LIMIT 1`,
            { accountId, externalId },
          )
        : undefined)
    return row ? { ...row, deleted: !!row.deleted, frozen: !!row.frozen } : undefined
  },

  /** The date of the account's oldest live row in any ledger, or null when it has none. */
  firstDate(db: UnscopedQuery, accountId: number): ISODate | null {
    return db.pluck<ISODate | null>('SELECT min(t.date) FROM transactions t WHERE t.account_id = ? AND t.deleted_at IS NULL', accountId) ?? null
  },

  /**
   * The date of the account's oldest pending row a sync would remove once the bank stops reporting it, in
   * any ledger, or null: from a bank, live, not corrected by hand, and dated on or after `since` (how
   * far back the bank can still be asked). For the bank code only.
   */
  oldestPending(db: UnscopedQuery, accountId: number, since: ISODate): ISODate | null {
    return (
      db.pluck<ISODate | null>(
        `SELECT min(t.date) FROM transactions t
         WHERE t.account_id = ? AND t.status = 'pending' AND t.origin = 'sync' AND t.external_id IS NOT NULL AND t.deleted_at IS NULL AND t.corrected_at IS NULL
           AND t.date >= ?`,
        accountId,
        since,
      ) ?? null
    )
  },

  /**
   * The account's rows a CSV import can duplicate, in every ledger, frozen ones too (MATCHED): each
   * with one of these bank ids (deleted ones too), and each live one dated from `from` to `to`. No
   * split row (NOT_SPLIT): a share has the payment's payee and would pass for the next one. No balance
   * adjustment: it is no record of the bank's. For import.ts only.
   */
  importedRows(db: UnscopedQuery, accountId: number, opts: { externalIds: readonly string[]; from: ISODate; to: ISODate }): ImportedRow[] {
    return db
      .all<Omit<ImportedRow, 'deleted' | 'frozen'> & { deleted: number; frozen: number }>(
        `${SPLIT_OFFS}
         SELECT t.id, t.ledger_id AS ledgerId, t.date, t.amount_minor AS amount, t.payee_key AS payeeKey, t.external_id AS externalId,
           t.deleted_at IS NOT NULL AS deleted, ${FROZEN} AS frozen
         FROM transactions t
         WHERE ${MATCHED} AND ${NOT_SPLIT} AND t.adjustment = 0
           AND (t.external_id IN (SELECT value FROM json_each(@externalIds)) OR (t.deleted_at IS NULL AND t.date BETWEEN @from AND @to))
         ORDER BY t.id`,
        { accountId, externalIds: JSON.stringify(opts.externalIds), from: opts.from, to: opts.to },
      )
      .map((r) => ({ ...r, deleted: !!r.deleted, frozen: !!r.frozen }))
  },

  /**
   * The payees of the account's purchases dated from `from` to `to`, in every ledger, frozen ones
   * too (MATCHED): its debits that aren't deleted or a transfer. Matching asks only whether a
   * merchant has any, so that money back from it isn't filed as a card payment, also when the
   * purchase went to an account of its own with a ledger that stopped sharing the account.
   */
  purchasePayees(db: UnscopedQuery, accountId: number, from: ISODate, to: ISODate): Array<{ payee: string; payeeKey: string }> {
    // No split row (NOT_SPLIT): what a payment's holder gave is a debit, and counted as a purchase
    // it would keep every later card payment from being filed as one.
    return db.all<{ payee: string; payeeKey: string }>(
      `${SPLIT_OFFS}
       SELECT DISTINCT t.payee, t.payee_key AS payeeKey FROM transactions t
       WHERE ${MATCHED} AND ${NOT_SPLIT} AND t.amount_minor < 0 AND t.deleted_at IS NULL AND t.transfer_pair_id IS NULL
         AND t.date BETWEEN @from AND @to
       ORDER BY t.payee_key, t.payee`,
      { accountId, from, to },
    )
  },

  /**
   * The account's rows dated on or after `from`, in every ledger, deleted ones and frozen ones
   * (MATCHED) too, and no split row (NOT_SPLIT) or balance adjustment: what a bank switch pairs. For the switch only.
   */
  switchRows(db: UnscopedQuery, accountId: number, from: ISODate): SwitchRow[] {
    return db
      .all<Omit<SwitchRow, 'splitPayment'> & { splitPayment: number }>(
        `${SPLIT_OFFS}
         SELECT t.id, t.ledger_id AS ledgerId, t.date, t.amount_minor AS amountMinor, t.name, t.payee, t.payee_key AS payeeKey, t.origin,
           t.external_id AS externalId, t.deleted_at AS deletedAt,
           CASE WHEN ${FROZEN} THEN (SELECT s.name FROM accounts s WHERE s.id = t.account_id) END AS splitOff, ${SPLIT_PAYMENT} AS splitPayment
         FROM transactions t
         WHERE ${MATCHED} AND ${NOT_SPLIT} AND t.adjustment = 0 AND t.date >= @from
         ORDER BY t.id`,
        { accountId, from },
      )
      .map((r) => ({ ...r, splitPayment: !!r.splitPayment }))
  },

  /**
   * A hash of the account's rows in every ledger, each with its ledger and account, deleted ones and
   * frozen ones (MATCHED) too, as switchRows has them: it changes when one is added, edited in a way
   * a switch's review shows, deleted or moved.
   */
  switchStamp(db: UnscopedQuery, accountId: number): string {
    const rows = db
      .all(
        `${SPLIT_OFFS}
         SELECT t.id, t.ledger_id, t.account_id, t.date, t.amount_minor, t.payee, t.name, t.external_id, t.deleted_at IS NOT NULL AS deleted
         FROM transactions t WHERE ${MATCHED} AND ${NOT_SPLIT} ORDER BY t.id`,
        { accountId },
      )
      .map((r) => Object.values(r as Record<string, unknown>))
    return createHash('sha1').update(JSON.stringify(rows)).digest('hex')
  },

  /**
   * The accounts split off from this one, at any depth (SPLIT_OFFS): one a ledger kept its rows on,
   * and one split off from that in turn. Each in the ledger that kept its rows, oldest first.
   */
  splitOffs(db: UnscopedQuery, accountId: number): SplitOff[] {
    return db.all<SplitOff>(
      `${SPLIT_OFFS} SELECT s.id, s.name, s.ledger_id AS ledgerId FROM accounts s WHERE s.id IN (SELECT id FROM split_offs) ORDER BY s.id`,
      { accountId },
    )
  },

  /**
   * The account a split-off account was split off from (split_from_id), by name, with its home: where
   * the bank ids of the split-off account's rows must stay known once it goes. Undefined when it
   * isn't split off from one, or that one is gone.
   */
  splitOffParent(db: UnscopedQuery, splitOffId: number): { id: number; name: string; homeLedgerId: string } | undefined {
    return db.get<{ id: number; name: string; homeLedgerId: string }>(
      'SELECT p.id, p.name, p.ledger_id AS homeLedgerId FROM accounts s JOIN accounts p ON p.id = s.split_from_id WHERE s.id = ?',
      splitOffId,
    )
  },

  /**
   * What a split-off account leaves the account it was split off from (split_from_id) when it goes:
   * that account and its home, or null when there's none (any more). And the rows with a bank id
   * that account matches through this one (MATCHED there): this one's and those of the accounts
   * split off from it in turn, created before it was made, deleted ones too, each bank id once, and
   * none the parent has a row with already. For accounts.ts's leaveSplitOffBankIds only.
   */
  splitOffHistory(db: UnscopedQuery, splitOffId: number): { parent: { id: number; homeLedgerId: string } | null; rows: SplitOffHistoryRow[] } {
    const parent = db.get<{ id: number; homeLedgerId: string }>(
      'SELECT p.id, p.ledger_id AS homeLedgerId FROM accounts s JOIN accounts p ON p.id = s.split_from_id WHERE s.id = ?',
      splitOffId,
    )
    if (!parent) return { parent: null, rows: [] }
    const rows = db.all<SplitOffHistoryRow>(
      `WITH RECURSIVE below(id) AS (SELECT @splitOffId UNION SELECT s.id FROM accounts s JOIN below b ON s.split_from_id = b.id)
       SELECT t.date, t.datetime, t.amount_minor AS amountMinor, t.currency, t.payee, t.payee_key AS payeeKey, t.status, t.origin,
         t.external_id AS externalId, t.deleted_at AS deletedAt, t.created_at AS createdAt
       FROM transactions t
       WHERE t.account_id IN (SELECT id FROM below) AND t.external_id IS NOT NULL
         AND t.created_at <= (SELECT a.created_at FROM accounts a WHERE a.id = @splitOffId)
         AND NOT EXISTS (SELECT 1 FROM transactions p WHERE p.account_id = @parentId AND p.external_id = t.external_id)
       ORDER BY t.id`,
      { splitOffId, parentId: parent.id },
    )
    const seen = new Set<string>()
    return { parent, rows: rows.filter((r) => !seen.has(r.externalId) && !!seen.add(r.externalId)) }
  },

  /**
   * A payment's split rows on the account (split_of), in every ledger, each with the ledger that
   * holds it, in id order. For splits.ts only, which writes each through its holder's context.
   */
  splitRows(db: UnscopedQuery, accountId: number, paymentId: number): SplitRowHeld[] {
    return db.all<SplitRowHeld>(
      `SELECT t.id, t.ledger_id AS ledgerId, t.amount_minor AS amountMinor FROM transactions t
       WHERE t.account_id = @accountId AND t.split_of = @paymentId ORDER BY t.id`,
      { accountId, paymentId },
    )
  },

  /**
   * The split rows of these payments, in every ledger, as anyone may see them: the ledger that holds
   * each and its amount, and the ledger that holds the payment and the payment's amount. Names and
   * amounts only. In the ledgers' order, the payment's holder first.
   */
  splitShares(db: UnscopedQuery, paymentIds: readonly number[]): SplitShare[] {
    return db
      .all<{
        paymentId: number
        paymentMinor: number
        holderId: string
        holderSlug: string
        holderName: string
        ledgerId: string
        slug: string
        name: string
        amountMinor: number
      }>(
        `SELECT t.split_of AS paymentId, p.amount_minor AS paymentMinor, h.id AS holderId, h.slug AS holderSlug, h.name AS holderName,
           l.id AS ledgerId, l.slug, l.name, t.amount_minor AS amountMinor
         FROM transactions t JOIN transactions p ON p.id = t.split_of AND p.account_id = t.account_id
           JOIN ledgers l ON l.id = t.ledger_id JOIN ledgers h ON h.id = p.ledger_id
         WHERE t.split_of IN (SELECT value FROM json_each(?))
         ORDER BY t.split_of, t.ledger_id <> p.ledger_id, l.sort, l.created_at`,
        JSON.stringify(paymentIds),
      )
      .map(({ holderId, holderSlug, holderName, ...r }) => ({ ...r, holder: { ledgerId: holderId, slug: holderSlug, name: holderName } }))
  },

  /**
   * One page of a shared account's rows in the ledgers the caller may use (`usable`, null for every
   * ledger), live ones only (not the frozen ones), newest first as a register lists them (SORT_KEY),
   * from `from` to `to` and after `cursor` (a row's sort key): `limit` of them. Each with the ledger
   * that holds it, its category by name and colour, its tags by name, its transfer's other side and
   * the account it waits on. No split row of a listed payment (LISTED): a split payment is listed as
   * the bank has it, with its shares beside it (splitShares). For listAccountTransactions only.
   */
  accountTransactions(
    db: UnscopedQuery,
    accountId: number,
    opts: { from?: ISODate; to?: ISODate; cursor?: string; limit: number; usable: readonly string[] | null },
  ): AccountTransactionRow[] {
    return db.all<AccountTransactionRow>(
      `SELECT t.id, t.ledger_id AS ledgerId, l.slug AS ledgerSlug, l.name AS ledgerName, t.date, t.datetime, t.amount_minor AS amountMinor,
         t.transfer_fee_minor AS transferFeeMinor, t.transfer_discount_minor AS transferDiscountMinor,
         coalesce((SELECT p.account_id FROM transactions p WHERE p.id = t.transfer_pair_id AND p.ledger_id = t.ledger_id), t.transfer_account_id) AS otherAccountId,
         t.currency, t.payee, coalesce((SELECT r.title FROM recurring_items r WHERE r.id = t.recurring_item_id AND r.ledger_id = t.ledger_id), t.name) AS name,
         (SELECT c.name FROM categories c WHERE c.id = t.category_id) AS category,
         (SELECT g.color FROM categories c JOIN category_groups g ON g.id = c.group_id WHERE c.id = t.category_id) AS categoryColor,
         (SELECT json_group_array(name) FROM (SELECT g.name FROM transaction_tags tt JOIN tags g ON g.id = tt.tag_id WHERE tt.transaction_id = t.id ORDER BY g.name)) AS tags,
         t.transfer_pair_id AS transferPairId, t.transfer_account_id AS transferAccountId, (SELECT n.name FROM accounts n WHERE n.id = t.transfer_account_id) AS transferAccountName,
         EXISTS (SELECT 1 FROM transaction_parts sp WHERE sp.transaction_id = t.id) AS splitByCategory, t.notes, t.status, t.origin, ${SORT_KEY} AS sortKey
       FROM transactions t JOIN accounts a ON a.id = t.account_id JOIN ledgers l ON l.id = t.ledger_id
       WHERE t.account_id = @accountId AND t.deleted_at IS NULL AND ${LISTED}
         AND (@from IS NULL OR t.date >= @from) AND (@to IS NULL OR t.date <= @to) AND (@cursor IS NULL OR ${SORT_KEY} < @cursor)
       ORDER BY ${SORT_KEY} DESC LIMIT @limit`,
      { accountId, from: opts.from ?? null, to: opts.to ?? null, cursor: opts.cursor ?? null, limit: opts.limit, usable: opts.usable && JSON.stringify(opts.usable) },
    )
  },

  /**
   * Where these records are, for a transfer whose two sides two ledgers hold: each one's ledger and
   * account by id and name, the record it names as its other side, and whether it's deleted. Nothing
   * else of the record: the rest is read through its own ledger's context, by a caller allowed there.
   * Not the rows kept only for their bank ids. For transactions.ts only.
   */
  otherSides(db: UnscopedQuery, ids: readonly number[]): OtherSide[] {
    if (!ids.length) return []
    return db
      .all<Omit<OtherSide, 'deleted'> & { deleted: number }>(
        `SELECT t.id, t.ledger_id AS ledgerId, l.slug, l.name, t.account_id AS accountId, a.name AS accountName, a.type AS accountType,
           t.transfer_pair_id AS pairId, t.deleted_at IS NOT NULL AS deleted
         FROM transactions t JOIN accounts a ON a.id = t.account_id JOIN ledgers l ON l.id = t.ledger_id
         WHERE t.bank_id_only = 0 AND t.id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(ids),
      )
      .map((r) => ({ ...r, deleted: !!r.deleted }))
  },

  /**
   * The records other ledgers hold that name a row of `ledgerId` as their transfer's other side (one of
   * `ids`, or any of its rows): each by id, with its ledger and the row it names. For endLinksAcross
   * (transactions.ts), which lets each go through its own ledger's context before that row goes.
   */
  pairedElsewhere(db: UnscopedQuery, ledgerId: string, ids?: readonly number[]): Array<{ id: number; ledgerId: string; pairId: number }> {
    return db.all(
      `SELECT p.id, p.ledger_id AS ledgerId, t.id AS pairId FROM transactions t JOIN transactions p ON p.transfer_pair_id = t.id
       WHERE t.ledger_id = @ledgerId AND p.ledger_id <> t.ledger_id AND (@ids IS NULL OR t.id IN (SELECT value FROM json_each(@ids))) ORDER BY p.id`,
      { ledgerId, ids: ids ? JSON.stringify(ids) : null },
    )
  },

  /**
   * The refund and payback links of these records (`ids`, either side) or of every record a ledger
   * holds (`ledgerId`), whichever ledgers hold their two records, in the order they were made: each
   * with its kind and amount, and for each record its id, its ledger and whether it's deleted.
   * Nothing else of a record: the rest is read through its own ledger's context, by a caller allowed
   * there. For links.ts and moves.ts, which show a record of another ledger only to a caller allowed
   * in it, and write each record through its own ledger's context.
   */
  links(db: UnscopedQuery, of: { ids: readonly number[] } | { ledgerId: string }): LinkHeld[] {
    if ('ids' in of && !of.ids.length) return []
    return db
      .all<{ id: number; kind: LinkKind; amountMinor: number } & Record<'inId' | 'outId' | 'inDeleted' | 'outDeleted', number> & Record<'inLedger' | 'inSlug' | 'inName' | 'outLedger' | 'outSlug' | 'outName', string>>(
        `SELECT l.id, l.kind, l.amount_minor AS amountMinor,
           i.id AS inId, i.ledger_id AS inLedger, li.slug AS inSlug, li.name AS inName, i.deleted_at IS NOT NULL AS inDeleted,
           o.id AS outId, o.ledger_id AS outLedger, lo.slug AS outSlug, lo.name AS outName, o.deleted_at IS NOT NULL AS outDeleted
         FROM transaction_links l JOIN transactions i ON i.id = l.money_in_id JOIN transactions o ON o.id = l.money_out_id
           JOIN ledgers li ON li.id = i.ledger_id JOIN ledgers lo ON lo.id = o.ledger_id
         WHERE ${'ids' in of ? 'l.money_in_id IN (SELECT value FROM json_each(@of)) OR l.money_out_id IN (SELECT value FROM json_each(@of))' : 'i.ledger_id = @of OR o.ledger_id = @of'}
         ORDER BY l.id`,
        { of: 'ids' in of ? JSON.stringify(of.ids) : of.ledgerId },
      )
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        amountMinor: r.amountMinor,
        in: { id: r.inId, ledgerId: r.inLedger, slug: r.inSlug, name: r.inName, deleted: !!r.inDeleted },
        out: { id: r.outId, ledgerId: r.outLedger, slug: r.outSlug, name: r.outName, deleted: !!r.outDeleted },
      }))
  },

  /**
   * The sum of a shared account's live rows listed above `sortKey` in its all-ledgers list
   * (SORT_KEY), in the ledgers the caller may use (`usable`, null for every ledger): newer, later
   * the same day, or pending. The split rows of a listed payment aren't listed. In every ledger they
   * sum to zero, so they're left out. Of some ledgers they don't, so those ledgers' are counted where
   * their payment is.
   */
  sumAfter(db: UnscopedQuery, accountId: number, sortKey: string, usable: readonly string[] | null): number {
    const params = { accountId, sortKey, usable: usable && JSON.stringify(usable) }
    const rows = db.pluck<number>(
      `SELECT coalesce(sum(t.amount_minor), 0) FROM transactions t JOIN accounts a ON a.id = t.account_id
       WHERE t.account_id = @accountId AND t.deleted_at IS NULL AND ${LISTED} AND ${SORT_KEY} > @sortKey`,
      params,
    )!
    if (!usable) return rows
    return (
      rows +
      db.pluck<number>(
        `SELECT coalesce(sum(s.amount_minor), 0) FROM transactions s JOIN transactions t ON t.id = s.split_of JOIN accounts a ON a.id = t.account_id
         WHERE s.account_id = @accountId AND ${USABLE('s')} AND t.deleted_at IS NULL AND ${USABLE('t')} AND ${SORT_KEY} > @sortKey`,
        params,
      )!
    )
  },
}

type Bound<F> = F extends (db: UnscopedQuery, ...args: infer A) => infer R ? (...args: A) => R : never

/** This module's reads, bound to one connection: the same for every context. */
export type AccountReads = { readonly [K in keyof typeof READS]: Bound<(typeof READS)[K]> }

/**
 * The reads, and the writes that span two ledgers, bound to one context's ledger (ctx.accountWide).
 * It holds no connection of its own to hand out.
 */
export type AccountWide = AccountReads & {
  /**
   * Moves this ledger's transactions to `to`, another ledger that has their account (moveRows): the
   * move's one UPDATE. Each row's category in `to` is in `fields`, by id. Returns how many moved.
   */
  readonly moveRows: (move: { to: AppContext; ids: readonly number[]; fields: ReadonlyMap<number, MovedCategory> }) => number
  /**
   * Makes `to`, a ledger the account is shared with, its home (changeHome): the home change's
   * statements. Throws unless this ledger is the account's home.
   */
  readonly changeHome: (accountId: number, to: AppContext) => { payloadsCleared: number }
  /**
   * Writes refund and payback links that have a record this ledger holds, whichever ledger holds the
   * other (writeLinks): links that go, links made, and links whose money in is summed again.
   */
  readonly writeLinks: (write: Omit<LinksWrite, 'ledger'>) => void
}

/** The reads of READS on this connection, each run with every ledger in scope. Built once per connection. */
export function accountReadsOn(sqlite: SQLite): AccountReads {
  const bound: Record<string, unknown> = {}
  for (const [name, read] of Object.entries(READS) as Array<[string, (db: UnscopedQuery, ...args: unknown[]) => unknown]>) {
    bound[name] = (...args: unknown[]) => everyLedger(sqlite, (db) => read(db, ...args))
  }
  return Object.freeze(bound) as AccountReads
}

/** One ledger's ctx.accountWide: the shared reads, and the writes that span ledgers with this ledger as the one they act from, each in its own scope. */
export function accountWideOf(sqlite: SQLite, reads: AccountReads, ledgerId: string): AccountWide {
  return Object.freeze({
    ...reads,
    moveRows: (move: { to: AppContext; ids: readonly number[]; fields: ReadonlyMap<number, MovedCategory> }) =>
      moveRows(sqlite, { from: ledgerId, to: move.to.ledger.id, ids: move.ids, fields: move.fields }),
    changeHome: (accountId: number, to: AppContext) => {
      const home = reads.account(accountId)?.homeLedgerId
      if (home !== ledgerId) throw new Error(`Account ${accountId}'s home isn't ${ledgerId}`)
      return changeHome(sqlite, { accountId, from: ledgerId, to: to.ledger.id })
    },
    writeLinks: (write: Omit<LinksWrite, 'ledger'>) => writeLinks(sqlite, { ...write, ledger: ledgerId }),
  })
}
