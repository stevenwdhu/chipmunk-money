import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { activityQuerySchema, transactionQuerySchema } from '@chipmunk/shared'
import type { LlmCategorizer } from '../ai/types'
import { linkLedgers } from '../db/scope'
import { categoryId, makeAccount } from '../test/helpers'
import { expectNoCrossLedgerReferences, expectPartsSumToAccount, sharedWorld, TESTER } from '../test/shared-accounts'
import { addTx } from '../test/transaction-twins'
import { deleteAccount, getAccount } from './accounts'
import { diff, listActivity, recordActivity } from './activity'
import { leaveSharedList } from './catalog'
import { OWN_TRANSFER } from './categorize'
import { setParts } from './category-splits'
import type { AppContext } from './context'
import { categorizeUncategorized } from './import'
import { applyLabel, createLabel } from './labels'
import { setLinks, setLinksTogether } from './links'
import { matchTransactions } from './matching'
import { moveTransactions } from './moves'
import { byCategory, periodSummary, purchases } from './reports'
import { eraseAll } from './setup'
import { setSharing } from './sharing'
import {
  bulkUpdate,
  deleteTransaction,
  getTransaction,
  linkCandidates,
  linkedTransactions,
  listTransactionDays,
  listTransactions,
  purgeDeleted,
  restoreTransaction,
  updateTransaction,
  type Across,
} from './transactions'

/**
 * Refund and payback links whose two records two ledgers hold (.claude/plans/move-account.md, rules
 * 8 to 12): Personal has Chequing and Savings, and Savings moves to Family, which is on its own
 * category list, so no category of one ledger is a category of the other. Trip is on the shared list.
 */
function world(llm?: LlmCategorizer) {
  const w = sharedWorld({ now: '2026-09-25T12:00:00Z', llm })
  const { personal, family, trip, storage } = w
  leaveSharedList(family)
  const chequing = makeAccount(personal, 'Chequing', 'chequing', 500_000)
  const savings = makeAccount(personal, 'Savings', 'savings', 100_000)
  const across: Across = { ctxOf: storage.ctxOf, actor: TESTER }
  /** Savings goes from Personal to `to`, with everything Personal has on it. */
  const move = (to: AppContext = family, more: { dryRun?: boolean; usable?: string[] | null } = {}) =>
    setSharing(personal, w.ctxOf, savings, { ledgers: [to.ledger.slug], home: to.ledger.slug, rows: { personal: 'home' } }, { dryRun: more.dryRun, actor: TESTER, usable: more.usable ?? null })
  /** What a ledger's reports count in September: each category's spending by name, and its income. */
  const counted = (ctx: AppContext) => ({
    spent: Object.fromEntries(byCategory(ctx, '2026-09-01', '2026-09-30').map((c) => [c.name, c.amountMinor])),
    income: periodSummary(ctx, '2026-09-01', '2026-09-30').incomeMinor,
  })
  /** Spending less income, over every ledger: a move, a link and a ledger's categories change none of it. */
  const whole = () =>
    [personal, family, trip].reduce((sum, ctx) => {
      const s = periodSummary(ctx, '2026-09-01', '2026-09-30')
      return sum + s.spentMinor - s.incomeMinor
    }, 0)
  const balances = () => [chequing, savings].map((id) => storage.sqlite.prepare('SELECT coalesce(sum(amount_minor), 0) FROM transactions WHERE account_id = ? AND deleted_at IS NULL').pluck().get(id))
  const linked = (id: number) => storage.sqlite.prepare('SELECT linked_minor FROM transactions WHERE id = ?').pluck().get(id) as number
  const activity = (ctx: AppContext) => ctx.q.column<string>('SELECT summary FROM activity WHERE ledger_id = @ledger ORDER BY id')
  /** What every step leaves: no half of a link or a transfer, nothing else across ledgers, and each account's parts sum to it. */
  const sound = () => {
    expectNoCrossLedgerReferences(storage)
    expect(storage.sqlite.pragma('foreign_key_check')).toEqual([])
    for (const id of [chequing, savings]) expectPartsSumToAccount(storage, id)
  }
  const only = (ctx: AppContext): AppContext => ({ ...ctx, usable: [ctx.ledger.id] })
  return { ...w, chequing, savings, across, move, counted, whole, balances, linked, activity, sound, only, categoryOf: categoryId }
}

const status = (fn: () => unknown) => {
  try {
    fn()
  } catch (e) {
    const err = e as { status?: number; message: string }
    return { status: err.status, message: err.message }
  }
  throw new Error('Expected it to be refused')
}

const NEEDS_BOTH = {
  status: 403,
  message: 'This record is linked as a refund or payback with a record in another ledger. Changing, unlinking or deleting it needs a key that can use both ledgers, or do it in the app.',
}

const MISSING = { status: 404, message: 'Transaction not found' }

/** A purchase on Chequing and its refund on Savings, in Personal. */
function refundWorld() {
  const w = world()
  const groceries = categoryId(w.personal, 'Groceries')
  const purchase = addTx(w.personal, w.chequing, '2026-09-10', -8_000, 'Sport Store', { categoryId: groceries })
  const refund = addTx(w.personal, w.savings, '2026-09-15', 2_000, 'Sport Store')
  setLinks(w.personal, refund, [{ transactionId: purchase, kind: 'refund', amountMinor: 2_000 }])
  return { ...w, groceries, purchase, refund }
}

/** A bill on Savings and the payback for half of it on Chequing, in Personal. */
function paybackWorld() {
  const w = world()
  const dineOut = categoryId(w.personal, 'Dine out')
  const bill = addTx(w.personal, w.savings, '2026-09-12', -6_000, 'Bistro', { categoryId: dineOut })
  const payback = addTx(w.personal, w.chequing, '2026-09-14', 3_000, 'Jane e-Transfer')
  setLinks(w.personal, payback, [{ transactionId: bill, kind: 'payback', amountMinor: 3_000 }])
  return { ...w, dineOut, bill, payback }
}

