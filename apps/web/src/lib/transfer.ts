import { formatMoney, type Transaction } from '@chipmunk/shared'

/**
 * A transfer has one amount and two sides. Each side has its own fee and discount, and a total:
 * what leaves or reaches its account. Money out is the amount plus the fee less the discount, money
 * in is the amount less the fee plus the discount. All in minor units, 0 or more, as the server
 * works them out (services/transactions.ts).
 */
export const sideTotal = (amountMinor: number, isIn: boolean, feeMinor: number, discountMinor: number) =>
  amountMinor + (isIn ? -1 : 1) * (feeMinor - discountMinor)

/** The transfer's amount, from one side's total. */
export const transferAmount = (totalMinor: number, isIn: boolean, feeMinor: number, discountMinor: number) =>
  totalMinor - (isIn ? -1 : 1) * (feeMinor - discountMinor)

/** "including fee $1.00", "including discount $5.00", or both: under a transfer's amount. Null with neither. */
export function feeNote(tx: Pick<Transaction, 'transferFeeMinor' | 'transferDiscountMinor' | 'currency'>): string | null {
  const parts = [
    tx.transferFeeMinor && `fee ${formatMoney(tx.transferFeeMinor, tx.currency)}`,
    tx.transferDiscountMinor && `discount ${formatMoney(tx.transferDiscountMinor, tx.currency)}`,
  ].filter(Boolean)
  return parts.length ? `including ${parts.join(' and ')}` : null
}

/** A transfer with another account of the ledger: bonded to its other side, or waiting for it. */
export const namesAccount = (tx: Pick<Transaction, 'transferPairId' | 'transferAccountId'>) => !!tx.transferPairId || tx.transferAccountId !== null

/** "Transfer to Savings", by the account on its other end. */
export const transferWith = (tx: Pick<Transaction, 'amountMinor'>, account: string | undefined) =>
  `Transfer ${tx.amountMinor < 0 ? 'to' : 'from'} ${account ?? 'another account'}`

/** The line under the editor's title. */
export function editorDescription(tx: Transaction | null) {
  const note = tx && feeNote(tx)
  const fee = tx && note ? ` ${formatMoney(Math.abs(tx.amountMinor), tx.currency)} ${note}.` : ''
  if (!tx?.transferPairId) return `Amounts are in CAD.${fee}`
  return `${tx.transferMatched ? 'One side of a transfer. A side from a bank or a file keeps its own details.' : 'Changes apply to both sides of the transfer.'}${fee}`
}
