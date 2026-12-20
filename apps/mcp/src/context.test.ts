import { describe, expect, it } from 'vitest'
import type { Account, Category, Transaction } from '@chipmunk/shared'
import type { ApiClient, Me } from './api'
import { Lookups, toMinor, ToolContext, ToolError, transactionLine, viewTransaction } from './context'

const cat = (id: number, name: string, extra: Partial<Category> = {}): Category => ({
  id,
  name,
  groupId: null,
  kind: 'expense',
  isIncome: false,
  excludeFromTotals: false,
  labelIds: [],
  archived: false,
  sort: id,
  ...extra,
})
const acc = (id: number, name: string, archived = false) => ({ id, name, archived }) as Account

const lk = new Lookups(
  [acc(1, 'TD Chequing'), acc(2, 'Amex Cobalt'), acc(3, 'Old Visa', true)],
  [cat(10, 'Groceries'), cat(11, 'Dining out'), cat(12, 'Coffee'), cat(13, 'Coffee beans'), cat(14, 'Gone', { archived: true })],
  [],
)

describe('name lookups', () => {
  it('finds categories by id, exact name in any case, or a unique partial name', () => {
    expect(lk.category(11)).toBe(11)
    expect(lk.category('11')).toBe(11)
    expect(lk.category('groceries')).toBe(10)
    expect(lk.category('Coffee')).toBe(12) // exact beats partial
    expect(lk.category('dining')).toBe(11)
    expect(lk.category(null)).toBeNull()
    expect(lk.category('uncategorized')).toBeNull()
  })

  it('explains what went wrong so an agent can retry', () => {
    expect(() => lk.category('coff')).toThrow(/matches several categories: “Coffee”, “Coffee beans”/)
    expect(() => lk.category('Snacks')).toThrow(ToolError)
    expect(() => lk.category('Snacks')).toThrow(/Choose one of: “Groceries”, “Dining out”, “Coffee”, “Coffee beans”\./)
    expect(() => lk.category('Gone')).toThrow(/no category called “Gone”/) // archived
    expect(() => lk.category(99)).toThrow(/no category with id 99/)
  })

  it('finds accounts, skipping archived ones unless asked by id', () => {
    expect(lk.account('amex').id).toBe(2)
    expect(lk.account(3).id).toBe(3)
    expect(() => lk.account('Old Visa')).toThrow(/no account called/)
  })

  it('turns dollars into cents without float drift', () => {
    expect(toMinor(-12.99)).toBe(-1299)
    expect(toMinor(0.1 + 0.2)).toBe(30)
    expect(toMinor(1234.565)).toBe(123457)
  })
})

describe('a transfer with a record in another ledger', () => {
  it('names the other ledger’s account, fetching that ledger’s accounts only when needed', async () => {
    const asked: string[] = []
    const api = {
      get: async (path: string) => {
        asked.push(path)
        return path.endsWith('/accounts') ? [acc(7, 'Joint')] : { categories: [], groups: [], labels: [] }
      },
    } as unknown as ApiClient
    const ctx = new ToolContext(api, {} as Me)
    const t = { id: 5, date: '2026-11-30', datetime: null, payee: 'Transfer', name: null, amountMinor: -10000, currency: 'CAD', accountId: 1, categoryId: null, needsReview: false, categorySource: null, notes: null, tags: [], status: 'cleared', transferPairId: 9, transferLedger: { slug: 'family', name: 'Family' }, transferAccountId: 7, transferWaiting: false, transferFeeMinor: 0, transferDiscountMinor: 0, notCounted: false, counting: 'category', counted: true, transferHint: false, links: [], externalId: null, split: null, parts: null } as unknown as Transaction
    const v = viewTransaction(t, await ctx.withOtherSides(lk, [t]))
    expect(v).toMatchObject({ transferAccount: 'Joint', transferLedger: 'family', isTransfer: true })
    expect(transactionLine(v)).toContain('transfer to Joint in family')
    expect(asked).toEqual(['/ledgers/family/accounts', '/ledgers/family/categories'])
    expect(await ctx.withOtherSides(lk, [{ ...t, transferLedger: null, transferAccountId: 2 }])).toBe(lk)
  })
})

