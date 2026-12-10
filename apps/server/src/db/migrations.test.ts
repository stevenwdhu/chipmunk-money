import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { transactionDaysQuerySchema, transactionQuerySchema } from '@chipmunk/shared'
import { env } from '../env'
import { exportRows, monthSummary, periodSummary } from '../services/reports'
import { monthToDate } from '../services/totals'
import { getTransaction, listTransactionDays, listTransactions } from '../services/transactions'
import { openStorage } from '../storage'
import { addLedger, addSharedList, bareDatabase, bareWriter, fillLedger, type LedgerRows } from '../test/world'
import { APPLICATION_ID, appTables, lastAppliedMigration, openDatabase, shippedMigrations, snapshotDb, type SQLite } from './client'
import { ledgerMaintenance } from './scope'
import { TABLES } from './tables'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))
function tempFile(name: string) {
  const dir = mkdtempSync(path.join(tmpdir(), 'st-migrations-'))
  dirs.push(dir)
  return path.join(dir, name)
}

describe('openDatabase', () => {
  it('makes a new file with incremental auto-vacuum, its application id and WAL, and no snapshot', () => {
    const file = tempFile('chipmunk.db')
    const { sqlite } = openDatabase(file)
    expect(sqlite.pragma('auto_vacuum', { simple: true })).toBe(2)
    expect(sqlite.pragma('application_id', { simple: true })).toBe(APPLICATION_ID)
    expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1)
    sqlite.close()
    expect(existsSync(path.join(path.dirname(file), 'backups'))).toBe(false)

    // Opening it again runs nothing new.
    const again = openDatabase(file).sqlite
    expect(again.prepare('SELECT count(*) FROM __drizzle_migrations').pluck().get()).toBe(shippedJournal.entries.length)
    again.close()
  })

  it("refuses a file that isn't a Chipmunk database", () => {
    const file = tempFile('chipmunk.db')
    const other = new Database(file)
    other.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY)')
    other.close()
    expect(() => openDatabase(file)).toThrow("isn't a Chipmunk database")
  })

  it('refuses a database from before the baseline', () => {
    const file = tempFile('chipmunk.db')
    openDatabase(file).sqlite.close()
    const old = new Database(file)
    old.prepare('UPDATE __drizzle_migrations SET created_at = ?').run(shippedMigrations().first - 1000)
    old.close()
    expect(() => openDatabase(file)).toThrow("is from an older version of Chipmunk that this one can't upgrade")
  })

  it('refuses a database from a newer version, before it writes anything', () => {
    const file = tempFile('chipmunk.db')
    openDatabase(file).sqlite.close()
    const newer = new Database(file)
    newer.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run('newer', shippedMigrations().last + 1000)
    // Out of WAL mode, so turning it back on would change the file.
    newer.pragma('journal_mode = DELETE')
    newer.close()
    const bytes = readFileSync(file)
    expect(() => openDatabase(file)).toThrow('is from a newer version of Chipmunk than this one. Update the app to open it.')
    expect(readFileSync(file).equals(bytes)).toBe(true)
    expect(existsSync(path.join(path.dirname(file), 'backups'))).toBe(false)
  })

  it('opens an empty file as a new database', () => {
    const file = tempFile('chipmunk.db')
    writeFileSync(file, '')
    const { sqlite } = openDatabase(file)
    expect(sqlite.pragma('auto_vacuum', { simple: true })).toBe(2)
    sqlite.close()
    expect(readdirSync(path.dirname(file)).filter((f) => f.endsWith('.db'))).toEqual(['chipmunk.db'])
  })
})

/**
 * Upgrading a database with data, as every migration after the baseline does on the real data the
 * first time it runs there. These tests build a database that ran the baseline alone, with two
 * ledgers that have a row in every table, apply the whole shipped folder through openDatabase,
 * and look for what a bad migration would break. They hold however many migrations the folder has.
 */

interface JournalEntry {
  idx: number
  version: string
  when: number
  tag: string
  breakpoints: boolean
}

const shippedJournal = JSON.parse(readFileSync(path.join(env.migrations, 'meta/_journal.json'), 'utf8')) as { entries: JournalEntry[] }

