import { formatMoney, type Transaction, type TransferCandidate } from '@chipmunk/shared'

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

/**
 * A side's sum, line by line: the transfer's amount, what its fee and discount add or take off on this
 * side (a fee adds to what leaves and takes from what arrives, a discount the other way), and the total
 * that hits the account. Null with neither.
 */
export function feeLines(tx: Pick<Transaction, 'amountMinor' | 'transferFeeMinor' | 'transferDiscountMinor' | 'currency'>) {
  const { transferFeeMinor: fee, transferDiscountMinor: discount } = tx
  if (!fee && !discount) return null
  const isIn = tx.amountMinor > 0
  const total = Math.abs(tx.amountMinor)
  const money = (minor: number, signed = false) => formatMoney(minor, tx.currency, { signed })
  return [
    { label: 'Amount', text: money(transferAmount(total, isIn, fee, discount)) },
    ...(fee ? [{ label: 'Fee', text: money(isIn ? -fee : fee, true) }] : []),
    ...(discount ? [{ label: 'Discount', text: money(isIn ? discount : -discount, true) }] : []),
    { label: 'Total', text: money(total) },
  ]
}

/** A transfer with another account of the ledger: bonded to its other side, or waiting for it. */
export const namesAccount = (tx: Pick<Transaction, 'transferPairId' | 'transferAccountId'>) => !!tx.transferPairId || tx.transferAccountId !== null

/** Can be selected for bulk changes: anything but a transfer with another account, which has two sides to keep in step. */
export const selectable = (tx: Pick<Transaction, 'transferPairId' | 'transferAccountId'>) => !namesAccount(tx)
export const NOT_SELECTABLE = 'A transfer is changed one at a time'

/**
 * A list with each transfer whose two sides are both in it, posted and on the same day, as one row:
 * the side that pays stays, and `into` has the side it hides, by the paying side's id. A row of
 * another ledger's list is left alone.
 */
export function foldTransfers<T extends Pick<Transaction, 'id' | 'date' | 'status' | 'amountMinor' | 'transferPairId'> & { across?: unknown }>(all: T[]) {
  const byId = new Map(all.map((t) => [t.id, t]))
  const into = new Map<number, T>()
  for (const out of all) {
    const other = out.amountMinor < 0 && !out.across && out.transferPairId !== null ? byId.get(out.transferPairId) : undefined
    if (!other || other.across || other.transferPairId !== out.id || other.amountMinor < 0) continue
    if (other.date !== out.date || out.status === 'pending' || other.status === 'pending') continue
    into.set(out.id, other)
  }
  const hidden = new Set([...into.values()].map((t) => t.id))
  return { items: hidden.size ? all.filter((t) => !hidden.has(t.id)) : all, into }
}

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

/** A line of the list of a transfer's other sides: a record's id, or the last line (a new record, or the bank's to wait for). */
export type TransferChoice = number | 'new'
type Offered = { transaction: Pick<Transaction, 'id'> } & Pick<TransferCandidate, 'auto' | 'current'>

/**
 * The line that's on: yours (`picked`) while it's still offered, else the other side it has now, else
 * the one the app picks by itself, else the last line.
 */
export function transferChoice(candidates: Offered[], picked: TransferChoice | null): TransferChoice {
  if (picked === 'new' || candidates.some((c) => c.transaction.id === picked)) return picked!
  return (candidates.find((c) => c.current) ?? candidates.find((c) => c.auto))?.transaction.id ?? 'new'
}

/**
 * What saving sends for the line that's on. Nothing with no candidates (the app picks, as before),
 * for the other side it has already, and for the last line when its other side there was entered in
 * the app (`keepsEntered`), which is that new record. `transferNew` goes with `transferAccountId`.
 */
export function transferChoiceFields(candidates: Offered[], choice: TransferChoice, keepsEntered: boolean): { transferPairId?: number; transferNew?: true } {
  if (!candidates.length) return {}
  if (choice === 'new') return keepsEntered ? {} : { transferNew: true }
  return candidates.some((c) => c.current && c.transaction.id === choice) ? {} : { transferPairId: choice }
}
