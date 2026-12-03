import { describe, expect, it } from 'vitest'
import type { Transaction, TransactionLink } from '@chipmunk/shared'
import { linkBadge, linkedAcross, linkInputs } from './links'

const link = (over: Partial<TransactionLink> = {}): TransactionLink => ({ id: 1, kind: 'refund', transactionId: 7, amountMinor: 500, ledger: null, ...over })
const tx = (amountMinor: number, links: TransactionLink[]) => ({ amountMinor, currency: 'CAD', transferPairId: null, links }) as unknown as Transaction
const family = { slug: 'family', name: 'Family' }

describe('a link with a record another ledger holds', () => {
  it('goes to it in that ledger', () => {
    expect(linkBadge(tx(500, [link()]))).toMatchObject({ text: 'Refund', targetId: 7, ledger: undefined })
    const far = linkBadge(tx(500, [link({ ledger: family })]))!
    expect(far).toMatchObject({ text: 'Refund', targetId: 7, ledger: 'family' })
    expect(far.title).toBe('Money back for an earlier purchase in Family. It counts there, and keeps its own category here. Click to go to the purchase in Family.')
    expect(linkBadge(tx(-2000, [link({ kind: 'payback', ledger: family })]))).toMatchObject({ text: 'Paid back', ledger: 'family' })
  })

  it('has nothing to go to in a ledger the key can’t use', () => {
    const hidden = linkBadge(tx(500, [link({ kind: 'payback', transactionId: null })]))!
    expect(hidden.targetId).toBeNull()
    expect(hidden.title).not.toMatch(/Click/)
  })

  it('is sent again by its id, and tells when another ledger changes too', () => {
    expect(linkInputs([link({ ledger: family }), link({ transactionId: null })])).toEqual([{ transactionId: 7, amountMinor: 500, kind: 'refund' }])
    expect(linkedAcross(tx(500, [link()]))).toBe(false)
    expect(linkedAcross(tx(500, [link({ ledger: family })]))).toBe(true)
  })
})