describe('migration 0010', () => {
  it('gives every line of a link inside one ledger as the view of 0008 did', () => {
    const w = world()
    const { personal, family } = w
    // Every kind of line: a refund, a payback of several bills partly linked, a bill split into categories, a deleted bill, in two ledgers.
    for (const ctx of [personal, family]) {
      const account = ctx === personal ? w.chequing : makeAccount(family, 'Joint', 'chequing')
      const purchase = addTx(ctx, account, '2026-09-10', -8_000, 'Sport Store', { categoryId: categoryId(ctx, 'Groceries') })
      const refund = addTx(ctx, account, '2026-09-15', 2_000, 'Sport Store')
      setLinks(ctx, refund, [{ transactionId: purchase, kind: 'refund', amountMinor: 2_000 }])
      const dinner = addTx(ctx, account, '2026-09-12', -6_000, 'Bistro')
      setParts(ctx, dinner, [
        { categoryId: categoryId(ctx, 'Dine out'), amountMinor: -4_100 },
        { categoryId: categoryId(ctx, 'Groceries'), amountMinor: -1_900 },
      ])
      const lunch = addTx(ctx, account, '2026-08-30', -3_000, 'Cafe', { categoryId: categoryId(ctx, 'Dine out') })
      const gone = addTx(ctx, account, '2026-09-02', -2_000, 'Kiosk')
      const payback = addTx(ctx, account, '2026-09-22', 5_000, 'Jane e-Transfer')
      setLinks(ctx, payback, [
        { transactionId: dinner, kind: 'payback', amountMinor: 2_500 },
        { transactionId: lunch, kind: 'payback', amountMinor: 1_000 },
        { transactionId: gone, kind: 'payback', amountMinor: 700 },
      ])
      deleteTransaction(ctx, gone)
    }
    const statements = readFileSync(path.join(import.meta.dirname, '../../drizzle/0008_transfer_redesign.sql'), 'utf8').split('--> statement-breakpoint')
    const was = statements.find((s) => s.trim().startsWith('CREATE VIEW `transaction_lines`'))!
    const { sqlite } = w.storage
    sqlite.exec(was.replace('CREATE VIEW `transaction_lines`', 'CREATE TEMP VIEW `lines_0008`'))
    const count = (view: string) => sqlite.prepare(`SELECT count(*) FROM ${view}`).pluck().get() as number
    expect(count('transaction_lines')).toBe(count('lines_0008'))
    expect(count('transaction_lines')).toBe(20)
    expect(sqlite.prepare('SELECT count(*) FROM transaction_lines WHERE link_kind IS NOT NULL').pluck().get()).toBe(8)
    // The same rows with the same values, each as many times, in the columns the view had then (0011 adds three at the end).
    const columns = (sqlite.prepare("SELECT name FROM pragma_table_info('lines_0008')").pluck().all() as string[]).join(', ')
    expect(columns.split(', ')).toHaveLength(13)
    const rows = (view: string) => sqlite.prepare(`SELECT ${columns} FROM ${view} ORDER BY ledger_id, id, owner_id, link_kind, category_id, amount_minor`).all()
    expect(rows('transaction_lines')).toEqual(rows('lines_0008'))
  })
})

describe('writing a link', () => {
  it('is for a ledger that holds one of its records, in a scope of the links and transactions of the ledgers that hold them', () => {
    const w = refundWorld()
    const { personal, family, trip, purchase, refund } = w
    const { sqlite } = w.storage
    const id = sqlite.prepare('SELECT id FROM transaction_links').pluck().get() as number
    const none = 'has no record in'
    expect(() => trip.accountWide.writeLinks({ remove: [id] })).toThrow(none)
    expect(() => trip.accountWide.writeLinks({ sum: [id] })).toThrow(none)
    expect(() => family.accountWide.writeLinks({ add: [{ kind: 'refund', moneyIn: refund, moneyOut: purchase, amountMinor: 1 }] })).toThrow(none)
    expect(w.linked(refund)).toBe(2_000)

    const outside = 'write outside the ledger scope'
    const scope = new Set([personal.ledger.id])
    const run = (sql: string, ...params: unknown[]) => () => linkLedgers(sqlite, scope, () => sqlite.prepare(sql).run(...params))
    // Nothing but links and transactions, and nothing of another ledger.
    expect(run("INSERT INTO tags (ledger_id, name) VALUES (?, 'x')", personal.ledger.id)).toThrow(outside)
    expect(run('UPDATE accounts SET notes = ? WHERE id = ?', 'x', w.chequing)).toThrow(outside)
    const theirs = addTx(family, w.visa, '2026-09-11', -1_000, 'Shop')
    expect(run('UPDATE transactions SET notes = ? WHERE id = ?', 'x', theirs)).toThrow(outside)
    expect(run("INSERT INTO transaction_links (kind, money_in_id, money_out_id, amount_minor) VALUES ('refund', ?, ?, 1)", refund, theirs)).toThrow(outside)
    run('UPDATE transaction_links SET amount_minor = 1_500 WHERE id = ?', id)()
    expect(w.linked(refund)).toBe(1_500)
  })
})