/** A migrations folder with these entries of the shipped journal, then the extra ones given (tag and SQL). */
function migrationsFolder(entries: JournalEntry[], extra: Array<{ tag: string; sql: string }> = []): string {
  const dir = path.join(path.dirname(tempFile('x')), 'drizzle')
  mkdirSync(path.join(dir, 'meta'), { recursive: true })
  for (const e of entries) copyFileSync(path.join(env.migrations, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`))
  const last = entries[entries.length - 1]!
  const added = extra.map((x, i) => {
    writeFileSync(path.join(dir, `${x.tag}.sql`), x.sql)
    return { ...last, idx: last.idx + 1 + i, when: last.when + 1 + i, tag: x.tag }
  })
  writeFileSync(path.join(dir, 'meta/_journal.json'), JSON.stringify({ ...shippedJournal, entries: [...entries, ...added] }))
  return dir
}

/**
 * chipmunk.db as the baseline alone made it, with ledgers A and B filled, closed. A's card is
 * linked to a bank account, so a SET NULL from accounts has a row to change.
 */
function baselineDatabase(file = tempFile('chipmunk.db')): { file: string; rows: Record<'A' | 'B', LedgerRows> } {
  const sqlite = bareDatabase({ file, migrations: migrationsFolder(shippedJournal.entries.slice(0, 1)) })
  addLedger(sqlite, 'A')
  addLedger(sqlite, 'B')
  const shared = addSharedList(sqlite)
  const rows = {
    A: fillLedger(bareWriter(sqlite, 'A'), { category: shared.food, offCategory: shared.fun }),
    B: fillLedger(bareWriter(sqlite, 'B'), { category: shared.food, offCategory: shared.food }),
  }
  sqlite.prepare("INSERT INTO bank_connections (id, provider, name, secret) VALUES ('c1', 'simplefin', 'Bank', 'sealed')").run()
  sqlite
    .prepare("INSERT INTO bank_accounts (id, connection_id, remote_id, name, currency, account_id) VALUES ('b1', 'c1', 'r1', 'Card', 'CAD', ?)")
    .run(rows.A.account)
  sqlite
    .prepare("INSERT INTO bank_transactions (bank_account_id, remote_id, date, pending, data, first_seen_at, updated_at) VALUES ('b1', 't1', '2026-08-01', 0, '{}', '2026-08-01', '2026-08-01')")
    .run()
  sqlite.close()
  return { file, rows }
}

/**
 * Each table in all, and each table in each ledger (child rows through their parents), as `table`
 * and `table@ledger`, with the WHERE that picks its rows. Only the tables the database has: a
 * later migration may add some.
 */
function rowSets(sqlite: SQLite): Array<{ key: string; table: string; where: string; params: Record<string, unknown> }> {
  const tables = new Set(appTables(sqlite))
  const sets = [...tables].map((table) => ({ key: table, table, where: '1', params: {} }))
  for (const t of TABLES) {
    if (t.kind === 'app' || !tables.has(t.name) || t.parents?.some((p) => !tables.has(p.table))) continue
    const where =
      t.kind === 'child' ? t.parents!.map((p) => `"${p.column}" IN (SELECT id FROM "${p.table}" WHERE ledger_id = @ledger)`).join(' OR ') : 'ledger_id = @ledger'
    for (const ledger of ['A', 'B']) sets.push({ key: `${t.name}@${ledger}`, table: t.name, where, params: { ledger } })
  }
  return sets
}

/** How many rows each table holds in all and in each ledger, as rowSets names them. */
function rowCounts(sqlite: SQLite): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const s of rowSets(sqlite)) counts[s.key] = sqlite.prepare(`SELECT count(*) FROM "${s.table}" WHERE ${s.where}`).pluck().get(s.params) as number
  return counts
}

/** The columns of each table the database has. */
function tableColumns(sqlite: SQLite): Record<string, string[]> {
  const columns: Record<string, string[]> = {}
  for (const table of appTables(sqlite)) columns[table] = (sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((c) => c.name)
  return columns
}

/**
 * Every row of each table in all and in each ledger, as rowSets names them, with only the columns
 * given (those from before an upgrade, so a column a migration adds doesn't count), each row as
 * JSON, in a fixed order.
 */
function rowContents(sqlite: SQLite, columns: Record<string, string[]>): Record<string, string[]> {
  const contents: Record<string, string[]> = {}
  for (const s of rowSets(sqlite)) {
    const names = columns[s.table]
    if (!names) continue
    const list = names.map((c) => `"${c}"`).join(', ')
    contents[s.key] = (sqlite.prepare(`SELECT ${list} FROM "${s.table}" WHERE ${s.where} ORDER BY ${list}`).all(s.params) as unknown[]).map((r) => JSON.stringify(r))
  }
  return contents
}

/** The triggers, indexes and views by name, as `type name`. */
function schemaNames(sqlite: SQLite): string[] {
  return sqlite.prepare("SELECT type || ' ' || name FROM sqlite_master WHERE type IN ('trigger', 'index', 'view') AND name NOT LIKE 'sqlite_%'").pluck().all() as string[]
}

/** The view's columns as the baseline has them: a later migration may add some at the end. */
const LINE_COLUMNS = 'ledger_id, id, account_id, date, amount_minor, category_id, payee_key, deleted_at, transfer_pair_id, owner_id, link_kind'

/** Every line reports add up (the transaction_lines view), in a fixed order, as JSON. */
function reportLines(sqlite: SQLite): string {
  return JSON.stringify(sqlite.prepare(`SELECT ${LINE_COLUMNS} FROM transaction_lines ORDER BY ledger_id, id, owner_id, link_kind`).all())
}

/** Triggers, indexes and views of the baseline that a later migration drops on purpose, and why. */
const DROPPED: Record<string, string> = {
  'trigger keep_ledger_transactions': '0002: a transaction can move to another ledger that has its account, which tx_move_keeps_refs guards instead.',
  'trigger guard_transaction_links_insert': '0010: a refund or payback link belongs to its two records, which two ledgers may hold once one has moved.',
  'trigger guard_transaction_links_update': '0010: the same, for a link whose record is changed.',
}

/** Whether a write was refused by a trigger (a guard), not for some other reason such as a missing column. */
function refusedByGuard(write: () => unknown): boolean {
  try {
    write()
    return false
  } catch (err) {
    return err instanceof Database.SqliteError && err.code === 'SQLITE_CONSTRAINT_TRIGGER'
  }
}

/**
 * Builds the baseline database, opens it with openDatabase and the given folder, and says what
 * went wrong, one line each: rows lost, added or changed, columns, triggers, indexes or views
 * gone, broken foreign keys or pages, accounts the view no longer gives its ledger, report lines
 * that changed, and guards that no longer refuse. Added columns, tables and names are fine, and so is a trigger or view
 * made again under its name, or one a later migration drops on purpose (DROPPED).
 */
function upgradeProblems(migrations: string): string[] {
  const { file, rows } = baselineDatabase()
  const raw = () => {
    const sqlite = new Database(file)
    sqlite.pragma('foreign_keys = ON')
    sqlite.pragma('recursive_triggers = ON')
    return sqlite
  }
  const plain = raw()
  const before = rowCounts(plain)
  const columnsBefore = tableColumns(plain)
  const contentsBefore = rowContents(plain, columnsBefore)
  const namesBefore = schemaNames(plain)
  const linesBefore = reportLines(plain)
  const ran = lastAppliedMigration(plain)
  plain.close()
  const lost = (sqlite: SQLite) => {
    const problems = Object.entries(rowCounts(sqlite)).flatMap(([key, n]) =>
      key in before && before[key] !== n ? [`${key}: ${before[key]} rows before, ${n} after`] : [],
    )
    // Only the columns still there, so one gone is its own line, not a failed SELECT.
    const columnsAfter = tableColumns(sqlite)
    const kept: Record<string, string[]> = {}
    for (const [table, names] of Object.entries(columnsBefore)) {
      if (!columnsAfter[table]) continue
      kept[table] = names.filter((c) => columnsAfter[table]!.includes(c))
      for (const c of names) if (!kept[table]!.includes(c)) problems.push(`column ${table}.${c} is gone`)
    }
    const contentsAfter = rowContents(sqlite, kept)
    for (const [key, rowsBefore] of Object.entries(contentsBefore)) {
      if (!(key in contentsAfter)) continue
      // Rows from before that aren't there after, each counted once.
      const left = [...contentsAfter[key]!]
      const changed = rowsBefore.filter((r) => {
        const i = left.indexOf(r)
        if (i < 0) return true
        left.splice(i, 1)
        return false
      }).length
      if (changed) problems.push(`${key}: ${changed} rows not as before`)
    }
    const namesAfter = new Set(schemaNames(sqlite))
    for (const name of namesBefore) if (!namesAfter.has(name) && !(name in DROPPED)) problems.push(`${name} is gone`)
    return problems
  }

  let opened: SQLite
  try {
    opened = openDatabase(file, migrations).sqlite
  } catch (err) {
    // drizzle's message names the statement, its cause says what was wrong with it.
    const failed = [`the migrations failed: ${(err as Error).message.trim()} ${((err as Error).cause as Error | undefined)?.message ?? ''}`]
    // Rolled back: the database is as the baseline left it.
    const after = raw()
    if (lastAppliedMigration(after) !== ran) failed.push('the migrations log changed')
    failed.push(...lost(after))
    after.close()
    return failed
  }
  const problems = lost(opened)
  for (const fk of opened.pragma('foreign_key_check') as Array<{ table: string; parent: string }>) problems.push(`foreign key: ${fk.table} → ${fk.parent}`)
  const integrity = opened.pragma('integrity_check', { simple: true })
  if (integrity !== 'ok') problems.push(`integrity: ${integrity}`)
  // Rows from before have no parts: reports add up the lines they did.
  if (reportLines(opened) !== linesBefore) problems.push('transaction_lines gives other lines')
  // 0008: every row from before counts as it did (no switch, no mark, no link noted), and no ledger has a review rule.
  const marked = opened.prepare('SELECT count(*) FROM transactions WHERE not_counted OR transfer_hint OR transfer_linked').pluck().get()
  if (marked) problems.push(`${marked} transactions are marked not counted, as looking like a transfer or as linked`)
  const uncounted = opened.prepare('SELECT count(*) FROM transaction_lines WHERE not_counted OR transfer_hint').pluck().get()
  if (uncounted) problems.push(`${uncounted} report lines are left out`)
  const rules = opened.prepare('SELECT count(*) FROM review_rules').pluck().get()
  if (rules) problems.push(`${rules} review rules`)
  for (const ledger of ['A', 'B'] as const) {
    const ids = opened.prepare('SELECT id FROM ledger_accounts WHERE ledger_id = ? ORDER BY id').pluck().all(ledger)
    if (JSON.stringify(ids) !== JSON.stringify([rows[ledger].account, rows[ledger].savings])) problems.push(`ledger_accounts gives ${ledger} ${JSON.stringify(ids)}`)
  }

  // The connection's write guards (scope.ts).
  const tag = (ledger: string) => () => opened.prepare("INSERT INTO tags (ledger_id, name) VALUES (?, 'new')").run(ledger)
  if (!refusedByGuard(tag('A'))) problems.push('a write outside any ledger scope was let through')
  if (!refusedByGuard(() => ledgerMaintenance(opened, 'A', tag('B')))) problems.push("a write to B in A's scope was let through")
  try {
    ledgerMaintenance(opened, 'A', tag('A'))
  } catch (err) {
    problems.push(`a write in its own scope was refused: ${(err as Error).message}`)
  }
  opened.close()

  // The schema's guards, on a connection without the write guards, rolled back.
  const sqlite = raw()
  const { A, B } = rows
  const run = (sql: string, ...params: unknown[]) => () => sqlite.prepare(sql).run(...params)
  const transaction = (account: number) =>
    run("INSERT INTO transactions (ledger_id, account_id, date, amount_minor, payee, payee_key) VALUES ('A', ?, '2026-09-01', -100, 'x', 'x')", account)
  sqlite.exec('BEGIN')
  const guards: Array<[string, () => unknown]> = [
    ["a transaction on another ledger's account", transaction(B.account)],
    ["an account with another ledger's institution", run("INSERT INTO accounts (ledger_id, name, type, institution_id) VALUES ('A', 'x', 'cash', ?)", B.institution)],
    ['a transaction moved to another ledger', run("UPDATE transactions SET ledger_id = 'B' WHERE id = ?", A.purchase)],
    ['an account moved to another ledger', run("UPDATE accounts SET ledger_id = 'B' WHERE id = ?", A.account)],
    // 0009 made the transactions guards again without the transfer pair: the rest of them holds.
    ["a transaction with another ledger's recurring item", run('UPDATE transactions SET recurring_item_id = ? WHERE id = ?', B.item, A.purchase)],
    ["a transaction with another ledger's import batch", run('UPDATE transactions SET import_batch_id = ? WHERE id = ?', B.batch, A.purchase)],
    ["a transfer naming another ledger's account", run('UPDATE transactions SET transfer_account_id = ? WHERE id = ?', B.savings, A.purchase)],
    ["a transfer rejected with another ledger's row", run('INSERT INTO transfer_rejections (in_id, out_id) VALUES (?, ?)', A.refund, B.purchase)],
  ]
  for (const [what, write] of guards) if (!refusedByGuard(write)) problems.push(`${what} was let through`)
  // 0009: a transfer's two sides may be held by two ledgers, each naming the other, made by an UPDATE or as the row is added.
  try {
    run('UPDATE transactions SET transfer_pair_id = ? WHERE id = ?', B.transferIn, A.transferOut)()
    run('UPDATE transactions SET transfer_pair_id = ? WHERE id = ?', A.transferOut, B.transferIn)()
    run("INSERT INTO transactions (ledger_id, account_id, date, amount_minor, payee, payee_key, transfer_pair_id) VALUES ('A', ?, '2026-09-01', -100, 'x', 'x', ?)", A.account, B.purchase)()
  } catch (err) {
    problems.push(`a transfer paired with another ledger's row was refused: ${(err as Error).message}`)
  }
  // 0010: a refund or payback link's two records may be held by two ledgers.
  try {
    run("INSERT INTO transaction_links (kind, money_in_id, money_out_id, amount_minor) VALUES ('payback', ?, ?, 1)", A.transferIn, B.purchase)()
  } catch (err) {
    problems.push(`a link with another ledger's purchase was refused: ${(err as Error).message}`)
  }
  try {
    transaction(A.account)()
  } catch (err) {
    problems.push(`a transaction on its own ledger's account was refused: ${(err as Error).message}`)
  }
  sqlite.exec('ROLLBACK')
  sqlite.close()
  return problems
}

/**
 * The kind of migration drizzle-kit writes to change a column: a new table, the rows copied, the
 * old table dropped and the new one renamed, without its indexes and triggers. A view on the
 * table is dropped and made again, as the rules allow. SQLite refuses the rename while triggers
 * name the old table, unless `legacyRename` turns that check off. Built from the schema as
 * shipped, so it fits after the last migration.
 */
function rebuildTable(name: string, opts: { legacyRename?: boolean; view?: string } = {}): string {
  const shipped = bareDatabase()
  const sqlOf = (n: string) => shipped.prepare('SELECT sql FROM sqlite_master WHERE name = ?').pluck().get(n) as string
  const table = sqlOf(name).replace(new RegExp(`^CREATE TABLE [\`"]?${name}[\`"]?`), `CREATE TABLE \`__new_${name}\``)
  const view = opts.view && sqlOf(opts.view)
  shipped.close()
  return [
    'PRAGMA foreign_keys=OFF;',
    ...(opts.view ? [`DROP VIEW \`${opts.view}\`;`] : []),
    `${table};`,
    `INSERT INTO \`__new_${name}\` SELECT * FROM \`${name}\`;`,
    `DROP TABLE \`${name}\`;`,
    ...(opts.legacyRename ? ['PRAGMA legacy_alter_table=ON;'] : []),
    `ALTER TABLE \`__new_${name}\` RENAME TO \`${name}\`;`,
    'PRAGMA foreign_keys=ON;',
    ...(view ? [`${view};`] : []),
  ].join('\n--> statement-breakpoint\n')
}

describe('upgrading a database from the baseline', () => {
  it('keeps every row, foreign key, account, guard and report line, and lets a transfer pair (0009) and a link’s other record (0010) be another ledger’s', () => {
    expect(upgradeProblems(env.migrations)).toEqual([])
  })

  it('catches a migration that rebuilds a table', () => {
    const accounts = rebuildTable('accounts', { legacyRename: true, view: 'ledger_accounts' })
    const problems = upgradeProblems(migrationsFolder(shippedJournal.entries, [{ tag: '9999_rebuild_accounts', sql: accounts }]))
    // Foreign keys stayed on, so dropping accounts cascade-deleted the rows under them and set
    // the bank account's link to null. The triggers on accounts went with the table.
    expect(problems).toEqual(
      expect.arrayContaining([
        'transactions@A: 5 rows before, 0 after',
        'transactions@B: 5 rows before, 0 after',
        'balance_snapshots@A: 1 rows before, 0 after',
        'import_batches@B: 1 rows before, 0 after',
        'bank_accounts: 1 rows not as before',
        'trigger guard_accounts_insert is gone',
        "an account with another ledger's institution was let through",
        'an account moved to another ledger was let through',
      ]),
    )
    expect(problems).not.toContain('view ledger_accounts is gone')
  })

  it('catches a migration that rebuilds a table whose rows are only pointed to with SET NULL', () => {
    const batches = rebuildTable('import_batches', { legacyRename: true })
    const problems = upgradeProblems(migrationsFolder(shippedJournal.entries, [{ tag: '9999_rebuild_import_batches', sql: batches }]))
    // No row is lost: the payment from each ledger's import lost its batch, and the table its
    // indexes and triggers.
    expect(problems).toEqual(
      expect.arrayContaining([
        'transactions: 2 rows not as before',
        'transactions@A: 1 rows not as before',
        'transactions@B: 1 rows not as before',
        'index import_batches_ledger is gone',
        'trigger guard_import_batches_insert is gone',
        'trigger keep_ledger_import_batches is gone',
      ]),
    )
    expect(problems.filter((p) => p.endsWith(' after'))).toEqual([])
  })

  it('catches a migration that fails, and leaves the database as it was', () => {
    const problems = upgradeProblems(migrationsFolder(shippedJournal.entries, [{ tag: '9999_rebuild_accounts', sql: rebuildTable('accounts', { view: 'ledger_accounts' }) }]))
    expect(problems).toEqual([expect.stringMatching(/^the migrations failed: .*RENAME TO `accounts`.* error in trigger \w+: no such table: main\.accounts$/s)])
  })

  it('opens a whole-database copy from the baseline put back by hand, with a snapshot first when it migrates', () => {
    const { file } = baselineDatabase()
    const source = new Database(file)
    const copy = snapshotDb(source, 'safety')!
    const before = rowCounts(source)
    source.close()

    const restored = tempFile('chipmunk.db')
    copyFileSync(copy, restored)
    const { sqlite } = openDatabase(restored)
    expect(sqlite.prepare('SELECT count(*) FROM __drizzle_migrations').pluck().get()).toBe(shippedJournal.entries.length)
    expect(lastAppliedMigration(sqlite)).toBe(shippedMigrations().last)
    expect(Object.entries(rowCounts(sqlite)).filter(([key]) => key in before)).toEqual(Object.entries(before))
    sqlite.close()
    // The baseline alone has nothing to migrate, so nothing to snapshot.
    expect(existsSync(path.join(path.dirname(restored), 'backups'))).toBe(shippedJournal.entries.length > 1)
  })
})

/**
 * Migration 0011 (Exclude from totals) changes what no ledger counts. A database that ran 0000 to
 * 0010 is filled with every state there was, and what each ledger counted is worked out with the
 * rule as it was before 0011, written out here and never changed. Then the shipped folder upgrades
 * the file, and the services give the same figures and lists.
 */
describe('upgrading a database through 0011, Exclude from totals', () => {
  // The rule before 0011, as services/totals.ts, reports.ts and transactions.ts had it.
  const COUNTABLE = 't.deleted_at IS NULL AND t.transfer_pair_id IS NULL AND COALESCE(c.exclude_from_totals, 0) = 0 AND t.not_counted = 0 AND t.transfer_hint = 0'
  const SPENDING = '(c.is_income = 0 OR (c.id IS NULL AND (t.amount_minor < 0 OR t.link_kind IS NOT NULL)))'
  const INCOME = '(c.is_income = 1 OR (c.id IS NULL AND t.amount_minor > 0 AND t.link_kind IS NULL))'
  const LINES = 'transaction_lines t LEFT JOIN ledger_categories c ON c.id = t.category_id AND c.ledger_id = t.ledger_id'
  const RANGE = "t.date BETWEEN '2026-08-01' AND '2026-08-31'"
  const linkedTo = (bill: string) =>
    `EXISTS (SELECT 1 FROM transaction_links l JOIN transactions b ON b.id = l.money_out_id WHERE l.money_in_id = t.id AND b.ledger_id = t.ledger_id AND b.deleted_at IS NULL AND ${bill})`
  const anyPart = (part: string) => `EXISTS (SELECT 1 FROM transaction_parts sp WHERE sp.transaction_id = t.id AND ${part})`
  const LISTED = `t.transfer_pair_id IS NULL AND t.not_counted = 0 AND t.transfer_hint = 0
    AND (t.category_source IS NOT 'linked' OR ${linkedTo('b.not_counted = 0 AND b.transfer_hint = 0')})
    AND (t.linked_minor = 0 OR t.amount_minor != t.linked_minor OR t.category_source IS 'linked')`
  const UNLABELLED = `SELECT c.id FROM ledger_categories c WHERE c.ledger_id = @ledger AND c.is_income = 0 AND c.exclude_from_totals = 0
    AND NOT EXISTS (SELECT 1 FROM category_labels cl WHERE cl.category_id = c.id)`
  const NO_LABEL = `${LISTED} AND ((t.category_id IS NULL AND t.amount_minor < 0) OR t.category_id IN (${UNLABELLED})
    OR (t.category_id IS NULL AND t.category_source = 'linked' AND ${linkedTo(`(b.category_id IS NULL OR b.category_id IN (${UNLABELLED}))`)})
    OR ${anyPart(`((sp.category_id IS NULL AND t.amount_minor < 0) OR sp.category_id IN (${UNLABELLED}))`)})`
  const LABELLED = '(SELECT cl.category_id FROM category_labels cl WHERE cl.label_id = @label)'
  const WITH_LABEL = `${LISTED} AND (t.category_id IN ${LABELLED} OR ${anyPart(`sp.category_id IN ${LABELLED}`)})`

  /** What a ledger counted before 0011, in the shapes `after` gives. */
  function before(sqlite: SQLite, ledger: string, labels: number[]) {
    const all = <T>(sql: string, params: Record<string, unknown> = {}) => sqlite.prepare(sql).all({ ledger, ...params }) as T[]
    const ids = (sql: string, params: Record<string, unknown> = {}) => (sqlite.prepare(sql).pluck().all({ ledger, ...params }) as number[]).sort((a, b) => a - b)
    const side = (is: string, sign: string) =>
      all(
        `SELECT t.category_id AS categoryId, sum(${sign}t.amount_minor) AS amountMinor, count(DISTINCT t.id) AS count FROM ${LINES}
         WHERE t.ledger_id = @ledger AND ${COUNTABLE} AND ${is} AND ${RANGE} GROUP BY t.category_id ORDER BY t.category_id`,
      )
    return {
      totals: all(
        `SELECT coalesce(sum(CASE WHEN ${SPENDING} THEN -t.amount_minor ELSE 0 END), 0) AS spent, coalesce(sum(CASE WHEN ${INCOME} THEN t.amount_minor ELSE 0 END), 0) AS income,
           count(DISTINCT t.id) AS n FROM ${LINES} WHERE t.ledger_id = @ledger AND ${COUNTABLE} AND ${RANGE}`,
      )[0],
      expenses: side(SPENDING, '-'),
      income: side(INCOME, ''),
      excluded: all(
        `SELECT CASE WHEN t.transfer_pair_id IS NOT NULL OR c.exclude_from_totals = 1 THEN 'transfer' WHEN t.not_counted THEN 'notCounted' ELSE 'transferHint' END AS reason,
           t.category_id AS categoryId, sum(t.amount_minor) AS amountMinor, count(DISTINCT t.id) AS count FROM ${LINES}
         WHERE t.ledger_id = @ledger AND t.deleted_at IS NULL AND (t.transfer_pair_id IS NOT NULL OR c.exclude_from_totals = 1 OR t.not_counted OR t.transfer_hint) AND ${RANGE}
         GROUP BY reason, t.category_id ORDER BY reason, t.category_id`,
      ),
      labels: all(
        `SELECT cl.label_id AS labelId, coalesce(sum(CASE WHEN ${SPENDING} THEN -t.amount_minor ELSE 0 END), 0) AS spentMinor,
           coalesce(sum(CASE WHEN ${INCOME} THEN t.amount_minor ELSE 0 END), 0) AS incomeMinor
         FROM transaction_lines t JOIN ledger_categories c ON c.id = t.category_id AND c.ledger_id = t.ledger_id JOIN category_labels cl ON cl.category_id = c.id
         WHERE t.ledger_id = @ledger AND ${COUNTABLE} AND ${RANGE} GROUP BY cl.label_id ORDER BY cl.label_id`,
      ),
      unlabelledSpent: sqlite
        .prepare(
          `SELECT coalesce(sum(-t.amount_minor), 0) FROM ${LINES} WHERE t.ledger_id = @ledger AND ${COUNTABLE} AND ${SPENDING} AND ${RANGE}
             AND NOT EXISTS (SELECT 1 FROM category_labels cl WHERE cl.category_id = c.id)`,
        )
        .pluck()
        .get({ ledger }),
      byLabel: labels.map((label) => ids(`SELECT t.id FROM transactions t WHERE t.ledger_id = @ledger AND t.deleted_at IS NULL AND ${WITH_LABEL}`, { label })),
      noLabel: ids(`SELECT t.id FROM transactions t WHERE t.ledger_id = @ledger AND t.deleted_at IS NULL AND ${NO_LABEL}`),
      days: all(
        `SELECT l.date, count(*) AS count, sum(CASE WHEN l.transfer_pair_id IS NULL THEN l.amount_minor ELSE 0 END) AS totalMinor,
           (SELECT coalesce(sum(CASE WHEN ${SPENDING} THEN -t.amount_minor ELSE 0 END), 0) FROM ${LINES} JOIN transactions m ON m.id = t.id AND m.ledger_id = t.ledger_id
            WHERE t.ledger_id = @ledger AND m.date = l.date AND ${COUNTABLE}) AS spentMinor,
           (SELECT coalesce(sum(CASE WHEN ${INCOME} THEN t.amount_minor ELSE 0 END), 0) FROM ${LINES} JOIN transactions m ON m.id = t.id AND m.ledger_id = t.ledger_id
            WHERE t.ledger_id = @ledger AND m.date = l.date AND ${COUNTABLE}) AS incomeMinor
         FROM transactions l WHERE l.ledger_id = @ledger AND l.deleted_at IS NULL GROUP BY l.date ORDER BY l.date`,
      ),
      monthToDate: all(
        `SELECT t.account_id AS accountId, sum(coalesce(p.amount_minor, t.amount_minor)) AS total FROM transactions t LEFT JOIN transaction_parts p ON p.transaction_id = t.id
           LEFT JOIN ledger_categories c ON c.id = CASE WHEN p.transaction_id IS NULL THEN t.category_id ELSE p.category_id END AND c.ledger_id = t.ledger_id
         WHERE t.ledger_id = @ledger AND ${COUNTABLE} AND ${RANGE} GROUP BY t.account_id ORDER BY t.account_id`,
      ),
      notCounted: ids('SELECT id FROM transactions WHERE ledger_id = @ledger AND deleted_at IS NULL AND not_counted = 1'),
      // A record counts when a line of its own does.
      counted: ids(`SELECT DISTINCT t.id FROM ${LINES} WHERE t.ledger_id = @ledger AND ${COUNTABLE} AND t.id IN (SELECT id FROM transactions WHERE ledger_id = @ledger)`),
      csvNotCounted: (sqlite.prepare("SELECT payee FROM transactions WHERE ledger_id = @ledger AND deleted_at IS NULL AND not_counted = 1 ORDER BY payee").pluck().all({ ledger }) as string[]),
    }
  }

  /** The same from the services, after the upgrade. */
  function after(storage: ReturnType<typeof openStorage>, ledger: string, labels: number[]): ReturnType<typeof before> {
    const ctx = storage.ctxOf(ledger)
    const p = periodSummary(ctx, '2026-08-01', '2026-08-31')
    const month = monthSummary(ctx, '2026-08')
    const pick = (c: { categoryId: number | null; amountMinor: number; count: number }) => ({ categoryId: c.categoryId, amountMinor: c.amountMinor, count: c.count })
    const byCategory = (a: { categoryId: number | null }, b: { categoryId: number | null }) => (a.categoryId ?? 0) - (b.categoryId ?? 0)
    const list = (query: Record<string, string>) =>
      listTransactions(ctx, transactionQuerySchema.parse({ limit: '500', ...query }))
        .items.map((t) => t.id)
        .sort((a, b) => a - b)
    const everything = listTransactions(ctx, transactionQuerySchema.parse({ limit: '500' })).items
    // Nothing is set by hand that wasn't, and nothing set to Include.
    expect(everything.map((t) => t.counting)).toEqual(everything.map((t) => (t.notCounted ? 'exclude' : 'category')))
    expect([month.spentMinor, month.incomeMinor, month.transactionCount]).toEqual([p.spentMinor, p.incomeMinor, p.transactionCount])
    expect(month.byCategory.map(pick).sort(byCategory)).toEqual(p.expenses.flatMap((g) => g.categories.map(pick)).sort(byCategory))
    const mtd = monthToDate(ctx, ['2026-08-31'])
    return {
      totals: { spent: p.spentMinor, income: p.incomeMinor, n: p.transactionCount },
      expenses: p.expenses.flatMap((g) => g.categories.map(pick)).sort(byCategory),
      income: p.income.map(pick).sort(byCategory),
      excluded: p.excluded.categories.map((c) => ({ reason: c.reason, ...pick(c) })).sort((a, b) => a.reason.localeCompare(b.reason) || byCategory(a, b)),
      labels: p.labels.items.filter((l) => l.spentMinor || l.incomeMinor).map((l) => ({ labelId: l.labelId, spentMinor: l.spentMinor, incomeMinor: l.incomeMinor })),
      unlabelledSpent: p.labels.unlabelledSpentMinor,
      byLabel: labels.map((label) => list({ labelId: String(label) })),
      noLabel: list({ labelId: 'none' }),
      days: listTransactionDays(ctx, transactionDaysQuerySchema.parse({})).days,
      monthToDate: [...mtd].filter(([, totals]) => totals[0]).map(([accountId, totals]) => ({ accountId, total: totals[0]! })).sort((a, b) => a.accountId - b.accountId),
      notCounted: list({ notCounted: 'true' }),
      counted: everything.filter((t) => t.counted).map((t) => t.id).sort((a, b) => a - b),
      csvNotCounted: exportRows(ctx).filter((r) => r.notCounted === 'yes').map((r) => String(r.payee)).sort(),
    }
  }

  it('changes nothing: totals, what’s left out and why, labels and their lists (but for uncounted records in a transfer category), days, month to date, the CSV and the Excluded filter are as they were', () => {
    const file = tempFile('chipmunk.db')
    const sqlite = bareDatabase({ file, migrations: migrationsFolder(shippedJournal.entries.filter((e) => e.idx <= 10)) })
    expect(tableColumns(sqlite).transactions).not.toContain('included')
    addLedger(sqlite, 'A')
    addLedger(sqlite, 'B')
    const shared = addSharedList(sqlite)
    const run = (sql: string, ...params: unknown[]) => Number(sqlite.prepare(sql).run(...params).lastInsertRowid)
    const category = (name: string, income = 0, transfer = 0) => run('INSERT INTO categories (group_id, name, is_income, exclude_from_totals) VALUES (?, ?, ?, ?)', shared.group, name, income, transfer)
    const wants = run("INSERT INTO labels (name) VALUES ('Wants')")
    run('INSERT INTO category_labels (category_id, label_id) VALUES (?, ?)', shared.fun, wants)
    const cats = { food: shared.food, fun: shared.fun, plain: category('Plain'), salary: category('Salary', 1), transfer: category('Transfer', 0, 1), cards: category('Card payment', 0, 1) }
    // A transfer category with a label, as a list can have.
    run('INSERT INTO category_labels (category_id, label_id) VALUES (?, ?)', cats.cards, shared.label)
    const rows = {
      A: fillLedger(bareWriter(sqlite, 'A'), { category: shared.food, offCategory: shared.fun }),
      B: fillLedger(bareWriter(sqlite, 'B'), { category: shared.food, offCategory: shared.food }),
    }
    // A's card is shared with B, for a payment split between the two.
    run('INSERT INTO account_ledgers (ledger_id, account_id, institution_id) VALUES (?, ?, ?)', 'B', rows.A.account, rows.B.institution)

    type More = { category?: number | null; notCounted?: number; hint?: number; waits?: number; source?: string; splitOf?: number; deleted?: string; date?: string }
    const tx = (ledger: 'A' | 'B', account: number, amount: number, payee: string, more: More = {}) =>
      run(
        `INSERT INTO transactions (ledger_id, account_id, date, amount_minor, payee, payee_key, category_id, category_source, not_counted, transfer_hint, transfer_account_id, split_of, deleted_at)
         VALUES (?, ?, ?, ?, ?, lower(?), ?, ?, ?, ?, ?, ?, ?)`,
        ledger, account, more.date ?? '2026-08-10', amount, payee, payee, more.category ?? null, more.source ?? null, more.notCounted ?? 0, more.hint ?? 0, more.waits ?? null, more.splitOf ?? null, more.deleted ?? null,
      )
    const pair = (a: number, b: number) => {
      run('UPDATE transactions SET transfer_pair_id = ? WHERE id = ?', b, a)
      run('UPDATE transactions SET transfer_pair_id = ? WHERE id = ?', a, b)
    }
    const link = (kind: string, moneyIn: number, bill: number, amount: number) =>
      run('INSERT INTO transaction_links (kind, money_in_id, money_out_id, amount_minor) VALUES (?, ?, ?, ?)', kind, moneyIn, bill, amount)
    const across: Record<string, number[]> = { A: [], B: [] }
    for (const ledger of ['A', 'B'] as const) {
      const { account, savings } = rows[ledger]
      const add = (amount: number, payee: string, more: More = {}) => tx(ledger, account, amount, payee, more)
      // Expenses and income, with and without a category or a label, and one set not to count by hand.
      add(-1_200, 'Food', { category: cats.food })
      add(-800, 'Food by hand', { category: cats.food, notCounted: 1 })
      add(-640, 'Fun', { category: cats.fun, date: '2026-08-11' })
      add(-600, 'Plain', { category: cats.plain })
      add(-300, 'No category out')
      add(450, 'No category in')
      add(700, 'No category in by hand', { notCounted: 1 })
      add(9_000, 'Salary', { category: cats.salary, date: '2026-08-15' })
      add(-99, 'Deleted', { category: cats.food, deleted: '2026-08-20T00:00:00Z' })
      // What looks like a transfer, and both.
      add(-1_000, 'Looks like a transfer', { hint: 1 })
      add(-110, 'Both', { hint: 1, notCounted: 1 })
      // Records with no other side in a transfer category, one of them a category with a label.
      add(-2_000, 'Old transfer', { category: cats.transfer })
      add(-150, 'Old card payment', { category: cats.cards })
      // Waiting for its other side: in a transfer category, in none, and in an expense category.
      add(-900, 'Waiting', { category: cats.transfer, waits: savings })
      add(-350, 'Waiting with no category', { waits: savings })
      add(-275, 'Waiting in Food', { category: cats.food, waits: savings })
      // A transfer inside the ledger, in a transfer category (fillLedger made one with no category).
      pair(tx(ledger, savings, -1_300, 'To card', { category: cats.transfer }), add(1_300, 'To card', { category: cats.transfer }))
      // Split into categories, with money in that pays part of it back.
      const split = add(-5_000, 'Split', { category: cats.food })
      for (const [sort, part] of [[cats.food, -3_000], [cats.plain, -1_500], [null, -500]].entries()) {
        run('INSERT INTO transaction_parts (transaction_id, sort, category_id, amount_minor) VALUES (?, ?, ?, ?)', split, sort, part[0], part[1])
      }
      link('payback', add(2_500, 'Payback', { date: '2026-08-12' }), split, 1_500)
      // Refunds linked in full: to a bill that counts, to one set not to count, and to one with no category.
      link('refund', add(1_000, 'Refund', { category: cats.fun, source: 'linked' }), add(-4_000, 'Bill', { category: cats.fun }), 1_000)
      link('refund', add(200, 'Refund of one by hand', { category: cats.food, source: 'linked' }), add(-700, 'Bill by hand', { category: cats.food, notCounted: 1 }), 200)
      link('refund', add(120, 'Refund of no category', { source: 'linked' }), add(-480, 'Bill with no category'), 120)
      // Its sides of two transfers with the other ledger's records: in a transfer category, and in none.
      across[ledger] = ledger === 'A' ? [tx('A', savings, -6_000, 'Across', { category: cats.transfer }), tx('A', savings, -2_200, 'Across with no category')] : [tx('B', savings, 6_000, 'Across', { category: cats.transfer }), tx('B', savings, 2_200, 'Across with no category')]
    }
    across.A!.forEach((a, i) => pair(a, across.B![i]!))
    // A payment onto the shared card that A holds, split with B: the share in B, and the row that gives it in A.
    const payment = tx('A', rows.A.account, 10_000, 'Card payment', { category: cats.cards })
    tx('B', rows.A.account, 8_000, 'Split between ledgers', { category: cats.cards, splitOf: payment })
    tx('A', rows.A.account, -8_000, 'Split between ledgers', { category: cats.cards, splitOf: payment })
    expect(sqlite.pragma('foreign_key_check')).toEqual([])

    const labels = [shared.label, wants]
    const was = { A: before(sqlite, 'A', labels), B: before(sqlite, 'B', labels) }
    sqlite.close()
    // The fixture has something of everything, so nothing below is equal for being empty.
    for (const ledger of ['A', 'B'] as const) {
      const w = was[ledger]
      expect(w.totals, ledger).toMatchObject({ spent: expect.any(Number), income: expect.any(Number) })
      expect((w.totals as { spent: number }).spent, ledger).toBeGreaterThan(10_000)
      expect((w.totals as { income: number }).income, ledger).toBeGreaterThan(9_000)
      expect([...new Set((w.excluded as Array<{ reason: string }>).map((e) => e.reason))], ledger).toEqual(['notCounted', 'transfer', 'transferHint'])
      expect(w.byLabel.map((l) => l.length > 2), ledger).toEqual([true, true])
      expect(w.noLabel.length, ledger).toBeGreaterThan(3)
      expect(w.notCounted.length, ledger).toBe(4)
      expect(w.unlabelledSpent, ledger).toBeGreaterThan(0)
    }

    const storage = openStorage({ dataDir: path.dirname(file) })
    try {
      expect(tableColumns(storage.sqlite).transactions).toContain('included')
      expect(storage.sqlite.prepare('SELECT count(*) FROM transactions WHERE included OR NOT (not_counted IN (0, 1))').pluck().get()).toBe(0)
      expect(storage.sqlite.prepare('SELECT count(*) FROM categories WHERE off_totals IS NOT NULL').pluck().get()).toBe(0)
      // A label's list no longer has what its total never had: a record in a transfer category that doesn't count (the old
      // records with no other side, now transfers with an account not in Chipmunk, and a split payment's rows).
      const inTransferCategory = new Set(storage.sqlite.prepare('SELECT id FROM transactions WHERE category_id IN (SELECT id FROM categories WHERE exclude_from_totals = 1)').pluck().all() as number[])
      for (const ledger of ['A', 'B'] as const) {
        const byLabel = was[ledger].byLabel.map((l) => l.filter((id) => !inTransferCategory.has(id)))
        expect(byLabel, ledger).not.toEqual(was[ledger].byLabel)
        expect(after(storage, ledger, labels), ledger).toEqual({ ...was[ledger], byLabel })
      }
      // A category's switch reads as its kind's default.
      const switches = storage.sqlite.prepare("SELECT DISTINCT exclude_from_totals AS kind, off_totals AS switch FROM ledger_categories WHERE ledger_id = 'A' ORDER BY 1").all()
      expect(switches).toEqual([{ kind: 0, switch: 0 }, { kind: 1, switch: 1 }])
      expect(getTransaction(storage.ctxOf('A'), payment)).toMatchObject({ counting: 'category', counted: false })
    } finally {
      storage.close()
    }
  })
})