describe('a refund or payback link with a record in another ledger', () => {
  it('names the other ledger, or only that a link exists for a ledger the key can’t use', () => {
    const t = { id: 6, date: '2026-11-30', datetime: null, payee: 'Shop', name: null, amountMinor: 2500, currency: 'CAD', accountId: 1, categoryId: null, needsReview: false, categorySource: null, notes: null, tags: [], status: 'cleared', transferPairId: null, transferLedger: null, transferAccountId: null, transferWaiting: false, transferFeeMinor: 0, transferDiscountMinor: 0, notCounted: false, counting: 'category', counted: true, transferHint: false, externalId: null, split: null, parts: null }
    const links = [
      { id: 1, kind: 'refund', transactionId: 9, amountMinor: 1500, ledger: { slug: 'family', name: 'Family' } },
      { id: 2, kind: 'payback', transactionId: null, amountMinor: 1000, ledger: null },
      { id: 3, kind: 'refund', transactionId: 4, amountMinor: 0, ledger: null },
    ]
    const v = viewTransaction({ ...t, links } as unknown as Transaction, lk)
    expect(v.links[0]).toMatchObject({ transactionId: 9, ledger: 'family' })
    const line = transactionLine(v)
    expect(line).toContain('refund $15.00 for #9 in family')
    expect(line).toContain('payback $10.00 for a record in another ledger')
    expect(line).toMatch(/for #4( ·|$)/)
    // Linked in full to a bill in another ledger, it counts there: not counted here says nothing about it being excluded.
    const full = viewTransaction({ ...t, counted: false, links: [links[0]] } as unknown as Transaction, lk)
    expect(transactionLine(full)).not.toContain('excluded')
    expect(transactionLine({ ...full, counting: 'exclude' })).toContain('excluded from totals')
  })
})

describe('a transfer with an account not in Chipmunk', () => {
  it('says so, and is excluded only when set by hand, as a transfer is', () => {
    const t = { id: 7, date: '2026-11-30', datetime: null, payee: 'To Mum', name: null, amountMinor: -5000, currency: 'CAD', accountId: 1, categoryId: null, needsReview: false, categorySource: null, notes: null, tags: [], status: 'cleared', transferPairId: null, transferLedger: null, transferAccountId: null, transferWaiting: false, transferOutside: true, transferFeeMinor: 0, transferDiscountMinor: 0, notCounted: false, counting: 'category', counted: false, transferHint: false, links: [], externalId: null, split: null, parts: null } as unknown as Transaction
    const v = viewTransaction(t, lk)
    expect(v).toMatchObject({ transferOutside: true, isTransfer: false })
    expect(transactionLine(v)).toContain('transfer with an account not in Chipmunk')
    expect(transactionLine(v)).not.toContain('excluded')
    expect(transactionLine({ ...v, counted: true })).toContain('counts in totals')
  })
})

describe('a balance adjustment', () => {
  it('says so where its category would be, and nothing about totals', () => {
    const t = { id: 8, date: '2026-12-20', datetime: null, payee: 'Balance adjustment', name: null, amountMinor: 1500, currency: 'CAD', accountId: 1, categoryId: null, needsReview: false, categorySource: null, notes: null, tags: [], status: 'cleared', transferPairId: null, transferLedger: null, transferAccountId: null, transferWaiting: false, transferOutside: false, transferFeeMinor: 0, transferDiscountMinor: 0, notCounted: true, counting: 'exclude', counted: false, transferHint: false, adjustment: true, links: [], externalId: null, split: null, parts: null } as unknown as Transaction
    const v = viewTransaction(t, lk)
    expect(v.adjustment).toBe(true)
    const line = transactionLine(v)
    expect(line).toContain(' · balance adjustment · ')
    expect(line).not.toContain('uncategorized')
    expect(line).not.toContain('excluded')
  })
})