describe('a refund that moves with its account, its purchase staying', () => {
  it('keeps the link, counted in the purchase’s ledger, and changes or removes it from either ledger', () => {
    const w = refundWorld()
    const { personal, family, purchase, refund } = w
    const before = { counted: w.counted(personal), whole: w.whole(), balances: w.balances() }
    expect(before.counted).toEqual({ spent: { Groceries: 6_000 }, income: 0 })

    // The dry run says the link is kept, and changes nothing.
    expect(w.move(family, { dryRun: true }).removed).toMatchObject([{ moved: 1, links: 1 }])
    expect(getTransaction(personal, refund).links).toMatchObject([{ transactionId: purchase, ledger: null }])

    expect(w.move().removed).toMatchObject([{ moved: 1, links: 1 }])
    // The link is there with its amount, each record naming the other and its ledger.
    const link = { kind: 'refund', amountMinor: 2_000 }
    expect(getTransaction(family, refund).links).toEqual([{ ...link, id: expect.any(Number), transactionId: purchase, ledger: { slug: 'personal', name: 'Personal' } }])
    expect(getTransaction(personal, purchase).links).toEqual([{ ...link, id: expect.any(Number), transactionId: refund, ledger: { slug: 'family', name: 'Family' } }])
    // Each read with the record as its own ledger has it.
    expect(linkedTransactions(family, refund, w.across)).toMatchObject([{ link: { transactionId: purchase }, transaction: { id: purchase, amountMinor: -8_000, categoryId: w.groceries } }])
    expect(linkedTransactions(personal, purchase, w.across)).toMatchObject([{ link: { transactionId: refund }, transaction: { id: refund, amountMinor: 2_000 } }])
    // The purchase's category is reduced exactly as before, the refund is no income in Family, and it has Family's own category, as yours.
    expect(w.counted(personal)).toEqual(before.counted)
    expect(w.counted(family)).toEqual({ spent: {}, income: 0 })
    expect(getTransaction(family, refund)).toMatchObject({ categoryId: categoryId(family, 'Groceries'), categorySource: 'user', name: null })
    expect(categoryId(family, 'Groceries')).not.toBe(w.groceries)
    expect(w.linked(refund)).toBe(2_000)
    expect(w.whole()).toBe(before.whole)
    expect(w.balances()).toEqual(before.balances)
    expect(getAccount(family, w.savings).balanceMinor).toBe(102_000)
    w.sound()

    // The purchase's category and name change in Personal: nothing of Family's record follows.
    updateTransaction(personal, purchase, { categoryId: categoryId(personal, 'Dine out'), name: 'Boots' })
    expect(w.counted(personal)).toEqual({ spent: { 'Dine out': 6_000 }, income: 0 })
    expect(getTransaction(family, refund)).toMatchObject({ categoryId: categoryId(family, 'Groceries'), name: null })
    // And the refund has a name of its own.
    expect(updateTransaction(family, refund, { name: 'Money back' }).name).toBe('Money back')
    updateTransaction(personal, purchase, { categoryId: w.groceries })

    // A key limited to one ledger reads that the link is there and its amount, and nothing of the other record.
    const reduced = [{ ...link, id: expect.any(Number), transactionId: null, ledger: null }]
    expect(getTransaction(w.only(family), refund).links).toEqual(reduced)
    expect(getTransaction(w.only(personal), purchase).links).toEqual(reduced)
    expect(linkedTransactions(w.only(family), refund, w.across)).toEqual([])
    // It can't change or remove the link, from either side, nor delete the purchase, which would change Family's record.
    const everything = () => [w.linked(refund), getTransaction(family, refund), getTransaction(personal, purchase)]
    const was = everything()
    expect(status(() => setLinks(w.only(family), refund, [], w.across))).toEqual(NEEDS_BOTH)
    expect(status(() => setLinks(w.only(personal), purchase, [], w.across))).toEqual(NEEDS_BOTH)
    expect(status(() => setLinks(w.only(family), refund, [{ transactionId: purchase, kind: 'refund', amountMinor: 1_000 }], w.across))).toEqual(NEEDS_BOTH)
    expect(status(() => deleteTransaction(w.only(personal), purchase, w.across))).toEqual(NEEDS_BOTH)
    expect(everything()).toEqual(was)

    // The amount changes, from the money in's ledger: the rest of the refund counts in Family, in its own category.
    setLinks(family, refund, [{ transactionId: purchase, kind: 'refund', amountMinor: 1_500 }], w.across)
    expect(getTransaction(personal, purchase).links).toMatchObject([{ transactionId: refund, amountMinor: 1_500, ledger: { slug: 'family' } }])
    expect(w.counted(personal)).toEqual({ spent: { Groceries: 6_500 }, income: 0 })
    expect(w.counted(family)).toEqual({ spent: { Groceries: -500 }, income: 0 })
    expect(w.whole()).toBe(before.whole)
    expect(w.activity(personal).at(-1)).toBe('Sport Store -$80.00 on 2026-09-10 is linked as a refund with a record in Family for $15.00 now')
    // And back, from the purchase's ledger.
    setLinks(personal, purchase, [{ transactionId: refund, kind: 'refund', amountMinor: 2_000 }], w.across)
    expect(w.counted(personal)).toEqual(before.counted)
    expect(w.counted(family)).toEqual({ spent: {}, income: 0 })
    expect(w.activity(family).at(-1)).toBe('Sport Store $20.00 on 2026-09-15 is linked as a refund with a record in Personal for $20.00 now')
    w.sound()

    // Set together with others, it is refused in words.
    expect(status(() => setLinksTogether(family, [{ id: refund, links: [] }]))).toEqual({
      status: 400,
      message: 'Money back ($20.00 on 2026-09-15) is linked with a record in another ledger. Set its links by itself, not together with others.',
    })

    // Removed: each record counts whole in its own ledger again.
    setLinks(family, refund, [], w.across)
    expect(getTransaction(family, refund)).toMatchObject({ links: [], categoryId: categoryId(family, 'Groceries'), categorySource: 'user' })
    expect(getTransaction(personal, purchase).links).toEqual([])
    expect(w.linked(refund)).toBe(0)
    expect(w.counted(personal)).toEqual({ spent: { Groceries: 8_000 }, income: 0 })
    expect(w.counted(family)).toEqual({ spent: { Groceries: -2_000 }, income: 0 })
    expect(w.whole()).toBe(before.whole)
    expect(w.activity(personal).at(-1)).toBe('Sport Store -$80.00 on 2026-09-10 is no longer linked as a refund: its other record in Family was unlinked')
    w.sound()

    // A key that can't use the purchase's ledger hears of no record. Linked by hand again, it is the link the move left.
    const byHand = [{ transactionId: purchase, kind: 'refund' as const, amountMinor: 2_000 }]
    expect(status(() => setLinks(w.only(family), refund, byHand, w.across))).toEqual(MISSING)
    expect(getTransaction(family, refund).links).toEqual([])
    setLinks(family, refund, byHand, w.across)
    expect(getTransaction(family, refund)).toMatchObject({ links: [link], categoryId: categoryId(family, 'Groceries'), categorySource: 'user' })
    expect(w.counted(personal)).toEqual(before.counted)
    expect(w.counted(family)).toEqual({ spent: {}, income: 0 })
    expect(w.whole()).toBe(before.whole)
    w.sound()
  })

  it('makes the link one inside a ledger again when the purchase’s account follows', () => {
    const w = refundWorld()
    const { personal, family, purchase, refund } = w
    const before = w.whole()
    w.move()
    setSharing(personal, w.ctxOf, w.chequing, { ledgers: ['family'], home: 'family', rows: { personal: 'home' } }, { actor: TESTER, usable: null })
    // Both in Family: the refund follows its purchase again, in Family's category.
    const groceries = categoryId(family, 'Groceries')
    expect(getTransaction(family, refund)).toMatchObject({ links: [{ transactionId: purchase, amountMinor: 2_000, ledger: null }], categoryId: groceries, categorySource: 'linked' })
    expect(w.counted(family)).toEqual({ spent: { Groceries: 6_000 }, income: 0 })
    expect(w.counted(personal)).toEqual({ spent: {}, income: 0 })
    expect(w.whole()).toBe(before)
    w.sound()
  })
})

