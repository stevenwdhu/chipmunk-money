import { expect, it } from 'vitest'
import { canCheckPending } from './bankAccounts'

it('only a pending transaction from a sync, with the bank’s id, can be checked with the bank', () => {
  const tx = { status: 'pending', origin: 'sync', externalId: 'p1' } as const
  expect(canCheckPending(tx)).toBe(true)
  expect(canCheckPending({ ...tx, status: 'cleared' })).toBe(false)
  expect(canCheckPending({ ...tx, origin: 'manual' })).toBe(false)
  expect(canCheckPending({ ...tx, origin: 'import' })).toBe(false)
  expect(canCheckPending({ ...tx, externalId: null })).toBe(false)
  // Not once its account is no longer synced. In a ledger a shared account isn't at home in, the link can't be seen.
  const sharing = { isHome: true } as NonNullable<Parameters<typeof canCheckPending>[1]>['sharing']
  expect(canCheckPending(tx, { bank: null, sharing: null })).toBe(false)
  expect(canCheckPending(tx, { bank: null, sharing })).toBe(false)
  expect(canCheckPending(tx, { bank: null, sharing: { ...sharing!, isHome: false } })).toBe(true)
})
