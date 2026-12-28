import { describe, expect, it } from 'vitest'
import { recurringCreateSchema, transactionCreateSchema } from '@chipmunk/shared'
import { categoryId, makeAccount } from '../test/helpers'
import { expectNoCrossLedgerReferences, expectPartsSumToAccount, sharedWorld, TESTER } from '../test/shared-accounts'
import { addTx } from '../test/transaction-twins'
import { ledgerRows } from '../test/world'
import { getAccount, listAccounts, setBalance, updateAccount } from './accounts'
import { BankService } from './bank/service'
import { leaveSharedList } from './catalog'
import { createCategory } from './categories'
import type { AppContext } from './context'
import { setLinks } from './links'
import { MOVE_LIMIT, moveTransactions } from './moves'
import { applyAnswers } from './questions'
import { addPayment, createRecurring, listRecurring } from './recurring'
import { periodSummary } from './reports'
import { addMember, setSharing, type SharingInput } from './sharing'
import { createTransaction, deleteTransaction, getTransaction, restoreTransaction, updateTransaction, type Across } from './transactions'

/**
 * Moving an account to another ledger (.claude/plans/move-account.md): Personal has Chequing,
 * Savings and the credit card Visa, which it shares with Family, and Family has Joint. Family is on
 * its own category list, so each ledger's transfer category is another row. Trip has nothing.
 */
