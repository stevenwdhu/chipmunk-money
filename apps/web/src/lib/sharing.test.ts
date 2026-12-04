import { describe, expect, it } from 'vitest'
import type { AccountTransaction, MoveResult, SharingChange, Transaction } from '@chipmunk/shared'
import { accountMoveLines, categoryAcross, commonCategoryIds, dropsAnything, heldElsewhere, idsByLedger, keptLine, lookOnly, moveDrops, moveSummary, toListRow, transferAcross } from './sharing'

const result = (over: Partial<MoveResult> = {}): MoveResult => ({
  moved: 1,
  carried: 0,
  links: [],
  recategorized: 0,
  recategorizedFrom: [],
  recurringDetached: 0,
  recurringItems: [],
  tagsCreated: 0,
  matched: { refunds: 0, transfers: 0, payments: 0, cleared: 0 },
  transfers: [],
  dropped: { waiting: [], recurring: [] },
  dryRun: true,
  ...over,
})
const transfer = { id: 1, pairId: 2, ledger: 'personal' }
const link = { moneyIn: 3, moneyOut: 4, kind: 'refund' as const, amountMinor: 500, ledger: 'personal' }

describe('a move keeps transfers and links', () => {
  it('says what stays linked', () => {
    expect(keptLine(0, 0)).toBeNull()
    expect(keptLine(1, 0)).toBe('1 transfer stays linked.')
    expect(keptLine(2, 1)).toBe('2 transfers and 1 refund or payback link stay linked.')
  })

  it('asks nothing when it only keeps them', () => {
    expect(dropsAnything(result({ transfers: [transfer], links: [link] }))).toBe(false)
    expect(dropsAnything(result({ dropped: { waiting: [{ id: 1, accountId: 9 }], recurring: [] } }))).toBe(true)
  })

  it('lists them as kept, and a waiting transfer as no longer waiting', () => {
    const lines = moveDrops(result({ transfers: [transfer], links: [link], dropped: { waiting: [{ id: 5, accountId: 9 }], recurring: [] } }), 'Personal', 'Family')
    expect(lines).toEqual([
      '1 transfer and 1 refund or payback link stay linked.',
      '1 transfer was waiting for its other side on an account Family doesn’t have, and no longer waits. It keeps its transfer category.',
    ])
    expect(lines.join(' ')).not.toMatch(/let go|no longer paired/)
  })

  it('sums it up after', () => {
    expect(moveSummary(result(), 'Family')).toBeUndefined()
    expect(moveSummary(result({ transfers: [transfer], matched: { refunds: 0, transfers: 1, payments: 0, cleared: 0 } }), 'Family')).toBe('1 transfer stays linked. Matched in Family: 1 transfer.')
  })
})

describe('moving a whole account', () => {
  const left = (over: Partial<SharingChange['removed'][number]> = {}): SharingChange['removed'][number] => ({
    ledger: { slug: 'personal', name: 'Personal' },
    rows: 'home',
    moved: 0,
    sentAsDeleted: 0,
    kept: 0,
    account: null,
    recurringItems: 0,
    recurringItemsMoved: [],
    transfers: 0,
    links: 0,
    recategorized: 0,
    recategorizedFrom: [],
    matched: { refunds: 0, transfers: 0, payments: 0, cleared: 0 },
    waiting: 0,
    importBatches: 0,
    splits: [],
    ...over,
  })

  it('says what moves, what goes along and what stays linked', () => {
    expect(accountMoveLines(left(), 'Personal', 'Family')).toEqual(['It has no transactions in Personal to move.'])
    expect(
      accountMoveLines(
        left({
          moved: 12,
          transfers: 3,
          recurringItems: 1,
          recurringItemsMoved: [
            { itemId: 1, item: 'Rent', payments: 2, left: 0, joined: false, staysActive: false },
            // The server's notice says this one, which also stays.
            { itemId: 2, item: 'Gym', payments: 1, left: 1, joined: false, staysActive: true },
          ],
        }),
        'Personal',
        'Family',
      ),
    ).toEqual(['12 transactions move to Family.', 'Rent is a recurring item, so its 2 payments and the item go too.', '1 recurring item stays in Personal, on no account.', '3 transfers stay linked.'])
  })

  it('says which records get another category, the ones they had, and what the other ledger’s matching links', () => {
    expect(accountMoveLines(left({ moved: 3, recategorized: 2, recategorizedFrom: ['Hobby', 'Pets'], matched: { refunds: 1, transfers: 0, payments: 1, cleared: 2 } }), 'Personal', 'Family')).toEqual([
      '3 transactions move to Family.',
      '2 transactions have another category in Family, or none: they were in Hobby and Pets.',
      'Family’s matching links among them: 1 refund, 1 card payment marked as looking like a transfer.',
    ])
    expect(accountMoveLines(left({ moved: 1, recategorized: 1 }), 'Personal', 'Family')[1]).toBe('1 transaction has another category in Family, or none.')
  })
})

