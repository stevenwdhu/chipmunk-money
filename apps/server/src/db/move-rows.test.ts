import { describe, expect, it } from 'vitest'
import { makeAccount } from '../test/helpers'
import { sharedWorld } from '../test/shared-accounts'
import { addLedger, addSharedList, bareDatabase, bareWriter, fillLedger } from '../test/world'
import { crossLedgerReferences, moveRows, type MovedCategory } from './move-rows'
import { ledgerMaintenance, ledgerMove, twoLedgers, UnscopedQuery } from './scope'

/**
 * Migration 0002: a transaction moves to another ledger that has its account, once nothing is
 * attached to it (tx_move_keeps_refs), and moveRows, the one place that moves one, in a write
 * scope that lets through only that change. And changeHome, a shared account's home changing in
 * a scope of the two ledgers. Raw SQL on a migrated database without the write guards, as in
 * account-ledgers.test.ts, except where the write guards are what's tested.
 */

const MOVE = 'a transaction moves only to a ledger that has its account, with nothing still attached'
const CROSS = 'cross-ledger reference'
const OUTSIDE = 'write outside the ledger scope'

/** Ledgers A and B filled, A's card shared with B, and C with a bank only, on a database without write guards. */
function world() {
  const sqlite = bareDatabase()
  for (const id of ['A', 'B', 'C']) addLedger(sqlite, id)
  const shared = addSharedList(sqlite)
  const a = fillLedger(bareWriter(sqlite, 'A'), { category: shared.food, offCategory: shared.fun })
  const b = fillLedger(bareWriter(sqlite, 'B'), { category: shared.food, offCategory: shared.food })
  const bBank = bareWriter(sqlite, 'B')("INSERT INTO institutions (ledger_id, name) VALUES (@ledger, 'Shared bank')")
  const run = (sql: string, ...params: unknown[]) => sqlite.prepare(sql).run(...params)
  const ledgerOf = (id: number) => sqlite.prepare('SELECT ledger_id FROM transactions WHERE id = ?').pluck().get(id)
  run('INSERT INTO account_ledgers (ledger_id, account_id, institution_id) VALUES (?, ?, ?)', 'B', a.account, bBank)
  /** A row of A's on its card with nothing attached. */
  const clean = (account = a.account) =>
    Number(
      run(
        "INSERT INTO transactions (ledger_id, account_id, date, amount_minor, payee, payee_key, category_id) VALUES ('A', ?, '2026-09-10', -700, 'Cafe', 'cafe', ?)",
        account,
        shared.food,
      ).lastInsertRowid,
    )
  const move = (id: number, ledger: string, more = '') => () => run(`UPDATE transactions SET ledger_id = ?${more} WHERE id = ?`, ledger, id)
  return { sqlite, shared, a, b, bBank, run, ledgerOf, clean, move }
}