function world(opts: Parameters<typeof sharedWorld>[0] = {}) {
  const w = sharedWorld({ now: '2026-09-25T12:00:00Z', ...opts })
  const { personal, family, storage } = w
  leaveSharedList(family)
  const chequing = makeAccount(personal, 'Chequing', 'chequing', 500_000)
  const savings = makeAccount(personal, 'Savings', 'savings', 100_000)
  const joint = makeAccount(family, 'Joint', 'chequing')
  const across: Across = { ctxOf: storage.ctxOf, actor: TESTER }
  /** A record as a bank sends it. */
  const bank = (ctx: AppContext, accountId: number, amountMinor: number, date = '2026-09-20') => addTx(ctx, accountId, date, amountMinor, 'TRANSFER', { origin: 'sync' })
  const set = (ctx: AppContext, accountId: number, input: SharingInput, more: { dryRun?: boolean; usable?: string[] | null } = {}) =>
    setSharing(ctx, w.ctxOf, accountId, input, { dryRun: more.dryRun, actor: TESTER, usable: more.usable ?? null })
  /** The account goes from Personal to Family, with everything Personal has on it. */
  const toFamily = (accountId: number, more: { dryRun?: boolean; usable?: string[] | null } = {}) =>
    set(personal, accountId, { ledgers: ['family'], home: 'family', rows: { personal: 'home' } }, more)
  const holder = (id: number) => storage.sqlite.prepare('SELECT l.slug FROM transactions t JOIN ledgers l ON l.id = t.ledger_id WHERE t.id = ?').pluck().get(id) as string
  const counted = (ctx: AppContext) => {
    const s = periodSummary(ctx, '2026-09-01', '2026-09-30')
    return [s.spentMinor, s.incomeMinor]
  }
  const everything = () => [personal, family, w.trip].map((c) => ledgerRows(storage.sqlite, c.ledger.id))
  /** What every move leaves: nothing refers across ledgers but a transfer's two sides, and the account's parts sum to it. */
  const sound = (...accounts: number[]) => {
    expectNoCrossLedgerReferences(storage)
    expect(storage.sqlite.pragma('foreign_key_check')).toEqual([])
    for (const id of accounts) expectPartsSumToAccount(storage, id)
  }
  return { ...w, chequing, savings, joint, across, bank, set, toFamily, holder, counted, everything, sound }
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

describe('moving an account to another ledger', () => {
  it('moves a chequing account with its records, recurring item and balance, and its transfers stay linked across the two ledgers', async () => {
    const w = world()
    const { personal, family, chequing, savings } = w
    // A matched transfer to Savings, with a fee on the way out.
    const out = w.bank(personal, chequing, -10_100)
    const into = w.bank(personal, savings, 10_000, '2026-09-21')
    updateTransaction(personal, out, { transferPairId: into, transferFeeMinor: 100 }, w.across)
    // A card payment entered as a transfer: the app added the side on Visa, with a fee of its own.
    const pay = await createTransaction(
      personal,
      transactionCreateSchema.parse({ accountId: chequing, date: '2026-09-22', amountMinor: -5_000, payee: 'Visa payment', transferAccountId: w.visa, pairFeeMinor: 50 }),
      { useAi: false },
    )
    const paid = pay.transferPairId!
    expect(pay).toMatchObject({ transferEntered: true })
    // A recurring item with its payments on the account, and a plain record.
    const item = createRecurring(personal, recurringCreateSchema.parse({ payee: 'HYDRO', expectedAmountMinor: -8_000, cadence: 'monthly', anchorDate: '2026-07-05', accountId: chequing }))
    const bills: number[] = []
    for (const month of ['07', '08', '09']) {
      bills.push((await createTransaction(personal, transactionCreateSchema.parse({ accountId: chequing, date: `2026-${month}-05`, amountMinor: -8_000, payee: 'HYDRO' }), { useAi: false })).id)
    }
    const plain = addTx(personal, chequing, '2026-09-10', -2_500, 'Shop')
    const balance = getAccount(personal, chequing).balanceMinor
    const before = [w.counted(personal), w.counted(family)]
    expect(before).toEqual([[8_000 + 2_500, 0], [0, 0]])

    const change = w.toFamily(chequing)
    expect(change).toMatchObject({
      dryRun: false,
      added: [{ slug: 'family', name: 'Family' }],
      home: { from: { slug: 'personal' }, to: { slug: 'family' } },
      removed: [
        {
          ledger: { slug: 'personal', name: 'Personal' },
          rows: 'home',
          moved: 6,
          transfers: 2,
          waiting: 0,
          recurringItems: 0,
          recurringItemsMoved: [{ itemId: item.id, item: 'HYDRO', payments: 3, left: 0, joined: false }],
        },
      ],
      sharing: { home: { slug: 'family', transactionCount: 6 }, members: [] },
    })
    // Nothing of the account stays in Personal, and Family has it with its whole balance.
    expect(listAccounts(personal).map((a) => a.id)).not.toContain(chequing)
    expect(getAccount(family, chequing)).toMatchObject({ name: 'Chequing', type: 'chequing', balanceMinor: balance })
    for (const id of [out, pay.id, plain, ...bills]) expect(w.holder(id)).toBe('family')
    expect(personal.q.pluck('SELECT count(*) FROM transactions WHERE ledger_id = @ledger AND account_id = ?', chequing)).toBe(0)
    // The recurring item is Family's, with its payments.
    expect(listRecurring(personal)).toEqual([])
    expect(listRecurring(family)).toMatchObject([{ payee: 'HYDRO', accountId: chequing, occurrences: 3 }])

    // Each transfer's two records still name each other, each in its own ledger's transfer category, with its fee.
    expect(getTransaction(family, out)).toMatchObject({
      transferPairId: into,
      transferLedger: { slug: 'personal', name: 'Personal' },
      transferAccountId: savings,
      transferMatched: true,
      transferFeeMinor: 100,
      categoryId: categoryId(family, 'Transfer'),
    })
    expect(getTransaction(personal, into)).toMatchObject({
      transferPairId: out,
      transferLedger: { slug: 'family', name: 'Family' },
      transferAccountId: chequing,
      transferMatched: true,
      categoryId: categoryId(personal, 'Transfer'),
    })
    // The entered one is a matched transfer across the ledgers now: two records and a link.
    expect(getTransaction(family, pay.id)).toMatchObject({
      transferPairId: paid,
      transferLedger: { slug: 'personal', name: 'Personal' },
      transferAccountId: w.visa,
      transferMatched: true,
      transferEntered: false,
      transferPairAdded: false,
      categoryId: categoryId(family, 'Credit card payment'),
    })
    expect(getTransaction(personal, paid)).toMatchObject({
      transferPairId: pay.id,
      transferLedger: { slug: 'family', name: 'Family' },
      transferMatched: true,
      transferEntered: false,
      transferFeeMinor: 50,
      categoryId: categoryId(personal, 'Credit card payment'),
    })
    // Neither ledger counts a transfer's side: the spending went to Family with the records, and nothing became income.
    expect([w.counted(personal), w.counted(family)]).toEqual([[0, 0], [8_000 + 2_500, 0]])
    // Activity in both ledgers.
    expect(personal.q.column("SELECT summary FROM activity WHERE ledger_id = @ledger AND action IN ('move', 'change_home', 'stop_sharing') ORDER BY id")).toEqual([
      'Made Family Chequing’s home',
      'Moved 6 transactions to Family, with the recurring item HYDRO',
      'Family stopped sharing Chequing with this ledger',
    ])
    w.sound(chequing, w.visa)

    // Savings follows: the transfer between the two is an ordinary one inside Family again.
    expect(w.toFamily(savings).removed).toMatchObject([{ moved: 1, transfers: 1 }])
    expect(getTransaction(family, out)).toMatchObject({ transferPairId: into, transferLedger: null, transferAccountId: savings, transferMatched: true, transferFeeMinor: 100 })
    expect(getTransaction(family, into)).toMatchObject({ transferPairId: out, transferLedger: null, transferAccountId: chequing, transferMatched: true })
    // And the record on the shared card, moved to Family by itself, joins its payment there.
    expect(moveTransactions(personal, w.ctxOf, { ids: [paid], to: family.ledger.id }, TESTER).transfers).toEqual([{ id: paid, pairId: pay.id, ledger: 'family' }])
    expect(getTransaction(family, paid)).toMatchObject({ transferPairId: pay.id, transferLedger: null, transferAccountId: chequing, transferFeeMinor: 50 })
    expect(getTransaction(family, pay.id)).toMatchObject({ transferPairId: paid, transferLedger: null, transferAccountId: w.visa, transferEntered: false })
    expect([w.counted(personal), w.counted(family)]).toEqual([[0, 0], [8_000 + 2_500, 0]])
    w.sound(chequing, savings, w.visa)
  })

  it('changes nothing in a dry run, and then does what it said', () => {
    const w = world()
    const out = w.bank(w.personal, w.chequing, -10_000)
    const into = w.bank(w.personal, w.savings, 10_000)
    updateTransaction(w.personal, out, { transferPairId: into }, w.across)
    const before = w.everything()
    const dry = w.toFamily(w.chequing, { dryRun: true })
    expect(w.everything()).toEqual(before)
    expect(dry).toMatchObject({
      dryRun: true,
      removed: [{ moved: 1, transfers: 1, waiting: 0, recurringItemsMoved: [] }],
      notices: ['Family is the home from now on.', 'Chequing’s opening balance and recorded balances move to Family: $5,000.00 of its balance today, and earlier balances shift too.'],
    })
    expect(w.toFamily(w.chequing)).toEqual({ ...dry, dryRun: false })
    w.sound(w.chequing)
  })

  it('moves any type of account with its opening balance and recorded balances, and a credit card as before', () => {
    for (const type of ['savings', 'cash', 'investment', 'loan', 'credit'] as const) {
      const w = world()
      const account = makeAccount(w.personal, 'Moved', type, 40_000)
      addTx(w.personal, account, '2026-08-10', -1_500, 'Shop')
      setBalance(w.personal, account, { date: '2026-09-01', balanceMinor: 39_000 }, 'manual')
      addTx(w.personal, account, '2026-09-12', 700, 'Refund')
      const was = getAccount(w.personal, account)
      const change = w.toFamily(account)
      expect(change.removed, type).toMatchObject([{ moved: 2, sentAsDeleted: 0 }])
      expect(change.parts, type).toEqual({ before: { personal: was.balanceMinor }, after: { family: was.balanceMinor } })
      expect(getAccount(w.family, account), type).toMatchObject({ type, balanceMinor: was.balanceMinor, openingBalanceMinor: was.openingBalanceMinor, sharing: null })
      expect(listAccounts(w.personal).map((a) => a.id), type).not.toContain(account)
      w.sound(account)
    }
  })

  it('moves an account with more records than one move takes, a recurring item’s payments going together', { timeout: 30_000 }, async () => {
    const w = world()
    const { personal, family, chequing } = w
    createRecurring(personal, recurringCreateSchema.parse({ payee: 'HYDRO', expectedAmountMinor: -8_000, cadence: 'monthly', anchorDate: '2026-07-05', accountId: chequing }))
    for (const month of ['07', '08', '09']) {
      await createTransaction(personal, transactionCreateSchema.parse({ accountId: chequing, date: `2026-${month}-05`, amountMinor: -8_000, payee: 'HYDRO' }), { useAi: false })
    }
    // Between the first payment and the others by date: the payments would fall in two chunks.
    for (let i = 0; i < MOVE_LIMIT + 3; i++) {
      personal.q.run("INSERT INTO transactions (ledger_id, account_id, date, amount_minor, payee, payee_key) VALUES (@ledger, ?, '2026-08-01', -100, 'Shop', 'shop')", chequing)
    }
    const balance = getAccount(personal, chequing).balanceMinor
    expect(w.toFamily(chequing).removed).toMatchObject([{ moved: MOVE_LIMIT + 6, recurringItemsMoved: [{ item: 'HYDRO', payments: 3, left: 0 }] }])
    expect(getAccount(family, chequing).balanceMinor).toBe(balance)
    expect(listRecurring(family)).toMatchObject([{ payee: 'HYDRO', occurrences: 3 }])
    w.sound(chequing)
  })

  it('lets the ledger it leaves keep its records on an account of its own, as a credit card’s can', () => {
    const w = world()
    const { personal, family, chequing } = w
    addTx(personal, chequing, '2026-09-10', -2_500, 'Shop')
    const change = w.set(personal, chequing, { ledgers: ['family'], home: 'family', rows: { personal: 'keep' } })
    const own = change.removed[0]!.account!
    expect(change.removed).toMatchObject([{ rows: 'keep', moved: 0, kept: 1, account: { name: 'Chequing', balanceMinor: -2_500 } }])
    expect(getAccount(personal, own.id)).toMatchObject({ type: 'chequing', balanceMinor: -2_500 })
    // The account itself is Family's, with its whole balance as it was.
    expect(getAccount(family, chequing)).toMatchObject({ balanceMinor: 500_000 - 2_500, sharing: null })
    w.sound(chequing)
  })

  it('still shares only credit cards: two ledgers in the list for a chequing account is refused', () => {
    const w = world()
    const before = w.everything()
    const refused = { status: 400, message: 'Only credit cards can be shared for now, and Chequing isn’t one.' }
    expect(status(() => w.set(w.personal, w.chequing, { ledgers: ['personal', 'family'] }))).toEqual(refused)
    expect(status(() => w.set(w.personal, w.chequing, { ledgers: ['family', 'trip'], home: 'family', rows: { personal: 'home' } }))).toEqual(refused)
    expect(status(() => addMember(w.personal, w.ctxOf, w.chequing, w.family.ledger.id, TESTER))).toEqual(refused)
    expect(w.everything()).toEqual(before)
  })

  it('refuses a key that can’t use the target, or the ledger of a transfer’s other side, and an archived target', () => {
    const w = world()
    const { personal, family, trip } = w
    addTx(personal, w.chequing, '2026-09-10', -2_500, 'Shop')
    const before = w.everything()
    expect(status(() => w.toFamily(w.chequing, { usable: [personal.ledger.id] }))).toEqual({ status: 403, message: 'This key can’t use “family”, so it can’t share Chequing with it.' })
    expect(status(() => w.toFamily(w.chequing, { usable: [family.ledger.id] }))).toEqual({ status: 403, message: 'This key can’t use Personal, so it can’t change how Chequing is shared.' })

    w.storage.registry.update(family.ledger.id, { archived: true })
    expect(status(() => w.toFamily(w.chequing))).toEqual({ status: 400, message: 'Family is archived, so Chequing can’t be shared with it.' })
    w.storage.registry.update(family.ledger.id, { archived: false })
    expect(w.everything()).toEqual(before)

    // A record of the account is linked with one Trip holds: Trip's record is written, so the key must be allowed there.
    const tripAccount = makeAccount(trip, 'Trip cash', 'cash')
    const out = w.bank(personal, w.chequing, -3_000)
    const got = w.bank(trip, tripAccount, 3_000)
    updateTransaction(personal, out, { transferPairId: got }, w.across)
    const linked = w.everything()
    expect(status(() => w.toFamily(w.chequing, { usable: [personal.ledger.id, family.ledger.id] }))).toEqual({
      status: 403,
      message: 'TRANSFER (-$30.00 on 2026-09-20) is a transfer with a record in a ledger this key can’t use. Moving it needs a key that can use that ledger too, or do it in the app.',
    })
    expect(w.everything()).toEqual(linked)

    // With a key for all three it moves, and the link is between Family and Trip.
    expect(w.toFamily(w.chequing, { usable: [personal.ledger.id, family.ledger.id, trip.ledger.id] }).removed).toMatchObject([{ moved: 2, transfers: 1 }])
    expect(getTransaction(family, out)).toMatchObject({ transferPairId: got, transferLedger: { slug: 'trip', name: 'Trip' } })
    expect(getTransaction(trip, got)).toMatchObject({ transferPairId: out, transferLedger: { slug: 'family', name: 'Family' }, categoryId: categoryId(trip, 'Transfer') })
    expect(trip.q.column("SELECT summary FROM activity WHERE ledger_id = @ledger AND entity = 'transaction' ORDER BY id").at(-1)).toBe(
      'The other side of the transfer TRANSFER $30.00 on 2026-09-20 moved from Personal to Family, and the two stay linked',
    )
    w.sound(w.chequing)
  })

  it('says which waiting transfers no longer wait, and keeps a remembered “not a transfer” with its record', () => {
    const w = world()
    const { personal, family } = w
    // One on Chequing waits for its other side on Savings, and one on Savings waits for Chequing.
    const waiting = (accountId: number, date: string, amountMinor: number, on: number) => {
      const id = addTx(personal, accountId, date, amountMinor, 'TRANSFER', { categoryId: categoryId(personal, 'Transfer') })
      personal.q.run('UPDATE transactions SET transfer_account_id = ? WHERE ledger_id = @ledger AND id = ?', on, id)
      return id
    }
    const waits = waiting(w.chequing, '2026-09-18', -4_000, w.savings)
    const named = waiting(w.savings, '2026-09-19', 900, w.chequing)
    // One on Chequing waits on Visa, which Family has too: it keeps waiting there.
    const onCard = waiting(w.chequing, '2026-09-17', -1_200, w.visa)
    // And a record you said isn't a transfer.
    const not = w.bank(personal, w.chequing, -700)
    personal.q.run('INSERT INTO transfer_rejections (in_id, out_id) VALUES (?, ?)', not, not)
    for (const id of [waits, named, onCard]) expect(getTransaction(personal, id).transferWaiting).toBe(true)

    const change = w.toFamily(w.chequing)
    expect(change.removed).toMatchObject([{ moved: 3, transfers: 0, waiting: 2 }])
    expect(change.notices).toEqual([
      'Family is the home from now on.',
      'Chequing’s opening balance and recorded balances move to Family: $5,000.00 of its balance today, and earlier balances shift too.',
      '2 transfers in Personal were waiting for their other side and no longer wait: the account they named and the record are no longer in one ledger. They keep their transfer category.',
    ])
    expect(getTransaction(family, waits)).toMatchObject({ transferWaiting: false, transferAccountId: null, categoryId: categoryId(family, 'Transfer') })
    expect(getTransaction(personal, named)).toMatchObject({ transferWaiting: false, transferAccountId: null, categoryId: categoryId(personal, 'Transfer') })
    expect(getTransaction(family, onCard)).toMatchObject({ transferWaiting: true, transferAccountId: w.visa })
    expect(family.q.all('SELECT in_id AS a, out_id AS b FROM transfer_rejections WHERE in_id IN (SELECT id FROM transactions WHERE ledger_id = @ledger)')).toEqual([{ a: not, b: not }])
    w.sound(w.chequing)
  })

  it('keeps a transfer entered as one when both its records move together, and a card payment moved by itself keeps its other side', async () => {
    const w = world()
    const { personal, family } = w
    const amex = makeAccount(personal, 'Amex', 'credit')
    addMember(personal, w.ctxOf, amex, family.ledger.id, TESTER)
    // Entered between the two shared cards: both records are Personal's, and both go to Family.
    const sent = await createTransaction(
      personal,
      transactionCreateSchema.parse({ accountId: w.visa, date: '2026-09-15', amountMinor: -3_100, payee: 'Balance transfer', transferAccountId: amex, transferFeeMinor: 100 }),
      { useAi: false },
    )
    const got = sent.transferPairId!
    expect(moveTransactions(personal, w.ctxOf, { ids: [sent.id, got], to: family.ledger.id }, TESTER)).toMatchObject({
      moved: 2,
      transfers: [{ id: sent.id, pairId: got, ledger: 'family' }],
    })
    expect(getTransaction(family, sent.id)).toMatchObject({ transferPairId: got, transferLedger: null, transferAccountId: amex, transferEntered: true, transferFeeMinor: 100 })
    expect(getTransaction(family, got)).toMatchObject({ transferPairId: sent.id, transferLedger: null, transferAccountId: w.visa, amountMinor: 3_000 })

    // A payment onto the shared card, matched with the withdrawal from Chequing: Move to… of the card's record alone.
    const payment = w.bank(personal, w.visa, 50_000)
    const withdrawal = w.bank(personal, w.chequing, -50_000)
    updateTransaction(personal, payment, { transferPairId: withdrawal }, w.across)
    expect(moveTransactions(personal, w.ctxOf, { ids: [payment], to: family.ledger.id }, TESTER).transfers).toEqual([{ id: payment, pairId: withdrawal, ledger: 'personal' }])
    expect(getTransaction(family, payment)).toMatchObject({ transferPairId: withdrawal, transferLedger: { slug: 'personal', name: 'Personal' }, transferAccountId: w.chequing, transferMatched: true })
    expect(getTransaction(personal, withdrawal)).toMatchObject({ transferPairId: payment, transferLedger: { slug: 'family', name: 'Family' }, transferAccountId: w.visa })
    expect([w.counted(personal), w.counted(family)]).toEqual([[0, 0], [0, 0]])
    w.sound(w.visa, amex)
  })

  it('keeps refund and payback links when one of the two records moves, and they are inside one ledger again when the other account follows', () => {
    const w = world()
    const { personal, family, chequing, savings } = w
    // A refund on Savings of a purchase on Chequing, and a bill on Savings with its payback on Chequing.
    const purchase = addTx(personal, chequing, '2026-09-10', -8_000, 'Sport Store', { categoryId: categoryId(personal, 'Groceries') })
    const refund = addTx(personal, savings, '2026-09-15', 2_000, 'Sport Store')
    setLinks(personal, refund, [{ transactionId: purchase, kind: 'refund', amountMinor: 2_000 }])
    const bill = addTx(personal, savings, '2026-09-12', -6_000, 'Bistro', { categoryId: categoryId(personal, 'Dine out') })
    const payback = addTx(personal, chequing, '2026-09-14', 3_000, 'Jane e-Transfer')
    setLinks(personal, payback, [{ transactionId: bill, kind: 'payback', amountMinor: 3_000 }])
    expect([w.counted(personal), w.counted(family)]).toEqual([[9_000, 0], [0, 0]])

    // The dry run says both links are kept, and changes nothing.
    const before = w.everything()
    expect(w.toFamily(savings, { dryRun: true }).removed).toMatchObject([{ moved: 2, links: 2, transfers: 0 }])
    expect(w.everything()).toEqual(before)
    // A key that can't use Family can't move it there.
    expect(status(() => w.toFamily(savings, { usable: [personal.ledger.id] })).status).toBe(403)

    expect(w.toFamily(savings).removed).toMatchObject([{ moved: 2, links: 2 }])
    expect(getTransaction(family, refund).links).toMatchObject([{ kind: 'refund', transactionId: purchase, amountMinor: 2_000, ledger: { slug: 'personal', name: 'Personal' } }])
    expect(getTransaction(personal, purchase).links).toMatchObject([{ kind: 'refund', transactionId: refund, amountMinor: 2_000, ledger: { slug: 'family', name: 'Family' } }])
    expect(getTransaction(personal, payback).links).toMatchObject([{ kind: 'payback', transactionId: bill, amountMinor: 3_000, ledger: { slug: 'family', name: 'Family' } }])
    expect(getTransaction(family, bill).links).toMatchObject([{ kind: 'payback', transactionId: payback, amountMinor: 3_000, ledger: { slug: 'personal', name: 'Personal' } }])
    // Each link counts in its bill's ledger, and the money in is income in neither: the two ledgers count what Personal did.
    expect([w.counted(personal), w.counted(family)]).toEqual([[6_000, 0], [3_000, 0]])
    // Each money in has a category of its own ledger, as yours, and follows nothing.
    expect(getTransaction(family, refund)).toMatchObject({ categoryId: categoryId(family, 'Groceries'), categorySource: 'user' })
    expect(getTransaction(personal, payback)).toMatchObject({ categoryId: categoryId(personal, 'Dine out'), categorySource: 'user' })
    w.sound(chequing, savings)

    // Chequing follows: the links are inside Family, and each money in follows its bill again.
    expect(w.toFamily(chequing).removed).toMatchObject([{ moved: 2, links: 2 }])
    expect(getTransaction(family, refund)).toMatchObject({ links: [{ transactionId: purchase, amountMinor: 2_000, ledger: null }], categoryId: categoryId(family, 'Groceries'), categorySource: 'linked' })
    expect(getTransaction(family, payback)).toMatchObject({ links: [{ transactionId: bill, amountMinor: 3_000, ledger: null }], categoryId: categoryId(family, 'Dine out'), categorySource: 'linked' })
    expect([w.counted(personal), w.counted(family)]).toEqual([[0, 0], [9_000, 0]])
    w.sound(chequing, savings)
  })

  it('keeps the transfers of records that move when their ledger is deleted, and ends the ones whose other side goes with it', () => {
    const w = world({ shareWith: ['family', 'trip'] })
    const { personal, family, trip } = w
    const tripAccount = makeAccount(trip, 'Trip cash', 'cash')
    // Personal's record on Visa is linked with Trip's, and another with its own Chequing.
    const onCard = w.bank(personal, w.visa, 4_000)
    const fromTrip = w.bank(trip, tripAccount, -4_000)
    updateTransaction(personal, onCard, { transferPairId: fromTrip }, w.across)
    const payment = w.bank(personal, w.visa, 6_000, '2026-09-18')
    const withdrawal = w.bank(personal, w.chequing, -6_000, '2026-09-18')
    updateTransaction(personal, payment, { transferPairId: withdrawal }, w.across)

    // Personal is deleted: Family becomes Visa's home and takes Personal's records on it.
    const { changes } = applyAnswers(personal, w.ctxOf, 'delete', { [`home:${w.visa}`]: 'family', [`rows:${w.visa}`]: 'move:family' }, { allowed: null, actor: TESTER })
    expect(changes).toContain('1 transfer with a record in another ledger is unlinked. The other ledger’s records stay there and count again.')
    // The one with Trip's record is kept, between Family and Trip.
    expect(getTransaction(family, onCard)).toMatchObject({ transferPairId: fromTrip, transferLedger: { slug: 'trip', name: 'Trip' } })
    expect(getTransaction(trip, fromTrip)).toMatchObject({ transferPairId: onCard, transferLedger: { slug: 'family', name: 'Family' } })
    // The one whose other side goes with Personal is let go, counted again in Family.
    expect(getTransaction(family, payment)).toMatchObject({ transferPairId: null, transferLedger: null, categoryId: null })
    expect(personal.q.pluck('SELECT transfer_pair_id FROM transactions WHERE ledger_id = @ledger AND id = ?', withdrawal)).toBeNull()
    w.sound(w.visa)
  })
})

// A fake SimpleFIN Bridge with one savings account ---------------------------------

interface FakeTx {
  id: string
  posted: number
  transacted_at: number
  amount: string
  description: string
  payee: string
}

const at = (date: string) => Math.floor(Date.parse(`${date}T16:00:00Z`) / 1000)
const tx = (id: string, date: string, amount: string, payee: string): FakeTx => ({ id, posted: at(date), transacted_at: at(date), amount, description: payee.toUpperCase(), payee })

function fakeBridge(account: { balance: string; transactions: FakeTx[] }) {
  return (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (/\/simplefin\/claim\/\w+$/.test(url.pathname) && init?.method === 'POST') return new Response('https://user%40x:s3cret@bridge.test/simplefin')
    if (url.pathname !== '/simplefin/accounts') return new Response('not found', { status: 404 })
    const start = Number(url.searchParams.get('start-date') ?? 0)
    const end = Number(url.searchParams.get('end-date') ?? Infinity)
    return Response.json({
      errlist: [],
      connections: [{ conn_id: 'CON-1', name: 'TD - Me', org_name: 'TD Canada Trust', org_id: 'td' }],
      accounts: [
        {
          id: 'sav',
          name: 'Savings',
          conn_id: 'CON-1',
          currency: 'CAD',
          balance: account.balance,
          'balance-date': at('2026-09-24'),
          transactions: url.searchParams.get('balances-only') === '1' ? undefined : account.transactions.filter((t) => t.transacted_at >= start && t.transacted_at < end),
        },
      ],
    })
  }) as typeof globalThis.fetch
}