describe('a bill that moves with its account, the money in staying', () => {
  it('counts the payback in the bill’s new ledger, through deleting and restoring each side, and lets go when the bill is purged', () => {
    const w = paybackWorld()
    const { personal, family, bill, payback } = w
    const before = { counted: w.counted(personal), whole: w.whole(), balances: w.balances() }
    expect(before.counted).toEqual({ spent: { 'Dine out': 3_000 }, income: 0 })

    expect(w.move().removed).toMatchObject([{ moved: 1, links: 1 }])
    expect(getTransaction(personal, payback)).toMatchObject({
      links: [{ kind: 'payback', transactionId: bill, amountMinor: 3_000, ledger: { slug: 'family', name: 'Family' } }],
      // Its own category, which was the bill's when they were in one ledger: never Family's.
      categoryId: w.dineOut,
      categorySource: 'user',
    })
    expect(getTransaction(family, bill)).toMatchObject({ links: [{ kind: 'payback', transactionId: payback, amountMinor: 3_000, ledger: { slug: 'personal' } }], categoryId: categoryId(family, 'Dine out') })
    // The bill's category is reduced in Family exactly as it was in Personal, and Personal counts no income for the payback.
    expect(w.counted(family)).toEqual(before.counted)
    expect(w.counted(personal)).toEqual({ spent: {}, income: 0 })
    expect(w.whole()).toBe(before.whole)
    expect(w.balances()).toEqual(before.balances)
    w.sound()

    // The bill deleted: the link stays, and the payback counts in Personal until the bill is back.
    deleteTransaction(family, bill, w.across)
    expect(w.linked(payback)).toBe(0)
    expect(getTransaction(personal, payback).links).toHaveLength(1)
    expect(w.counted(family)).toEqual({ spent: {}, income: 0 })
    expect(w.counted(personal)).toEqual({ spent: { 'Dine out': -3_000 }, income: 0 })
    w.sound()
    restoreTransaction(family, bill)
    expect(w.linked(payback)).toBe(3_000)
    expect(w.counted(family)).toEqual(before.counted)
    expect(w.counted(personal)).toEqual({ spent: {}, income: 0 })

    // The payback deleted: the bill counts whole in Family until it is back.
    deleteTransaction(personal, payback, w.across)
    expect(w.counted(family)).toEqual({ spent: { 'Dine out': 6_000 }, income: 0 })
    expect(getTransaction(family, bill).links).toHaveLength(1)
    restoreTransaction(personal, payback)
    expect(w.counted(family)).toEqual(before.counted)
    expect(w.whole()).toBe(before.whole)
    w.sound()

    // A key limited to Family can't delete the bill: Personal's payback would count again.
    expect(status(() => deleteTransaction(w.only(family), bill, w.across))).toEqual(NEEDS_BOTH)
    expect(getTransaction(family, bill).links).toHaveLength(1)

    // Deleted and purged (the test's clock is behind the delete's, so the cutoff is far ahead): the link is let go first, in Personal too, whose activity says so.
    deleteTransaction(family, bill, w.across)
    expect(status(() => purgeDeleted(w.only(family), -1000, w.across))).toEqual(NEEDS_BOTH)
    purgeDeleted(family, -1000, w.across)
    expect(getTransaction(personal, payback)).toMatchObject({ links: [], categoryId: w.dineOut, categorySource: 'user' })
    expect(w.linked(payback)).toBe(0)
    expect(w.activity(personal).at(-1)).toBe('Jane e-Transfer $30.00 on 2026-09-14 is no longer linked as a payback: its other record in Family was deleted')
    expect(w.storage.sqlite.prepare('SELECT count(*) FROM transaction_links').pluck().get()).toBe(0)
    w.sound()
  })

  it('keeps a payback of several bills partly linked, one of them split into categories, and lets go of one when its account is deleted', () => {
    const w = world()
    const { personal, family } = w
    const dineOut = categoryId(personal, 'Dine out')
    // Dinner on Savings, split into two categories, and lunch on Chequing. Jane pays back part of each, and $10 more.
    const dinner = addTx(personal, w.savings, '2026-09-12', -6_000, 'Bistro')
    setParts(personal, dinner, [
      { categoryId: dineOut, amountMinor: -4_000 },
      { categoryId: categoryId(personal, 'Groceries'), amountMinor: -2_000 },
    ])
    const lunch = addTx(personal, w.chequing, '2026-09-13', -3_000, 'Cafe', { categoryId: dineOut })
    const payback = addTx(personal, w.chequing, '2026-09-22', 5_000, 'Jane e-Transfer')
    setLinks(personal, payback, [
      { transactionId: dinner, kind: 'payback', amountMinor: 3_000 },
      { transactionId: lunch, kind: 'payback', amountMinor: 1_000 },
    ])
    const before = { counted: w.counted(personal), whole: w.whole(), balances: w.balances() }
    expect(before.counted).toEqual({ spent: { 'Dine out': 4_000, Groceries: 1_000 }, income: 1_000 })

    expect(w.move().removed).toMatchObject([{ moved: 1, links: 1 }])
    // Both links, in the order they were made, with their amounts.
    expect(getTransaction(personal, payback)).toMatchObject({
      links: [
        { kind: 'payback', transactionId: dinner, amountMinor: 3_000, ledger: { slug: 'family', name: 'Family' } },
        { kind: 'payback', transactionId: lunch, amountMinor: 1_000, ledger: null },
      ],
      categoryId: null,
    })
    // Dinner's parts are reduced in Family as they were in Personal, lunch stays reduced in Personal, and the $10 is Personal's income still.
    expect(w.counted(family)).toEqual({ spent: { 'Dine out': 2_000, Groceries: 1_000 }, income: 0 })
    expect(w.counted(personal)).toEqual({ spent: { 'Dine out': 2_000 }, income: 1_000 })
    expect(w.whole()).toBe(before.whole)
    expect(w.balances()).toEqual(before.balances)
    w.sound()

    // What's left of the payback to link counts its link in Family: no more than $10 can go to lunch.
    expect(status(() => setLinks(personal, lunch, [{ transactionId: payback, kind: 'payback', amountMinor: 2_500 }], w.across))).toMatchObject({
      status: 400,
      message: 'Only $20.00 of Jane e-Transfer ($50.00 on 2026-09-22) is left to pay back.',
    })

    // A key limited to Family can't delete Savings, which would let go of Personal's payback.
    expect(status(() => deleteAccount(w.only(family), w.ctxOf, w.savings, [family.ledger.id], TESTER))).toEqual(NEEDS_BOTH)
    // Savings is deleted in Family: dinner goes, its link is let go in Personal first, and the payback keeps lunch's.
    deleteAccount(family, w.ctxOf, w.savings, null, TESTER)
    expect(getTransaction(personal, payback).links).toMatchObject([{ transactionId: lunch, amountMinor: 1_000, ledger: null }])
    expect(w.linked(payback)).toBe(1_000)
    expect(w.counted(personal)).toEqual({ spent: { 'Dine out': 2_000 }, income: 4_000 })
    expect(w.counted(family)).toEqual({ spent: {}, income: 0 })
    expect(w.activity(personal).at(-1)).toBe('Jane e-Transfer $50.00 on 2026-09-22 is no longer linked as a payback: its other record in Family went with its account')
    expectNoCrossLedgerReferences(w.storage)
    expect(w.storage.sqlite.pragma('foreign_key_check')).toEqual([])
  })
})

describe('a record in the trash whose account moves', () => {
  it('keeps the link of a deleted bill, which counts again in its new ledger once the bill is restored', () => {
    const w = paybackWorld()
    const { personal, family, bill, payback } = w
    deleteTransaction(personal, bill, w.across)
    expect(w.move(family, { dryRun: true }).removed).toMatchObject([{ moved: 0, sentAsDeleted: 1, links: 1 }])
    expect(w.move().removed).toMatchObject([{ moved: 0, sentAsDeleted: 1, links: 1 }])
    expect(getTransaction(personal, payback).links).toMatchObject([{ kind: 'payback', transactionId: bill, amountMinor: 3_000, ledger: { slug: 'family' } }])
    expect(w.linked(payback)).toBe(0)
    w.sound()
    expect(restoreTransaction(family, bill, w.across)).toMatchObject({ categoryId: categoryId(family, 'Dine out'), links: [{ kind: 'payback', transactionId: payback, amountMinor: 3_000 }] })
    expect(w.linked(payback)).toBe(3_000)
    expect([w.counted(family), w.counted(personal)]).toEqual([{ spent: { 'Dine out': 3_000 }, income: 0 }, { spent: {}, income: 0 }])
    w.sound()
  })

  it('keeps the link of deleted money in, which pays its bill back again once it is restored', () => {
    const w = refundWorld()
    const { personal, family, purchase, refund } = w
    deleteTransaction(personal, refund, w.across)
    expect(w.move().removed).toMatchObject([{ moved: 0, sentAsDeleted: 1, links: 1 }])
    expect(w.counted(personal)).toEqual({ spent: { Groceries: 8_000 }, income: 0 })
    w.sound()
    expect(restoreTransaction(family, refund, w.across).links).toMatchObject([{ kind: 'refund', transactionId: purchase, amountMinor: 2_000, ledger: { slug: 'personal' } }])
    expect(w.linked(refund)).toBe(2_000)
    expect([w.counted(personal), w.counted(family)]).toEqual([{ spent: { Groceries: 6_000 }, income: 0 }, { spent: {}, income: 0 }])
    w.sound()
  })
})