describe('a recurring item split between two ledgers by a move', () => {
  const item = { itemId: 1, item: 'Hydro', payments: 1, left: 4, joined: false, staysActive: false }

  it('says where it stays active', () => {
    expect(moveDrops(result({ recurringItems: [item] }), 'Personal', 'Family')).toEqual(['Hydro is a recurring item, so its payment and the item go too. 4 payments stay in Personal with the item, which is ended there.'])
    expect(moveDrops(result({ recurringItems: [{ ...item, staysActive: true }] }), 'Personal', 'Family')).toEqual([
      'Hydro is a recurring item, so its payment and the item go too, and the item is ended in Family. 4 payments stay in Personal with the item, which stays active there.',
    ])
    expect(moveDrops(result({ recurringItems: [{ ...item, joined: true, staysActive: true, left: 1 }] }), 'Personal', 'Family')).toEqual([
      'Hydro is a recurring item, so its payment goes too, as a payment of Family’s own recurring item for it. 1 payment stays in Personal with the item, which stays active there.',
    ])
  })
})

describe('a row of a shared account’s All ledgers list', () => {
  const family = { slug: 'family', name: 'Family' }
  const row = (over: Partial<AccountTransaction> = {}): AccountTransaction => ({
    id: 7,
    ledger: family,
    here: false,
    date: '2026-12-01',
    datetime: null,
    amountMinor: -2500,
    transferFeeMinor: 0,
    transferDiscountMinor: 0,
    currency: 'CAD',
    payee: 'SAFEWAY #12',
    payeeName: 'Safeway',
    name: null,
    category: 'Groceries',
    categoryColor: '#16a34a',
    splitByCategory: false,
    tags: ['food', 'trip'],
    transfer: null,
    transaction: { id: 7 } as Transaction,
    notes: null,
    status: 'cleared',
    origin: 'sync',
    split: null,
    balanceAfterMinor: 10000,
    ...over,
  })

  it('is its ledger’s record in full, with the account’s total after it', () => {
    const tx = { id: 7, accountId: 3, categoryId: 12, tags: [{ id: 4, name: 'food', color: null }], balanceAfterMinor: undefined } as unknown as Transaction
    const r = row({ here: true, transaction: tx })
    const listed = toListRow(r, 3)
    expect(listed).toMatchObject({ id: 7, categoryId: 12, tags: tx.tags, balanceAfterMinor: 10000 })
    expect(listed.across).toBe(r)
  })

  it('without its record is the row as the list has it: its tags by name, and no category or transfer', () => {
    const listed = toListRow(row({ transaction: null as never, transfer: { account: { id: 9, name: 'Joint' }, ledger: family } }), 3)
    expect(listed).toMatchObject({ accountId: 3, categoryId: null, transferPairId: null, transferAccountId: null, balanceAfterMinor: 10000 })
    expect(listed.tags.map((t) => t.name)).toEqual(['food', 'trip'])
    expect(new Set(listed.tags.map((t) => t.id)).size).toBe(2)
  })

  it('is only looked at when its ledger isn’t one the caller can use that’s open, or its record didn’t come', () => {
    expect(lookOnly(row(), ['personal', 'family'])).toBe(false)
    expect(lookOnly(row({ here: true }), ['family'])).toBe(false)
    expect(lookOnly(row(), ['personal'])).toBe(true)
    expect(lookOnly(row({ transaction: null as never }), ['family'])).toBe(true)
    // Not a row of an All ledgers list.
    expect(lookOnly(undefined, [])).toBe(false)
    expect(heldElsewhere(row())).toBe('In Family, which is archived. It can’t be changed.')
  })

  it('a selection is split by the ledger that holds each row', () => {
    const personal = { slug: 'personal', name: 'Personal' }
    const rows = [{ id: 1, across: row() }, { id: 2, across: row({ ledger: personal }) }, { id: 3, across: row() }]
    expect([...idsByLedger(rows)]).toEqual([['family', [1, 3]], ['personal', [2]]])
    // A ledger's own list: one request, to that ledger.
    expect([...idsByLedger([{ id: 1 }, { id: 2 }])]).toEqual([[undefined, [1, 2]]])
    expect(idsByLedger([]).size).toBe(0)
  })

  it('a selection in several ledgers can be set to the categories each of them has turned on', () => {
    const c = (id: number, archived = false) => ({ id, archived })
    expect([...commonCategoryIds([[c(1), c(2), c(3)], [c(2), c(3, true), c(4)]])]).toEqual([2])
    // One ledger: its own categories.
    expect([...commonCategoryIds([[c(1), c(5, true)]])]).toEqual([1])
    // A list that hasn't come has none, so nothing is offered.
    expect(commonCategoryIds([[c(1)], undefined]).size).toBe(0)
    expect(commonCategoryIds([]).size).toBe(0)
  })

  it('says its category and colour, or that it’s split by category', () => {
    expect(categoryAcross(row())).toEqual({ name: 'Groceries', color: '#16a34a' })
    expect(categoryAcross(row({ splitByCategory: true })).name).toBe('Split by category')
  })

  it('says a transfer’s other account, with its ledger when another ledger holds that side', () => {
    const trip = { slug: 'trip', name: 'Trip' }
    expect(transferAcross(row({ transfer: { account: { id: 9, name: 'Joint' }, ledger: family } }))).toEqual({ name: 'Joint', ledger: null })
    expect(transferAcross(row({ transfer: { account: { id: 9, name: 'Joint' }, ledger: trip } }))).toEqual({ name: 'Joint · Trip', ledger: trip })
    expect(transferAcross(row({ transfer: { account: null, ledger: null } }))).toEqual({ name: undefined, ledger: null })
  })
})
