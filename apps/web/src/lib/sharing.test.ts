import { describe, expect, it } from 'vitest'
import type { MoveResult, SharingChange } from '@chipmunk/shared'
import { accountMoveLines, dropsAnything, keptLine, moveDrops, moveSummary } from './sharing'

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