const TOKEN = Buffer.from('https://bridge.test/simplefin/claim/TOKEN1').toString('base64')

describe('what a move of an account leaves as it was', () => {
  /** A monthly HYDRO item of Personal's, and a way to add a payment of it on any account. */
  function hydro(w: ReturnType<typeof world>) {
    const item = createRecurring(w.personal, recurringCreateSchema.parse({ payee: 'HYDRO', expectedAmountMinor: -8_000, cadence: 'monthly', anchorDate: '2026-05-05' }))
    const pay = async (accountId: number, date: string) => {
      const t = await createTransaction(w.personal, transactionCreateSchema.parse({ accountId, date, amountMinor: -8_000, payee: 'HYDRO' }), { useAi: false })
      if (!t.recurringItemId) addPayment(w.personal, item.id, t.id)
      return t.id
    }
    const items = (ctx: AppContext) => listRecurring(ctx).map((i) => ({ status: i.status, payments: i.occurrences }))
    return { item, pay, items }
  }

  it('takes a recurring item’s payments on the account only: its payments on a shared card stay with the ledger that holds them', async () => {
    const w = world()
    const { personal, family, chequing } = w
    const { item, pay, items } = hydro(w)
    const first = await pay(chequing, '2026-05-05')
    const onVisa: number[] = []
    for (const month of ['06', '07', '08', '09']) onVisa.push(await pay(w.visa, `2026-${month}-05`))
    const visaParts = () => [personal, family].map((ctx) => getAccount(ctx, w.visa).balanceMinor)
    const before = { visa: visaParts(), counted: [w.counted(personal), w.counted(family)] }

    const change = w.toFamily(chequing)
    expect(change.removed).toMatchObject([{ moved: 1, recurringItemsMoved: [{ itemId: item.id, payments: 1, left: 4, staysActive: true }] }])
    expect(w.holder(first)).toBe('family')
    expect(onVisa.map(w.holder)).toEqual(['personal', 'personal', 'personal', 'personal'])
    expect(visaParts()).toEqual(before.visa)
    expect([w.counted(personal), w.counted(family)]).toEqual(before.counted)
    // The item is active where its newest payment is, and ended in the other ledger, each with its own payments.
    expect(items(personal)).toEqual([{ status: 'active', payments: 4 }])
    expect(items(family)).toEqual([{ status: 'ended', payments: 1 }])
    expect(change.notices).toContain('The recurring item HYDRO stays active in Personal with the 4 payments that stay there, and Family has it too, ended, with the 1 payment that moves.')
    w.sound(chequing, w.visa)
  })

  it('leaves a recurring item split between two ledgers active in the one with its newest payment, and ended in the other', async () => {
    // Its newest payment stays: the old ledger's item stays active.
    const w = world()
    const { item, pay, items } = hydro(w)
    for (const month of ['05', '06', '08', '09']) await pay(w.chequing, `2026-${month}-05`)
    await pay(w.savings, '2026-07-05')
    const change = w.toFamily(w.savings)
    expect(change.removed).toMatchObject([{ recurringItemsMoved: [{ itemId: item.id, payments: 1, left: 4, staysActive: true }] }])
    expect([items(w.personal), items(w.family)]).toEqual([[{ status: 'active', payments: 4 }], [{ status: 'ended', payments: 1 }]])
    w.sound(w.chequing, w.savings)
    // A payment of it that moves later joins the ended item the first move made: no second one.
    const third = makeAccount(w.personal, 'Old chequing')
    await pay(third, '2026-04-05')
    w.toFamily(third)
    expect([items(w.personal), items(w.family)]).toEqual([[{ status: 'active', payments: 4 }], [{ status: 'ended', payments: 2 }]])
    w.sound(w.chequing, w.savings, third)

    // Its newest payment moves: the item is active where it went.
    const v = world()
    const more = hydro(v)
    for (const month of ['05', '06', '07', '08']) await more.pay(v.chequing, `2026-${month}-05`)
    await more.pay(v.savings, '2026-09-05')
    const went = v.toFamily(v.savings)
    expect(went.removed).toMatchObject([{ recurringItemsMoved: [{ payments: 1, left: 4, staysActive: false }] }])
    expect([more.items(v.personal), more.items(v.family)]).toEqual([[{ status: 'ended', payments: 4 }], [{ status: 'active', payments: 1 }]])
    expect(went.notices).toContain('The recurring item HYDRO goes to Family with 1 payment, and also stays in Personal, ended, with the 4 payments that stay there.')
    v.sound(v.chequing, v.savings)
  })

  it('says how many records have another category in the target, the categories they had, and what the target’s matching linked', () => {
    const w = world()
    const { personal, family, chequing } = w
    leaveSharedList(personal)
    const hobby = createCategory(personal, { name: 'Hobby' }).id
    const kiln = addTx(personal, chequing, '2026-09-10', -2_500, 'Kiln', { categoryId: hobby })
    addTx(personal, chequing, '2026-09-11', -1_000, 'Clay', { categoryId: hobby })
    addTx(personal, chequing, '2026-09-12', -4_000, 'Market', { categoryId: categoryId(personal, 'Groceries') })
    // Two bank records Personal never linked, which Family's matching links as a purchase and its refund.
    addTx(personal, chequing, '2026-07-31', -10_000, 'TRANSFER', { origin: 'sync' })
    addTx(personal, chequing, '2026-08-02', 10_000, 'TRANSFER', { origin: 'sync' })
    const said = { moved: 5, recategorized: 2, recategorizedFrom: ['Hobby'], matched: { refunds: 1, transfers: 0, payments: 0 } }
    expect(w.toFamily(chequing, { dryRun: true }).removed).toMatchObject([said])
    expect(w.toFamily(chequing).removed).toMatchObject([said])
    expect(getTransaction(family, kiln).categoryId).toBe(null)
  })

  it('keeps an archived account archived', () => {
    const w = world()
    updateAccount(w.personal, w.chequing, { archived: true })
    expect(getAccount(w.personal, w.chequing).archived).toBe(true)
    w.toFamily(w.chequing)
    expect(getAccount(w.family, w.chequing).archived).toBe(true)
    w.sound(w.chequing)
  })

  it('isn’t stopped by a transfer an older version left half made, which the move didn’t touch', () => {
    const w = world()
    const { personal, family } = w
    const old = makeAccount(personal, 'Old savings', 'savings')
    const out = w.bank(personal, w.chequing, -10_000, '2026-07-20')
    const into = w.bank(personal, old, 10_000, '2026-07-20')
    updateTransaction(personal, out, { transferPairId: into }, w.across)
    // As v0.4.1 deleted an account: its records went, and the records that named them as their other side kept the name.
    personal.q.run('DELETE FROM accounts WHERE id = ? AND ledger_id = @ledger', old)
    expect(getTransaction(personal, out).transferPairId).toBe(into)

    const shop = w.addTx(personal, '2026-09-21', -2_500)
    expect(moveTransactions(personal, w.ctxOf, { ids: [shop], to: family.ledger.id }, TESTER).moved).toBe(1)
    expect(w.toFamily(w.savings).removed).toMatchObject([{ moved: 0 }])
    expect(w.set(personal, w.visa, { ledgers: ['personal'], rows: { family: 'home' } }).removed).toMatchObject([{ moved: 1 }])
  })

  it('keeps what its records in the trash had: a deleted transfer comes back paired across the ledgers, and a deleted purchase with its refund and its category', async () => {
    const w = world()
    const { personal, family, chequing, savings } = w
    // An entered transfer with a fee, deleted as one thing: both sides are in the trash, still naming each other.
    const sent = await createTransaction(
      personal,
      transactionCreateSchema.parse({ accountId: chequing, date: '2026-09-22', amountMinor: -5_100, payee: 'To savings', transferAccountId: savings, transferFeeMinor: 100 }),
      { useAi: false },
    )
    const got = sent.transferPairId!
    deleteTransaction(personal, sent.id, w.across)
    // A purchase with its refund, the purchase deleted: the link stays for a restore.
    const purchase = addTx(personal, chequing, '2026-09-10', -2_500, 'Shop', { categoryId: categoryId(personal, 'Groceries') })
    const refund = addTx(personal, chequing, '2026-09-12', 2_500, 'Shop')
    setLinks(personal, refund, [{ transactionId: purchase, kind: 'refund', amountMinor: 2_500 }])
    deleteTransaction(personal, purchase, w.across)
    const linkedMinor = (id: number) => w.storage.sqlite.prepare('SELECT linked_minor FROM transactions WHERE id = ?').pluck().get(id)

    const before = w.everything()
    expect(w.toFamily(chequing, { dryRun: true }).removed).toMatchObject([{ moved: 1, sentAsDeleted: 2, links: 1, transfers: 1 }])
    expect(w.everything()).toEqual(before)
    expect(w.toFamily(chequing).removed).toMatchObject([{ moved: 1, sentAsDeleted: 2, links: 1, transfers: 1 }])
    expect([sent.id, purchase, refund, got].map(w.holder)).toEqual(['family', 'family', 'family', 'personal'])
    w.sound(chequing, savings)

    // The purchase restored in Family: its refund is linked to it again, and it has Family's category of the same name.
    expect(restoreTransaction(family, purchase, w.across)).toMatchObject({
      categoryId: categoryId(family, 'Groceries'),
      links: [{ kind: 'refund', transactionId: refund, amountMinor: 2_500, ledger: null }],
    })
    expect(linkedMinor(refund)).toBe(2_500)

    // The side that stayed, restored: a key that can't use Family can't bring the other side back, so nothing is restored.
    expect(status(() => restoreTransaction({ ...personal, usable: [personal.ledger.id] }, got, w.across))).toEqual({
      status: 403,
      message: 'This record was deleted as a transfer with a record in another ledger. Restoring it needs a key that can use both ledgers, or do it in the app.',
    })
    expect(status(() => restoreTransaction(personal, got)).status).toBe(403)
    expect(personal.q.pluck('SELECT deleted_at IS NOT NULL FROM transactions WHERE ledger_id = @ledger AND id = ?', got)).toBe(1)
    // Restored in the app: both sides are back, each naming the other across the two ledgers, in its own ledger's transfer category.
    expect(restoreTransaction(personal, got, w.across)).toMatchObject({
      transferPairId: sent.id,
      transferLedger: { slug: 'family', name: 'Family' },
      transferAccountId: chequing,
      categoryId: categoryId(personal, 'Transfer'),
    })
    expect(getTransaction(family, sent.id)).toMatchObject({
      transferPairId: got,
      transferLedger: { slug: 'personal', name: 'Personal' },
      transferAccountId: savings,
      transferFeeMinor: 100,
      amountMinor: -5_100,
      categoryId: categoryId(family, 'Transfer'),
    })
    expect(family.q.column<string>("SELECT summary FROM activity WHERE ledger_id = @ledger AND action = 'restore'")).toEqual([
      'Restored To savings -$51.00 on 2026-09-22 with its other side in Personal',
    ])
    w.sound(chequing, savings)
  })
})