describe('tx_move_keeps_refs', () => {
  it('moves a row with nothing attached to a ledger that has its account, either way', () => {
    const w = world()
    const tx = w.clean()
    w.move(tx, 'B')()
    expect(w.ledgerOf(tx)).toBe('B')
    // Back to the home.
    w.move(tx, 'A')()
    expect(w.ledgerOf(tx)).toBe('A')
    // Changing nothing else of it is still allowed with something attached.
    w.run('UPDATE transactions SET ledger_id = ledger_id, amount_minor = -800 WHERE id = ?', w.a.purchase)
    expect(w.sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it("refuses a ledger that doesn't have the account, and an account its ledger isn't shared with", () => {
    const w = world()
    // guard_transactions_update, made again in 0009, is the newer trigger and refuses these first.
    expect(w.move(w.clean(), 'C')).toThrow(CROSS)
    expect(w.move(w.clean(w.a.savings), 'B')).toThrow(CROSS)
    // Nor onto another account in the same statement.
    expect(w.move(w.clean(), 'B', `, account_id = ${w.a.savings}`)).toThrow(CROSS)
    // Not even onto an account the new ledger has: the row would leave its account with its bank id.
    expect(w.move(w.clean(), 'B', `, account_id = ${w.b.account}`)).toThrow(MOVE)
  })

  it('refuses a row with anything still attached, each kind on its own', () => {
    const w = world()
    const tx = w.clean()
    const credit = Number(
      w.run("INSERT INTO transactions (ledger_id, account_id, date, amount_minor, payee, payee_key) VALUES ('A', ?, '2026-09-12', 700, 'Cafe', 'cafe')", w.a.account)
        .lastInsertRowid,
    )
    const attached: Array<[string, string, string]> = [
      ['a link as the money out', `INSERT INTO transaction_links (kind, money_in_id, money_out_id, amount_minor) VALUES ('refund', ${credit}, ${tx}, 700)`, 'DELETE FROM transaction_links'],
      ['a link as the money in', `INSERT INTO transaction_links (kind, money_in_id, money_out_id, amount_minor) VALUES ('payback', ${tx}, ${w.a.purchase}, 1)`, `DELETE FROM transaction_links WHERE money_in_id = ${tx}`],
      ['a tag', `INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (${tx}, ${w.a.tag})`, 'DELETE FROM transaction_tags'],
      ['a recurring due', `INSERT INTO recurring_payment_dues (item_id, transaction_id, due_date) VALUES (${w.a.item}, ${tx}, '2026-09-01')`, 'DELETE FROM recurring_payment_dues'],
      ['a not-payment', `INSERT INTO recurring_not_payments (item_id, transaction_id) VALUES (${w.a.item}, ${tx})`, 'DELETE FROM recurring_not_payments'],
      ['a rejected pair as money in', `INSERT INTO transfer_rejections (in_id, out_id) VALUES (${tx}, ${w.a.transferOut})`, `DELETE FROM transfer_rejections WHERE in_id = ${tx}`],
      ['a rejected pair as money out', `INSERT INTO transfer_rejections (in_id, out_id) VALUES (${credit}, ${tx})`, `DELETE FROM transfer_rejections WHERE out_id = ${tx}`],
      ['a bank payload', `INSERT INTO bank_payloads (account_id, provider, remote_id, transaction_id, event, payload) VALUES (${w.a.account}, 'plaid', 'r9', ${tx}, 'added', '{}')`, 'DELETE FROM bank_payloads WHERE remote_id = \'r9\''],
      ['another row naming it as its transfer’s other side', `UPDATE transactions SET transfer_pair_id = ${tx} WHERE id = ${w.a.transferOut}`, `UPDATE transactions SET transfer_pair_id = ${w.a.transferIn} WHERE id = ${w.a.transferOut}`],
    ]
    for (const [what, attach, detach] of attached) {
      w.sqlite.exec(attach)
      expect(w.move(tx, 'B'), what).toThrow(MOVE)
      expect(w.ledgerOf(tx), what).toBe('A')
      w.sqlite.exec(detach)
    }
    w.move(tx, 'B')()
    expect(w.ledgerOf(tx)).toBe('B')
    expect(w.sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it("leaves the row's own references to guard_transactions_update, which the same UPDATE must clear", () => {
    const w = world()
    const tx = w.clean()
    const own = (column: string, value: number) => {
      w.run(`UPDATE transactions SET ${column} = ? WHERE id = ?`, value, tx)
      expect(w.move(tx, 'B'), column).toThrow(CROSS)
      w.move(tx, 'B', `, ${column} = NULL`)()
      expect(w.ledgerOf(tx), column).toBe('B')
      w.move(tx, 'A')()
    }
    own('import_batch_id', w.a.batch)
    own('recurring_item_id', w.a.item)
    // Its own pair is no longer the guard's (0009: two ledgers may hold a transfer's two sides). One that names it back still
    // stops the move (the trigger above), and one that doesn't is what crossLedgerReferences finds.
    w.run('UPDATE transactions SET transfer_pair_id = ? WHERE id = ?', w.a.transferOut, tx)
    w.move(tx, 'B')()
    expect(crossLedgerReferences(new UnscopedQuery(w.sqlite))).toEqual({ 'transfer whose other side doesn’t point back': 1 })
    w.move(tx, 'A', ', transfer_pair_id = NULL')()
    // A category of A's own list isn't B's.
    const group = Number(w.run("INSERT INTO category_groups (ledger_id, name) VALUES ('A', 'Own')").lastInsertRowid)
    own('category_id', Number(w.run("INSERT INTO categories (ledger_id, group_id, name) VALUES ('A', ?, 'Mine')", group).lastInsertRowid))
  })
})

describe('crossLedgerReferences', () => {
  it('finds each way a row can refer across ledgers, and nothing in a sound database', () => {
    const w = world()
    const db = new UnscopedQuery(w.sqlite)
    expect(crossLedgerReferences(db)).toEqual({})
    // With the guards out of the way, A's rows with everything attached go to B as they are.
    for (const t of ['tx_move_keeps_refs', 'guard_transactions_update', 'guard_recurring_items_update']) w.sqlite.exec(`DROP TRIGGER ${t}`)
    const group = Number(w.run("INSERT INTO category_groups (ledger_id, name) VALUES ('A', 'Own')").lastInsertRowid)
    const mine = Number(w.run("INSERT INTO categories (ledger_id, group_id, name) VALUES ('A', ?, 'Mine')", group).lastInsertRowid)
    const onSavings = w.clean(w.a.savings)
    w.run('UPDATE transactions SET category_id = ? WHERE id = ?', mine, w.a.purchase)
    w.run("UPDATE transactions SET ledger_id = 'B' WHERE id IN (?, ?, ?, ?)", w.a.purchase, w.a.payment, w.a.transferIn, onSavings)
    w.run('UPDATE recurring_items SET account_id = ? WHERE id = ?', w.a.savings, w.b.item)
    expect(crossLedgerReferences(db)).toEqual({
      'transaction on an account its ledger doesn’t have': 1,
      'recurring item on an account its ledger doesn’t have': 1,
      'transaction in a category its ledger doesn’t use': 1,
      'transaction with another ledger’s recurring item': 1,
      'transaction with another ledger’s import batch': 1,
      'rejected pair across ledgers': 1,
      'tag of another ledger': 1,
      'recurring due across ledgers': 1,
      'not-payment across ledgers': 1,
      'bank payload pointing at a row held outside the home': 1,
    })
    // A transfer's two sides in two ledgers, each naming the other, are as they should be (A's transferOut and B's transferIn). Half of one isn't.
    w.run('UPDATE transactions SET transfer_pair_id = NULL WHERE id = ?', w.a.transferOut)
    expect(crossLedgerReferences(db)['transfer whose other side doesn’t point back']).toBe(1)
    w.run('UPDATE transactions SET transfer_pair_id = 999999 WHERE id = ?', w.a.transferOut)
    expect(crossLedgerReferences(db)['transfer whose other side doesn’t point back']).toBe(2)
    w.run('UPDATE transactions SET transfer_pair_id = ? WHERE id = ?', w.a.transferIn, w.a.transferOut)
    // Only what A and B hold is involved.
    expect(crossLedgerReferences(db, ['C'])).toEqual({})
    // Each crossing with a side in A, but not B's rows on an account or in a category B doesn't have: those are B's to answer for.
    expect(Object.keys(crossLedgerReferences(db, ['A']))).toHaveLength(7)
    // A link's two records in two ledgers are as they should be (A's refund and its purchase, in B now). Half of one isn't: a record that is gone.
    expect(crossLedgerReferences(db)['link whose record is gone']).toBeUndefined()
    w.sqlite.pragma('foreign_keys = OFF')
    w.run('DELETE FROM transactions WHERE id = ?', w.a.refund)
    expect(crossLedgerReferences(db)['link whose record is gone']).toBe(1)
    expect(crossLedgerReferences(db, ['B'])['link whose record is gone']).toBe(1)
  })
})

describe('moveRows, with the write guards', () => {
  const food = (categoryId: number | null): MovedCategory => ({ categoryId, categorySource: categoryId ? 'user' : null, categoryConfidence: null, needsReview: false })

  it('moves the rows with their categories in one UPDATE, clearing the import batch', () => {
    const w = sharedWorld()
    const { personal, family, storage } = w
    const one = w.addTx(personal, '2026-09-10', -700)
    const two = w.addTx(personal, '2026-09-11', -800)
    const batch = Number(personal.q.run('INSERT INTO import_batches (ledger_id, account_id) VALUES (@ledger, ?)', w.visa).lastInsertRowid)
    personal.q.run("UPDATE transactions SET import_batch_id = ?, needs_review = 1, category_source = 'ai' WHERE ledger_id = @ledger AND id = ?", batch, two)
    const dineOut = family.q.pluck<number>("SELECT id FROM ledger_categories WHERE ledger_id = @ledger AND name = 'Dine out'")!
    const fields = new Map([
      [one, food(dineOut)],
      [two, { categoryId: null, categorySource: null, categoryConfidence: null, needsReview: false }],
    ])
    expect(moveRows(storage.sqlite, { from: personal.ledger.id, to: family.ledger.id, ids: [one, two], fields })).toBe(2)
    const rows = family.q.all('SELECT id, category_id, category_source, needs_review, import_batch_id FROM transactions WHERE ledger_id = @ledger ORDER BY id')
    expect(rows).toEqual([
      { id: one, category_id: dineOut, category_source: 'user', needs_review: 0, import_batch_id: null },
      { id: two, category_id: null, category_source: null, needs_review: 0, import_batch_id: null },
    ])
    expect(personal.q.pluck('SELECT count(*) FROM transactions WHERE ledger_id = @ledger')).toBe(0)
  })

  it('keeps a moved row’s Not counted switch, and takes off its “looks like a transfer” mark and its linked note', () => {
    const w = sharedWorld()
    const { personal, family, storage } = w
    const tx = w.addTx(personal, '2026-09-10', -700)
    personal.q.run('UPDATE transactions SET not_counted = 1, transfer_hint = 1, transfer_linked = 1 WHERE ledger_id = @ledger AND id = ?', tx)
    moveRows(storage.sqlite, { from: personal.ledger.id, to: family.ledger.id, ids: [tx], fields: new Map([[tx, food(null)]]) })
    expect(family.q.all('SELECT not_counted, transfer_hint, transfer_linked FROM transactions WHERE ledger_id = @ledger AND id = ?', tx)).toEqual([
      { not_counted: 1, transfer_hint: 0, transfer_linked: 0 },
    ])
  })

  it('moves all the rows or none: one held elsewhere, or one with something attached, stops it', () => {
    const w = sharedWorld()
    const { personal, family, storage } = w
    const mine = w.addTx(personal, '2026-09-10', -700)
    const theirs = w.addTx(family, '2026-09-10', -700)
    const move = (ids: number[]) => () =>
      moveRows(storage.sqlite, { from: personal.ledger.id, to: family.ledger.id, ids, fields: new Map(ids.map((id) => [id, food(null)])) })
    expect(move([mine, theirs])).toThrow('Expected to move 2 transactions')
    const tag = Number(personal.q.run("INSERT INTO tags (ledger_id, name) VALUES (@ledger, 'trip')").lastInsertRowid)
    personal.q.run('INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)', mine, tag)
    expect(move([mine])).toThrow(MOVE)
    expect(personal.q.column('SELECT id FROM transactions WHERE ledger_id = @ledger')).toEqual([mine])
    expect(family.q.column('SELECT id FROM transactions WHERE ledger_id = @ledger')).toEqual([theirs])
    // Every row needs its category, and only those.
    expect(() => moveRows(storage.sqlite, { from: personal.ledger.id, to: family.ledger.id, ids: [mine], fields: new Map() })).toThrow('no category')
  })

  it('lets through only a row of `from` becoming one of `to` in a move’s scope', () => {
    const w = sharedWorld()
    const { personal, family, storage } = w
    const { sqlite } = storage
    const [p, f] = [personal.ledger.id, family.ledger.id]
    const tx = w.addTx(personal, '2026-09-10', -700)
    const theirs = w.addTx(family, '2026-09-10', -700)
    const tag = Number(personal.q.run("INSERT INTO tags (ledger_id, name) VALUES (@ledger, 'trip')").lastInsertRowid)
    const run = (sql: string, ...params: unknown[]) => () => sqlite.prepare(sql).run(...params)
    const toFamily = run('UPDATE transactions SET ledger_id = ? WHERE id = ?', f, tx)
    // Outside a move: not raw, not in either ledger's own scope.
    expect(toFamily).toThrow(OUTSIDE)
    expect(() => ledgerMaintenance(sqlite, p, toFamily)).toThrow(OUTSIDE)
    expect(() => ledgerMaintenance(sqlite, f, toFamily)).toThrow(OUTSIDE)
    expect(() => ledgerMove(sqlite, { from: p, to: p }, toFamily)).toThrow('between two ledgers')
    ledgerMove(sqlite, { from: p, to: f }, () => {
      // Nothing else, in either ledger.
      expect(run('UPDATE transactions SET amount_minor = 1 WHERE id = ?', tx)).toThrow(OUTSIDE)
      expect(run('UPDATE transactions SET ledger_id = ? WHERE id = ?', p, theirs)).toThrow(OUTSIDE)
      expect(run("INSERT INTO tags (ledger_id, name) VALUES (?, 'x')", f)).toThrow(OUTSIDE)
      expect(run('UPDATE tags SET name = ? WHERE id = ?', 'x', tag)).toThrow(OUTSIDE)
      expect(run('DELETE FROM transactions WHERE id = ?', theirs)).toThrow(OUTSIDE)
      expect(run('INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)', tx, tag)).toThrow(OUTSIDE)
      toFamily()
    })
    expect(family.q.column('SELECT id FROM transactions WHERE ledger_id = @ledger ORDER BY id')).toEqual([tx, theirs])
    // And the scope ends with it.
    expect(run('UPDATE transactions SET ledger_id = ? WHERE id = ?', p, tx)).toThrow(OUTSIDE)
  })
})

describe('changeHome', () => {
  it('swaps the two ledgers’ roles with what each had, keeps the opening ledger, and lets go of payloads on rows the new home doesn’t hold', () => {
    const w = sharedWorld({ shareWith: ['family', 'trip'] })
    const { personal, family, trip, storage } = w
    const { sqlite } = storage
    const [p, f, t] = [personal.ledger.id, family.ledger.id, trip.ledger.id]
    const mine = w.addTx(personal, '2026-09-10', -700)
    personal.q.run("INSERT INTO bank_payloads (account_id, provider, remote_id, transaction_id, event, payload) VALUES (?, 'plaid', 'r1', ?, 'added', '{}')", w.visa, mine)
    family.q.run('UPDATE account_ledgers SET sort = 5, archived_at = ? WHERE ledger_id = @ledger AND account_id = ?', '2026-10-01T00:00:00Z', w.visa)
    const account = () =>
      sqlite.prepare('SELECT ledger_id AS home, opening_ledger_id AS opening, institution_id AS institution, sort, archived_at AS archived FROM accounts WHERE id = ?').get(w.visa)
    /** Where each ledger that has it keeps it: its institution, sort and archive. */
    const places = () =>
      Object.fromEntries(
        [personal, family, trip].map((c) => [c.ledger.slug, c.q.get('SELECT institution_id AS institution, sort, archived_at AS archived FROM ledger_accounts WHERE ledger_id = @ledger AND id = ?', w.visa)]),
      )
    const before = places()

    expect(personal.accountWide.changeHome(w.visa, family)).toEqual({ payloadsCleared: 1 })
    expect(account()).toEqual({ home: f, opening: p, ...before.family })
    expect(places()).toEqual(before)
    expect(sqlite.prepare('SELECT ledger_id FROM account_ledgers WHERE account_id = ? ORDER BY ledger_id').pluck().all(w.visa)).toEqual([p, t].sort())
    expect(sqlite.prepare('SELECT transaction_id FROM bank_payloads').pluck().all()).toEqual([null])
    expect(sqlite.prepare('SELECT ledger_id FROM transactions WHERE id = ?').pluck().get(mine)).toBe(p)

    // Between members, the opening ledger stays; to the opening ledger, it's the home's again (null).
    family.accountWide.changeHome(w.visa, trip)
    expect(account()).toMatchObject({ home: t, opening: p })
    trip.accountWide.changeHome(w.visa, personal)
    expect(account()).toMatchObject({ home: p, opening: null })
    // An opening ledger written as the home itself is the same as none.
    personal.q.run('UPDATE accounts SET opening_ledger_id = ? WHERE ledger_id = @ledger AND id = ?', p, w.visa)
    personal.accountWide.changeHome(w.visa, family)
    expect(account()).toMatchObject({ home: f, opening: p })
    expect(places()).toEqual(before)
    expect(sqlite.pragma('foreign_key_check')).toEqual([])
    expect(crossLedgerReferences(new UnscopedQuery(sqlite))).toEqual({})
  })

  it('refuses a ledger that isn’t the home, or one the account isn’t shared with, with nothing changed', () => {
    const w = sharedWorld()
    const { personal, family, trip, storage } = w
    const before = storage.sqlite.prepare('SELECT * FROM accounts').all()
    expect(() => family.accountWide.changeHome(w.visa, personal)).toThrow('home isn')
    expect(() => personal.accountWide.changeHome(w.visa, trip)).toThrow('expected one account')
    expect(() => personal.accountWide.changeHome(w.visa, personal)).toThrow('Two ledgers')
    expect(storage.sqlite.prepare('SELECT * FROM accounts').all()).toEqual(before)
  })

  it('lets through only the account tables of the two ledgers in a home change’s scope', () => {
    const w = sharedWorld({ shareWith: ['family'] })
    const { personal, family, trip, storage } = w
    const { sqlite } = storage
    const [p, f] = [personal.ledger.id, family.ledger.id]
    const tx = w.addTx(personal, '2026-09-10', -700)
    const tripCash = makeAccount(trip, 'Cash')
    const tag = Number(family.q.run("INSERT INTO tags (ledger_id, name) VALUES (@ledger, 'trip')").lastInsertRowid)
    const run = (sql: string, ...params: unknown[]) => () => sqlite.prepare(sql).run(...params)
    expect(() => twoLedgers(sqlite, { from: p, to: p }, () => 0)).toThrow('Two ledgers')
    twoLedgers(sqlite, { from: p, to: f }, () => {
      // Not their other rows, not a third ledger's.
      expect(run('UPDATE transactions SET amount_minor = 1 WHERE id = ?', tx)).toThrow(OUTSIDE)
      expect(run('DELETE FROM transactions WHERE id = ?', tx)).toThrow(OUTSIDE)
      expect(run('UPDATE tags SET name = ? WHERE id = ?', 'x', tag)).toThrow(OUTSIDE)
      expect(run('INSERT INTO import_batches (ledger_id, account_id) VALUES (?, ?)', p, w.visa)).toThrow(OUTSIDE)
      expect(run("INSERT INTO balance_snapshots (account_id, date, balance_minor) VALUES (?, '2026-09-30', 0)", w.visa)).toThrow(OUTSIDE)
      expect(run('UPDATE accounts SET sort = 9 WHERE id = ?', tripCash)).toThrow(OUTSIDE)
      expect(run("UPDATE institutions SET name = 'x' WHERE ledger_id = ?", p)).toThrow(OUTSIDE)
      // The account and its member rows, in either ledger.
      run('UPDATE accounts SET sort = 7 WHERE id = ?', w.visa)()
      run('UPDATE account_ledgers SET sort = 7 WHERE ledger_id = ? AND account_id = ?', f, w.visa)()
    })
    expect(run('UPDATE accounts SET sort = 8 WHERE id = ?', w.visa)).toThrow(OUTSIDE)
  })
})

describe('ctx.accountWide’s writes', () => {
  it('act from the context’s own ledger: a third ledger’s context can’t move rows between, or change the home of, two others', () => {
    const w = sharedWorld()
    const { personal, family, trip, storage } = w
    const mine = w.addTx(personal, '2026-09-10', -700)
    const fields = new Map([[mine, { categoryId: null, categorySource: null, categoryConfidence: null, needsReview: false }]])
    const before = storage.sqlite.prepare('SELECT * FROM accounts').all()
    // Trip doesn't hold the row, and isn't the home.
    expect(() => trip.accountWide.moveRows({ to: family, ids: [mine], fields })).toThrow('Expected to move 1 transactions')
    expect(() => trip.accountWide.changeHome(w.visa, family)).toThrow('home isn')
    // Nor does a member act for the home.
    expect(() => family.accountWide.moveRows({ to: trip, ids: [mine], fields })).toThrow('Expected to move 1 transactions')
    expect(() => family.accountWide.changeHome(w.visa, family)).toThrow('home isn')
    expect(storage.sqlite.prepare('SELECT ledger_id FROM transactions WHERE id = ?').pluck().get(mine)).toBe(personal.ledger.id)
    expect(storage.sqlite.prepare('SELECT * FROM accounts').all()).toEqual(before)
    // From its own ledger, it moves.
    expect(personal.accountWide.moveRows({ to: family, ids: [mine], fields })).toBe(1)
  })
})