describe('money in that refunds two purchases', () => {
  it('keeps the name you gave it when one of its purchases moves, and when it moves itself', () => {
    const w = world()
    const { personal, family, chequing, savings } = w
    const boots = addTx(personal, chequing, '2026-09-10', -8_000, 'Sport Store')
    const socks = addTx(personal, savings, '2026-09-11', -4_000, 'Sport Store')
    updateTransaction(personal, boots, { name: 'Boots' })
    updateTransaction(personal, socks, { name: 'Socks' })
    const back = addTx(personal, chequing, '2026-09-15', 3_000, 'Sport Store')
    const here = addTx(personal, savings, '2026-09-16', 3_000, 'Sport Store')
    for (const id of [back, here]) {
      setLinks(personal, id, [{ transactionId: socks, kind: 'refund', amountMinor: 1_000 }, { transactionId: boots, kind: 'refund', amountMinor: 2_000 }])
      updateTransaction(personal, id, { name: 'Both back' })
    }
    w.move()
    expect(getTransaction(personal, back)).toMatchObject({ name: 'Both back', links: [{ transactionId: socks }, { transactionId: boots }] })
    expect(getTransaction(family, here)).toMatchObject({ name: 'Both back', links: [{ transactionId: socks }, { transactionId: boots }] })
    w.sound()
  })
})