describe('moving an account that syncs with a bank', () => {
  it('keeps its bank link, and the next sync’s records land in the new home', async () => {
    const remote = { balance: '900.00', transactions: [tx('s1', '2026-09-10', '-60.00', 'Hardware Store'), tx('s2', '2026-09-12', '-40.00', 'Book Shop')] }
    const w = world({ fetch: fakeBridge(remote) })
    const { personal, family, savings } = w
    const bank = new BankService(w.storage)
    const conn = await bank.connect({ setupToken: TOKEN })
    const bankAccountId = conn.accounts.find((a) => a.remoteId === 'sav')!.id
    bank.linkAccount(personal, savings, { bankAccountId }, null)
    const sync = async () => {
      const result = await bank.sync(conn.id, {})
      expect(result.ok, result.error ?? '').toBe(true)
      return result.accounts[0]!
    }
    expect(await sync()).toMatchObject({ ledger: 'personal', added: 2 })
    // A transfer from Chequing, matched with the bank's record of it.
    remote.transactions.push(tx('s3', '2026-09-20', '250.00', 'Transfer in'))
    remote.balance = '1150.00'
    await sync()
    const into = personal.q.pluck<number>("SELECT id FROM transactions WHERE ledger_id = @ledger AND external_id = 's3'")!
    const out = w.bank(personal, w.chequing, -25_000)
    updateTransaction(personal, out, { transferPairId: into }, w.across)
    const balance = getAccount(personal, savings).balanceMinor
    expect(balance).toBe(115_000)

    expect(w.toFamily(savings).removed).toMatchObject([{ moved: 3, transfers: 1 }])
    // The link went with the account: it is Family's, and Personal has none.
    expect(bank.linkedTo(family.ledger.id, savings)).toMatchObject({ id: bankAccountId })
    expect(bank.linkedTo(personal.ledger.id, savings)).toBeUndefined()
    expect(getAccount(family, savings)).toMatchObject({ balanceMinor: balance, bank: { bankAccountId } })
    expect(getTransaction(family, into)).toMatchObject({ transferPairId: out, transferLedger: { slug: 'personal', name: 'Personal' } })

    // The bank unchanged: a sync adds and changes nothing, and knows the moved records by their bank ids.
    const before = w.everything()
    expect(await sync()).toMatchObject({ ledger: 'family', added: 0, updated: 0, adopted: 0, removed: 0 })
    expect(w.everything()).toEqual(before)

    // New records land in Family, and the transfer the bank knows stays linked with Personal's record.
    remote.transactions.push(tx('s4', '2026-09-23', '-15.00', 'Gas Bar'))
    remote.balance = '1135.00'
    expect(await sync()).toMatchObject({ ledger: 'family', added: 1 })
    const added = family.q.get<{ id: number; accountId: number }>("SELECT id, account_id AS accountId FROM transactions WHERE ledger_id = @ledger AND external_id = 's4'")
    expect(added).toMatchObject({ accountId: savings })
    expect(personal.q.pluck("SELECT count(*) FROM transactions WHERE ledger_id = @ledger AND external_id = 's4'")).toBe(0)
    expect(getAccount(family, savings).balanceMinor).toBe(113_500)
    expect(getTransaction(personal, out)).toMatchObject({ transferPairId: into, transferLedger: { slug: 'family', name: 'Family' } })
    w.sound(savings)
  })
})
