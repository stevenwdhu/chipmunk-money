import type { Category, CategoryKind, Transaction } from '@chipmunk/shared'
import { namesAccount } from './transfer'

/** What an Expense or an Income can be filed under: every category that isn't a transfer one. */
export const NOT_TRANSFER: CategoryKind[] = ['expense', 'income']
export const TRANSFER_ONLY: CategoryKind[] = ['transfer']

/** The kinds a record's category can be: transfer categories for a transfer, the others for the rest. */
export const kindsFor = (tx: Pick<Transaction, 'transferPairId' | 'transferAccountId'>) => (namesAccount(tx) ? TRANSFER_ONLY : NOT_TRANSFER)

/** The kinds a category's records can move to: a transfer one's to another transfer one, the others' to any but those. */
export const kindsLike = (c: Pick<Category, 'kind'>) => (c.kind === 'transfer' ? TRANSFER_ONLY : NOT_TRANSFER)

/** The groups a picker offers: only categories of `kinds` (all, without), none in `exclude`, and no empty group. */
export function offered<G extends { categories: Array<Pick<Category, 'id' | 'kind'>> }>(grouped: G[], kinds?: CategoryKind[], exclude?: number[]): G[] {
  if (!kinds && !exclude?.length) return grouped
  return grouped
    .map((g) => ({ ...g, categories: g.categories.filter((c) => (!kinds || kinds.includes(c.kind)) && !exclude?.includes(c.id)) }))
    .filter((g) => g.categories.length)
}

export const KIND_LABELS: Record<CategoryKind, string> = { expense: 'Expense', income: 'Income', transfer: 'Transfer' }