describe('a ledger that goes', () => {
  it('lets go of its links with other ledgers’ records when it is deleted', () => {
    const w = refundWorld()
    const { personal, trip, purchase, refund } = w
    w.move(trip)
    expect(getTransaction(trip, refund).links).toMatchObject([{ transactionId: purchase, ledger: { slug: 'personal' } }])
    // A key that can't use Personal is refused, and nothing changes.
    expect(status(() => w.storage.registry.remove(trip.ledger.id, { allowed: new Set([trip.ledger.id]), actor: TESTER }))).toEqual(NEEDS_BOTH)
    expect(getTransaction(personal, purchase).links).toHaveLength(1)

    const { changes } = w.storage.registry.remove(trip.ledger.id, { actor: TESTER })
    expect(changes).toContain('1 refund or payback link with a record in another ledger is unlinked. The other ledger’s records stay there, and money in among them counts again.')
    expect(getTransaction(personal, purchase).links).toEqual([])
    expect(w.counted(personal)).toEqual({ spent: { Groceries: 8_000 }, income: 0 })
    expect(w.activity(personal).at(-1)).toBe('Sport Store -$80.00 on 2026-09-10 is no longer linked as a refund: its other record in Trip went with the ledger')
    expectNoCrossLedgerReferences(w.storage)
    expect(w.storage.sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it('lets go of them when its data is erased, and the money in another ledger holds counts again', () => {
    const w = paybackWorld()
    const { personal, trip, bill, payback } = w
    w.move(trip)
    expect(getTransaction(personal, payback).links).toMatchObject([{ transactionId: bill, ledger: { slug: 'trip', name: 'Trip' } }])
    expect(w.counted(trip)).toEqual({ spent: { 'Dine out': 3_000 }, income: 0 })

    const { changes } = eraseAll(w.storage, trip, { actor: TESTER })
    expect(changes).toContain('1 refund or payback link with a record in another ledger is unlinked. The other ledger’s records stay there, and money in among them counts again.')
    // Trip is on the shared list, so the payback had the bill's category already: it keeps it, as yours.
    expect(getTransaction(personal, payback)).toMatchObject({ links: [], categoryId: w.dineOut, categorySource: 'user' })
    expect(w.linked(payback)).toBe(0)
    expect(w.counted(personal)).toEqual({ spent: { 'Dine out': -3_000 }, income: 0 })
    expect(w.activity(personal).at(-1)).toBe('Jane e-Transfer $30.00 on 2026-09-14 is no longer linked as a payback: its other record in Trip went with the ledger’s data')
    expectNoCrossLedgerReferences(w.storage)
    expect(w.storage.sqlite.pragma('foreign_key_check')).toEqual([])
  })
})

describe('what reads a link across ledgers', () => {
  it('the list’s day totals count it in the bill’s ledger, as the reports do', () => {
    const w = paybackWorld()
    const { personal, family } = w
    const days = (ctx: AppContext) => listTransactionDays(ctx, { from: '2026-09-01', to: '2026-09-30' }).days.reduce((sum, d) => sum + d.spentMinor - d.incomeMinor, 0)
    expect([days(personal), days(family)]).toEqual([3_000, 0])
    w.move()
    expect(w.counted(family)).toEqual({ spent: { 'Dine out': 3_000 }, income: 0 })
    expect([days(personal), days(family)]).toEqual([0, 3_000])
    // On the bill's day, as the money in is no row of this list.
    expect(listTransactionDays(family, { from: '2026-09-01', to: '2026-09-30' }).days).toEqual([{ date: '2026-09-12', count: 1, totalMinor: -6_000, spentMinor: 3_000, incomeMinor: 0 }])
  })

  it('a bill’s share is less the money in another ledger holds', () => {
    const w = paybackWorld()
    const of = (ctx: AppContext) => purchases(ctx, { from: '2026-09-01', to: '2026-09-30' }).items.map((i) => ({ id: i.transaction.id, inRange: i.inRangeMinor, share: i.shareMinor }))
    const before = of(w.personal)
    expect(before).toEqual([{ id: w.bill, inRange: 3_000, share: 3_000 }])
    w.move()
    expect(of(w.family)).toEqual(before)
    // An amount condition goes by the same share.
    const over = (min: number) => purchases(w.family, { from: '2026-09-01', to: '2026-09-30', filter: { v: 1, spending: { only: [{ field: 'amount', min }], filterOut: [], picked: [], keep: [] } } }).items.length
    expect([over(3_000), over(3_001)]).toEqual([1, 0])
  })

  it('the matcher and the records offered for a link count what another ledger’s money in took of a purchase', () => {
    const w = world()
    const { personal, family, visa } = w
    const purchase = addTx(personal, visa, '2026-09-10', -8_000, 'Sport Store', { categoryId: categoryId(personal, 'Groceries'), origin: 'sync' })
    const refund = addTx(personal, visa, '2026-09-15', 6_000, 'Sport Store', { origin: 'sync' })
    setLinks(personal, refund, [{ transactionId: purchase, kind: 'refund', amountMinor: 6_000 }])
    moveTransactions(personal, w.ctxOf, { ids: [refund], to: family.ledger.id }, TESTER)
    const credit = addTx(personal, visa, '2026-09-20', 5_000, 'Sport Store', { origin: 'sync' })
    matchTransactions(personal)
    expect(getTransaction(personal, purchase).links).toMatchObject([{ transactionId: refund, amountMinor: 6_000, ledger: { slug: 'family' } }])
    expect(linkCandidates(personal, credit, { kind: 'refund' })).toMatchObject([{ transaction: { id: purchase }, leftMinor: 2_000 }])
    w.sound()
  })

  it('the records offered for a link count what money in pays back in another ledger', () => {
    const w = world()
    const { personal } = w
    const bill = addTx(personal, w.savings, '2026-09-12', -6_000, 'Bistro')
    const payback = addTx(personal, w.chequing, '2026-09-14', 5_000, 'Jane e-Transfer')
    setLinks(personal, payback, [{ transactionId: bill, kind: 'payback', amountMinor: 3_000 }])
    w.move()
    const lunch = addTx(personal, w.chequing, '2026-09-13', -2_000, 'Cafe')
    // $20.00 of the payback is left, which is all of the lunch.
    expect(linkCandidates(personal, lunch, { kind: 'payback' })).toMatchObject([{ transaction: { id: payback }, leftMinor: 2_000, likely: true }])
    expect(linkCandidates(personal, payback, { kind: 'payback' })).toMatchObject([{ transaction: { id: lunch }, leftMinor: 2_000, likely: true }])
  })

  it('a bill is offered the money in it is linked with already, with that link set aside', () => {
    const { personal, savings, chequing } = world()
    const bill = addTx(personal, savings, '2026-09-12', -5_000, 'Bistro')
    const part = addTx(personal, chequing, '2026-09-14', 5_000, 'Jane e-Transfer')
    const whole = addTx(personal, chequing, '2026-09-13', 1_000, 'Sam e-Transfer')
    setLinks(personal, bill, [
      { transactionId: part, kind: 'payback', amountMinor: 2_000 },
      { transactionId: whole, kind: 'payback', amountMinor: 1_000 },
    ])
    const left = new Map(linkCandidates(personal, bill, { kind: 'payback' }).map((c) => [c.transaction.id, c.leftMinor]))
    expect([left.get(part), left.get(whole)]).toEqual([5_000, 1_000])
  })
})

describe('money in linked in full to a bill another ledger holds', () => {
  it('stays in its ledger’s list under a filter, and is in no label’s list, as it counts in the bill’s ledger', () => {
    const w = world()
    const { personal } = w
    leaveSharedList(personal)
    const dineOut = categoryId(personal, 'Dine out')
    const bill = addTx(personal, w.savings, '2026-09-12', -6_000, 'Bistro', { categoryId: dineOut })
    const payback = addTx(personal, w.chequing, '2026-09-14', 3_000, 'Jane e-Transfer')
    setLinks(personal, payback, [{ transactionId: bill, kind: 'payback', amountMinor: 3_000 }])
    const fun = createLabel(personal, { name: 'Fun' }).id
    applyLabel(personal, fun, { add: [dineOut], remove: [] })
    const filter = { v: 1, spending: { only: [], filterOut: [{ when: [{ field: 'payee' as const, keys: ['nobody'] }] }], picked: [], keep: [] } }
    const listed = (q: { labelId?: number; side?: string; filter?: object }) => listTransactions(personal, transactionQuerySchema.parse({ ...q, filter: q.filter && JSON.stringify(q.filter) })).items.map((t) => t.id)
    expect([listed({ filter }), listed({ labelId: fun })]).toEqual([[payback, bill], [payback, bill]])
    w.move()
    expect(getTransaction(personal, payback)).toMatchObject({ categoryId: dineOut, categorySource: 'user' })
    expect([listed({ filter }), listed({ labelId: fun }), listed({ filter, side: 'income' })]).toEqual([[payback], [], []])
    expect(w.counted(personal)).toEqual({ spent: {}, income: 0 })
  })
})

describe('a key limited to the money in’s ledger', () => {
  it('can’t change what the bill’s ledger counts: deleting, restoring, Not counted, its date or its amount', () => {
    const w = paybackWorld()
    const { personal, family, bill, payback } = w
    w.move()
    const mine = w.only(personal)
    const plain = addTx(personal, w.chequing, '2026-09-19', -1_234, 'Cafe')
    const before = w.counted(family)
    expect(before).toEqual({ spent: { 'Dine out': 3_000 }, income: 0 })
    expect(status(() => deleteTransaction(mine, payback, w.across))).toEqual(NEEDS_BOTH)
    expect(status(() => updateTransaction(mine, payback, { notCounted: true }, w.across))).toEqual(NEEDS_BOTH)
    expect(status(() => updateTransaction(mine, payback, { date: '2026-10-02' }, w.across))).toEqual(NEEDS_BOTH)
    expect(status(() => updateTransaction(mine, payback, { amountMinor: 3_500 }, w.across))).toEqual(NEEDS_BOTH)
    // All of a bulk change or none: the record before the refused one is left as it was.
    expect(status(() => bulkUpdate(mine, { ids: [plain, payback], notCounted: true }, w.across))).toEqual(NEEDS_BOTH)
    expect(status(() => bulkUpdate(mine, { ids: [plain, payback], delete: true }, w.across))).toEqual(NEEDS_BOTH)
    expect(getTransaction(personal, plain)).toMatchObject({ notCounted: false })
    expect(getTransaction(personal, payback)).toMatchObject({ notCounted: false, date: '2026-09-14', amountMinor: 3_000 })
    expect(w.counted(family)).toEqual(before)
    // What is its own record's alone it can still change, and so can a key limited to the bill's ledger its bill.
    expect(updateTransaction(mine, payback, { notes: 'half' }, w.across)).toMatchObject({ notes: 'half' })
    expect(updateTransaction(w.only(family), bill, { notes: 'dinner', date: '2026-09-13' }, w.across)).toMatchObject({ date: '2026-09-13' })

    deleteTransaction(personal, payback, w.across)
    expect(w.counted(family)).toEqual({ spent: { 'Dine out': 6_000 }, income: 0 })
    expect(status(() => restoreTransaction(mine, payback, w.across))).toEqual(NEEDS_BOTH)
    expect(w.counted(family)).toEqual({ spent: { 'Dine out': 6_000 }, income: 0 })
    restoreTransaction(personal, payback, w.across)
    expect(w.counted(family)).toEqual(before)
    w.sound()
  })

  it('reads in its ledger’s activity nothing of the other ledger that the record hides from it', () => {
    const w = paybackWorld()
    const { personal, bill, payback } = w
    w.move()
    const before = getTransaction(personal, payback)
    setLinks(personal, payback, [{ transactionId: bill, kind: 'payback', amountMinor: 2_000 }], w.across)
    recordActivity(personal, TESTER, { action: 'update', entity: 'transaction', entityId: payback, summary: 'Linked', ...diff(before, getTransaction(personal, payback))! })
    const read = (ctx: AppContext) => listActivity(ctx, activityQuerySchema.parse({})).items[0]!
    const whole = { transactionId: bill, amountMinor: 2_000, ledger: { slug: 'family', name: 'Family' } }
    expect(read(personal)).toMatchObject({ before: { links: [{ ...whole, amountMinor: 3_000 }] }, after: { links: [whole] } })
    const hidden = { transactionId: null, amountMinor: 2_000, ledger: null }
    expect(read(w.only(personal))).toMatchObject({ before: { links: [{ ...hidden, amountMinor: 3_000 }] }, after: { links: [hidden] } })
    expect(getTransaction(w.only(personal), payback).links).toMatchObject([hidden])
  })
})

describe('a refund or payback linked by hand with a record another ledger holds', () => {
  /** Family has an account of its own, Joint. */
  function handWorld(llm?: LlmCategorizer) {
    const w = world(llm)
    return { ...w, joint: makeAccount(w.family, 'Joint', 'chequing', 50_000) }
  }
  const PERSONAL = { slug: 'personal', name: 'Personal' }
  const FAMILY = { slug: 'family', name: 'Family' }

  it('links a refund from either side, counted in the purchase’s ledger as after a move', () => {
    const w = handWorld()
    const { personal, family } = w
    const purchase = addTx(personal, w.chequing, '2026-09-10', -8_000, 'Sport Store', { categoryId: w.categoryOf(personal, 'Groceries') })
    const mine = w.categoryOf(family, 'Groceries')
    const refund = addTx(family, w.joint, '2026-09-15', 2_000, 'Sport Store', { categoryId: mine })
    const before = { personal: w.counted(personal), family: w.counted(family), whole: w.whole() }
    expect(before).toMatchObject({ personal: { spent: { Groceries: 8_000 } }, family: { spent: { Groceries: -2_000 } } })

    // Offered with its ledger, as that ledger has it. Not without the other ledgers' contexts, nor to a key limited to this ledger.
    const offered = linkCandidates(family, refund, { kind: 'refund' }, w.across)
    expect(offered).toMatchObject([{ transaction: { id: purchase, categoryId: w.categoryOf(personal, 'Groceries'), accountId: w.chequing }, ledger: PERSONAL, likely: true, leftMinor: 8_000 }])
    expect(linkCandidates(family, refund, { kind: 'refund' })).toEqual([])
    expect(linkCandidates(w.only(family), refund, { kind: 'refund' }, w.across)).toEqual([])
    // By this ledger's categories: this ledger's records only.
    expect(linkCandidates(family, refund, { kind: 'refund', categoryId: ['none', mine] }, w.across)).toEqual([])

    // A key limited to this ledger hears of no record, and without the other ledger's context nobody does.
    const byHand = [{ transactionId: purchase, kind: 'refund' as const, amountMinor: 2_000 }]
    expect(status(() => setLinks(w.only(family), refund, byHand, w.across))).toEqual(MISSING)
    expect(status(() => setLinks(family, refund, byHand))).toEqual(MISSING)
    expect(status(() => setLinks(w.only(personal), purchase, [{ transactionId: refund, kind: 'refund', amountMinor: 2_000 }], w.across))).toEqual(MISSING)

    const linkedSo = () => {
      expect(getTransaction(family, refund)).toMatchObject({
        links: [{ kind: 'refund', transactionId: purchase, amountMinor: 2_000, ledger: PERSONAL }],
        // Its own category: never one of Personal's.
        categoryId: mine,
        categorySource: 'user',
      })
      expect(getTransaction(personal, purchase).links).toMatchObject([{ kind: 'refund', transactionId: refund, amountMinor: 2_000, ledger: FAMILY }])
      expect(w.linked(refund)).toBe(2_000)
      expect(w.counted(personal)).toEqual({ spent: { Groceries: 6_000 }, income: 0 })
      expect(w.counted(family)).toEqual({ spent: {}, income: 0 })
      expect(w.whole()).toBe(before.whole)
      w.sound()
    }
    const unlinkedSo = () => {
      expect(getTransaction(family, refund)).toMatchObject({ links: [], categoryId: mine, categorySource: 'user' })
      expect(getTransaction(personal, purchase).links).toEqual([])
      expect(w.counted(personal)).toEqual(before.personal)
      expect(w.counted(family)).toEqual(before.family)
      w.sound()
    }

    // From the money in.
    setLinks(family, refund, byHand, w.across)
    linkedSo()
    expect(w.activity(personal).at(-1)).toBe('Sport Store -$80.00 on 2026-09-10 is linked as a refund with a record in Family for $20.00 now')
    // Changing it needs both ledgers.
    expect(status(() => setLinks(w.only(family), refund, [], w.across))).toEqual(NEEDS_BOTH)
    expect(status(() => setLinks(w.only(personal), purchase, [], w.across))).toEqual(NEEDS_BOTH)
    linkedSo()
    // Unlinked, from the purchase.
    setLinks(personal, purchase, [], w.across)
    unlinkedSo()
    expect(w.activity(family).at(-1)).toBe('Sport Store $20.00 on 2026-09-15 is no longer linked as a refund: its other record in Personal was unlinked')

    // From the purchase.
    setLinks(personal, purchase, [{ transactionId: refund, kind: 'refund', amountMinor: 2_000 }], w.across)
    linkedSo()
    expect(w.activity(family).at(-1)).toBe('Sport Store $20.00 on 2026-09-15 is linked as a refund with a record in Personal for $20.00 now')
    setLinks(family, refund, [], w.across)
    unlinkedSo()
  })

  it('links a payback from either side, and it no longer looks like a transfer', () => {
    const w = handWorld()
    const { personal, family } = w
    const bill = addTx(family, w.joint, '2026-09-12', -6_000, 'Bistro', { categoryId: w.categoryOf(family, 'Dine out') })
    const payback = addTx(personal, w.chequing, '2026-09-14', 3_000, 'Jane e-Transfer')
    const before = { personal: w.counted(personal), family: w.counted(family), whole: w.whole() }
    expect(before).toEqual({ personal: { spent: {}, income: 3_000 }, family: { spent: { 'Dine out': 6_000 }, income: 0 }, whole: 3_000 })

    // Offered from both sides.
    expect(linkCandidates(personal, payback, { kind: 'payback' }, w.across)).toMatchObject([{ transaction: { id: bill }, ledger: FAMILY, likely: true, leftMinor: 6_000 }])
    expect(linkCandidates(family, bill, { kind: 'payback' }, w.across)).toMatchObject([{ transaction: { id: payback }, ledger: PERSONAL, likely: true, leftMinor: 3_000 }])

    const linkedSo = () => {
      expect(getTransaction(personal, payback)).toMatchObject({ links: [{ kind: 'payback', transactionId: bill, amountMinor: 3_000, ledger: FAMILY }], categoryId: null, categorySource: null, transferHint: false, needsReview: false })
      expect(getTransaction(family, bill).links).toMatchObject([{ kind: 'payback', transactionId: payback, amountMinor: 3_000, ledger: PERSONAL }])
      expect(w.counted(family)).toEqual({ spent: { 'Dine out': 3_000 }, income: 0 })
      expect(w.counted(personal)).toEqual({ spent: {}, income: 0 })
      expect(w.whole()).toBe(before.whole)
      w.sound()
    }
    // From the money in, which looked like a transfer: linked, it's a payback.
    personal.q.run('UPDATE transactions SET transfer_hint = 1, needs_review = 1 WHERE ledger_id = @ledger AND id = ?', payback)
    setLinks(personal, payback, [{ transactionId: bill, kind: 'payback', amountMinor: 3_000 }], w.across)
    linkedSo()
    expect(w.activity(family).at(-1)).toBe('Bistro -$60.00 on 2026-09-12 is linked as a payback with a record in Personal for $30.00 now')
    setLinks(family, bill, [], w.across)
    expect(w.counted(personal)).toEqual(before.personal)
    expect(w.counted(family)).toEqual(before.family)
    expect(w.activity(personal).at(-1)).toBe('Jane e-Transfer $30.00 on 2026-09-14 is no longer linked as a payback: its other record in Family was unlinked')

    // From the bill.
    personal.q.run('UPDATE transactions SET transfer_hint = 1, needs_review = 1 WHERE ledger_id = @ledger AND id = ?', payback)
    setLinks(family, bill, [{ transactionId: payback, kind: 'payback', amountMinor: 3_000 }], w.across)
    linkedSo()
    expect(w.activity(personal).at(-1)).toBe('Jane e-Transfer $30.00 on 2026-09-14 is linked as a payback with a record in Family for $30.00 now')
    // The offer counts what is left of each, whichever ledger holds its links.
    const more = addTx(personal, w.chequing, '2026-09-15', 1_000, 'Sam e-Transfer')
    expect(linkCandidates(personal, more, { kind: 'payback' }, w.across)).toMatchObject([{ transaction: { id: bill }, ledger: FAMILY, leftMinor: 3_000 }])
  })

  it('keeps AI from marking linked money in as a transfer again', async () => {
    const w = handWorld(async () => ({ category: OWN_TRANSFER, confidence: 0.9, slot: 'primary', model: 'm' }))
    const { personal, family } = w
    const bill = addTx(family, w.joint, '2026-09-12', -6_000, 'Bistro', { categoryId: w.categoryOf(family, 'Dine out') })
    const payback = addTx(personal, w.chequing, '2026-09-14', 3_000, 'Jane e-Transfer')
    const loose = addTx(personal, w.chequing, '2026-09-14', 3_000, 'Sam e-Transfer')
    personal.q.run("UPDATE transactions SET origin = 'sync' WHERE ledger_id = @ledger AND id IN (?, ?)", payback, loose)
    setLinks(personal, payback, [{ transactionId: bill, kind: 'payback', amountMinor: 3_000 }], w.across)
    await categorizeUncategorized(personal, { ids: [payback, loose] })
    // The one with no link is marked, so AI did answer. The linked one still counts in the bill's ledger.
    expect(getTransaction(personal, loose)).toMatchObject({ transferHint: true, needsReview: true })
    expect(getTransaction(personal, payback)).toMatchObject({ transferHint: false, needsReview: false, categoryId: null })
    expect(w.counted(family)).toEqual({ spent: { 'Dine out': 3_000 }, income: 0 })
  })

  it('refuses what it refuses inside a ledger, an archived ledger, and several together', () => {
    const w = handWorld()
    const { personal, family, trip } = w
    const bill = addTx(family, w.joint, '2026-09-12', -6_000, 'Bistro')
    const payback = addTx(personal, w.chequing, '2026-09-14', 3_000, 'Jane e-Transfer')
    const other = addTx(personal, w.chequing, '2026-09-14', 4_000, 'Sam e-Transfer')
    const link = (amountMinor = 3_000, transactionId = bill) => [{ transactionId, kind: 'payback' as const, amountMinor }]

    // Several money in together stay inside one ledger. A key limited to this ledger hears of no record.
    const together = [{ id: payback, links: link() }, { id: other, links: link(1_000) }]
    expect(status(() => setLinksTogether(personal, together))).toEqual({
      status: 400,
      message: 'One of these records is in Family. A record in another ledger is linked from one record at a time, not several together.',
    })
    expect(status(() => setLinksTogether(w.only(personal), together))).toEqual(MISSING)

    // More than is left of the bill.
    setLinks(personal, other, link(4_000), w.across)
    expect(status(() => setLinks(personal, payback, link(), w.across))).toEqual({ status: 400, message: 'Only $20.00 of Bistro (-$60.00 on 2026-09-12) is left to pay back.' })
    expect(status(() => setLinks(family, bill, [...link(4_000, other), ...link(3_000, payback)], w.across))).toEqual({ status: 400, message: 'That’s $70.00, more than the $60.00 it cost.' })
    setLinks(personal, other, [], w.across)

    // Another currency, and it isn't offered.
    family.q.run("UPDATE transactions SET currency = 'USD' WHERE ledger_id = @ledger AND id = ?", bill)
    expect(status(() => setLinks(personal, payback, link(), w.across))).toEqual({ status: 400, message: 'Bistro (-US$60.00 on 2026-09-12) is in another currency.' })
    expect(linkCandidates(personal, payback, { kind: 'payback' }, w.across)).toEqual([])
    family.q.run("UPDATE transactions SET currency = 'CAD' WHERE ledger_id = @ledger AND id = ?", bill)

    // A deleted record is one that doesn't exist, and isn't offered.
    deleteTransaction(family, bill, w.across)
    expect(status(() => setLinks(personal, payback, link(), w.across))).toEqual(MISSING)
    expect(status(() => setLinksTogether(personal, together))).toEqual(MISSING)
    expect(linkCandidates(personal, payback, { kind: 'payback' }, w.across)).toEqual([])
    restoreTransaction(family, bill)

    // A record in an archived ledger: not offered, and refused in words.
    const far = addTx(trip, makeAccount(trip, 'Cash', 'cash'), '2026-09-12', -3_000, 'Hostel')
    expect(linkCandidates(personal, payback, { kind: 'payback' }, w.across).map((c) => [c.transaction.id, c.ledger?.slug])).toEqual([[bill, 'family'], [far, 'trip']])
    w.storage.registry.update(trip.ledger.id, { archived: true })
    expect(linkCandidates(personal, payback, { kind: 'payback' }, w.across).map((c) => c.transaction.id)).toEqual([bill])
    expect(status(() => setLinks(personal, payback, link(3_000, far), w.across))).toEqual({ status: 400, message: 'Trip is archived. Restore it to link a record there.' })
    expect(status(() => setLinks(w.only(personal), payback, link(3_000, far), w.across))).toEqual(MISSING)

    // A bill can't pay a bill back.
    expect(status(() => setLinks(family, bill, link(1_000, addTx(personal, w.chequing, '2026-09-13', -500, 'Cafe')), w.across))).toEqual({
      status: 400,
      message: 'Only money in can pay back a purchase or bill.',
    })

    // Nothing was linked by any of it.
    expect(getTransaction(personal, payback).links).toEqual([])
    expect(getTransaction(family, bill).links).toEqual([])
    w.sound()
  })

  it('offers this ledger’s first, then up to 20 of each other ledger, ranked the same way', () => {
    const w = handWorld()
    const { personal, family } = w
    const payback = addTx(personal, w.chequing, '2026-09-14', 3_000, 'Jane e-Transfer')
    // In Personal: one that doesn't fit. In Family: 24 that don't fit, and one that does, the oldest.
    const here = addTx(personal, w.savings, '2026-09-13', -7_100, 'Corner Cafe')
    const fits = addTx(family, w.joint, '2026-08-20', -6_000, 'Bistro')
    const rest = Array.from({ length: 24 }, (_, i) => addTx(family, w.joint, `2026-09-${String(i + 1).padStart(2, '0')}`, -7_100 - i, 'Corner Cafe'))
    const offered = linkCandidates(personal, payback, { kind: 'payback' }, w.across)
    expect(offered.map((c) => c.ledger?.slug ?? null)).toEqual([null, ...Array.from({ length: 20 }, () => 'family')])
    expect(offered.slice(0, 2)).toMatchObject([
      { transaction: { id: here }, likely: false },
      { transaction: { id: fits }, likely: true },
    ])
    // Then the nearest to its date, the newer of two as near first.
    expect(offered.slice(2, 5).map((c) => c.transaction.id)).toEqual([rest[13], rest[14], rest[12]])
    // Searched, at any date, in every ledger.
    expect(linkCandidates(personal, payback, { kind: 'payback', q: 'bistro' }, w.across).map((c) => [c.transaction.id, c.ledger])).toEqual([[fits, FAMILY]])
    expect(linkCandidates(personal, payback, { kind: 'payback', q: 'corner' }, w.across)).toHaveLength(21)
  })
})
