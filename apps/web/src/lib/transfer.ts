import { formatMoney, type Category, type CategoryKind, type Counting, type Transaction, type TransactionUpdate, type TransferCandidate } from '@chipmunk/shared'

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

/** Entered by hand and not a bank's since: its amount is yours to type. A bank's or a file's record keeps the amount it came with. */
export const handEntered = (tx: Pick<Transaction, 'origin' | 'externalId'>) => tx.origin === 'manual' && !tx.externalId

/**
 * The transfer's amount and each side's total, from the one number that's typed: this side's total
 * (`typesTotal`: a bank's or a file's record, or a side of a matched transfer) or the transfer's
 * amount. The other side's total is its record's when that is a bank's or a file's (`otherFixedMinor`),
 * else worked out from the amount with its own fee and discount, as the server does.
 */
export function transferTotals(s: { typedMinor: number; typesTotal: boolean; ownIn: boolean; fee: number; discount: number; pairFee: number; pairDiscount: number; otherFixedMinor: number | null }) {
  const amount = s.typesTotal ? transferAmount(s.typedMinor, s.ownIn, s.fee, s.discount) : s.typedMinor
  return {
    amount,
    own: s.typesTotal ? s.typedMinor : sideTotal(amount, s.ownIn, s.fee, s.discount),
    other: s.otherFixedMinor ?? sideTotal(amount, !s.ownIn, s.pairFee, s.pairDiscount),
  }
}

type Side = { totalMinor: number; isIn: boolean; feeMinor: number; discountMinor: number }
/**
 * How far apart a transfer's two sides are, by the server's rule: what leaves, less its fee, plus its
 * discount, is what arrives, plus its fee, less its discount. 0: they balance.
 */
export const sidesApart = (a: Side, b: Side) =>
  Math.abs(transferAmount(a.totalMinor, a.isIn, a.feeMinor, a.discountMinor) - transferAmount(b.totalMinor, b.isIn, b.feeMinor, b.discountMinor))

type SideFees = { feeMinor: number; discountMinor: number }
/**
 * The From side's fee and discount when a record with another amount is chosen as the other side, so
 * that both records keep their totals: what leaves (`fromTotalMinor`) over what the To side has as
 * the transfer's amount is a fee, and under it a discount. `from`: what the From side has now. Null:
 * that fits already, so nothing changes. `before`: what the From side had before an earlier choice
 * filled it in. When that fits, it comes back as it was.
 */
export function nearFill(fromTotalMinor: number, to: Omit<Side, 'isIn'>, from: SideFees, before: SideFees | null): SideFees | null {
  const gap = fromTotalMinor - transferAmount(to.totalMinor, true, to.feeMinor, to.discountMinor)
  const fits = (f: SideFees) => f.feeMinor - f.discountMinor === gap
  if (before && fits(before)) return before
  return fits(from) ? null : { feeMinor: Math.max(gap, 0), discountMinor: Math.max(-gap, 0) }
}

/** What a choice of a record with another amount filled in on the side that pays (`after`), and what that side had (`before`). */
export type Filled = { side: 'own' | 'pair'; before: SideFees; after: SideFees }
/**
 * What a side's fee and discount go back to when the choice that filled them in is dropped. `now`:
 * what the side has. Null: nothing was filled in on that side, or you typed over it since, and that stays.
 */
export const fillBefore = (was: Filled | null, side: Filled['side'], now: SideFees): SideFees | null =>
  was && was.side === side && was.after.feeMinor === now.feeMinor && was.after.discountMinor === now.discountMinor ? was.before : null

/** The line under a transfer's two sides when they don't balance. */
export const balanceLine = (apartMinor: number, currency?: string) => `The two sides are ${formatMoney(apartMinor, currency)} apart`

/**
 * The category the server gives a transfer when none is chosen (matching.ts transferCategoryId):
 * "Credit card payment" when a credit card receives, else "Transfer", else the first transfer category.
 */
export function defaultTransferCategory(categories: Array<Pick<Category, 'id' | 'name' | 'kind' | 'archived'>>, receives: string | undefined): number | null {
  const own = categories.filter((c) => c.kind === 'transfer' && !c.archived).sort((a, b) => a.id - b.id)
  const name = receives === 'credit' ? 'Credit card payment' : 'Transfer'
  return (own.find((c) => c.name === name) ?? own[0])?.id ?? null
}

/**
 * The transfer category a record that looks like a transfer is shown under, as a suggestion: the
 * one a link would give it. "Credit card payment" for money into a credit card, or when the bank's
 * own label says so.
 */
export const hintCategory = (tx: Pick<Transaction, 'amountMinor' | 'bankCategory'>, categories: Parameters<typeof defaultTransferCategory>[0], accountType: string | undefined) =>
  defaultTransferCategory(categories, (tx.amountMinor > 0 && accountType === 'credit') || /credit card payment/i.test(tx.bankCategory ?? '') ? 'credit' : undefined)

/**
 * The transfer category a link keeps when none is sent (matching.ts bond): this record's when it's
 * in one already (a legacy record), else its other side's. Null: neither, so the server's default.
 */
export const bondedCategory = (kindOf: (id: number | null) => CategoryKind | undefined, ownId: number | null, otherId: number | null) =>
  [ownId, otherId].find((id) => kindOf(id) === 'transfer') ?? null

type Money = Partial<Record<'amountMinor' | 'transferFeeMinor' | 'transferDiscountMinor' | 'pairFeeMinor' | 'pairDiscountMinor', number>>
type HasMoney = Pick<Transaction, 'amountMinor' | 'transferFeeMinor' | 'transferDiscountMinor'>
/**
 * An update's amount, fees and discounts without the ones the record (and its other side, `pair`) has
 * already. The server takes any of them sent as touched and reworks a hand-entered other side from
 * it, so a save that changes none sends none, and a pair a bank sync left apart stays as it is.
 */
export function moneyChanged<T extends Money>(sent: T, before: HasMoney, pair: HasMoney | null): Partial<T> {
  const has: Money = {
    amountMinor: before.amountMinor,
    transferFeeMinor: before.transferFeeMinor,
    transferDiscountMinor: before.transferDiscountMinor,
    pairFeeMinor: pair?.transferFeeMinor,
    pairDiscountMinor: pair?.transferDiscountMinor,
  }
  return Object.fromEntries(Object.entries(sent).filter(([k, v]) => v !== has[k as keyof Money])) as Partial<T>
}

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

/** A transfer of either kind: with another account the app keeps, or with one it doesn't (`transferOutside`). */
export const isTransfer = (tx: Pick<Transaction, 'transferPairId' | 'transferAccountId' | 'transferOutside'>) => namesAccount(tx) || tx.transferOutside

/** The other account picker's choice for an account not in Chipmunk, as its account id: no account has it. */
export const OUTSIDE = -1
/** Said where an outside transfer's other account would be named. */
export const OUTSIDE_NAME = 'an account not in Chipmunk'

/** Can be selected for bulk changes: anything but a transfer with another account, which has two sides to keep in step. */
export const selectable = (tx: Pick<Transaction, 'transferPairId' | 'transferAccountId'>) => !namesAccount(tx)
export const NOT_SELECTABLE = 'A transfer is changed one at a time'

/**
 * A list with each transfer whose two sides are both in it as one row: the side that pays stays, and
 * `into` has the side it hides, by the paying side's id. A transfer you entered is one thing, so it
 * always folds. A matched one is two records: it folds when both are posted on the same day, and
 * not at all with `enteredOnly` (a computer's lists). A row of another ledger's list is left alone, and
 * so is a side whose other side another ledger holds (`transferLedger`): that one is never in this list.
 */
export function foldTransfers<T extends Pick<Transaction, 'id' | 'date' | 'status' | 'amountMinor' | 'transferPairId'> & { across?: unknown; transferEntered?: boolean; transferLedger?: unknown }>(
  all: T[],
  enteredOnly = false,
) {
  const byId = new Map(all.map((t) => [t.id, t]))
  const into = new Map<number, T>()
  for (const out of all) {
    const other = out.amountMinor < 0 && !out.across && !out.transferLedger && out.transferPairId !== null ? byId.get(out.transferPairId) : undefined
    if (!other || other.across || other.transferPairId !== out.id || other.amountMinor < 0) continue
    if (!out.transferEntered && (enteredOnly || other.date !== out.date || out.status === 'pending' || other.status === 'pending')) continue
    into.set(out.id, other)
  }
  const hidden = new Set([...into.values()].map((t) => t.id))
  return { items: hidden.size ? all.filter((t) => !hidden.has(t.id)) : all, into }
}

/** "Transfer to Savings", by the account on its other end. */
export const transferWith = (tx: Pick<Transaction, 'amountMinor'>, account: string | undefined) =>
  `Transfer ${tx.amountMinor < 0 ? 'to' : 'from'} ${account ?? 'another account'}`

/** A transfer's other account as lists name it: with its ledger when another ledger holds the other side ("Joint · Family"), as the server names it in a payee. */
export const acrossName = (account: string | undefined, ledger: { name: string } | null) => (ledger ? [account, ledger.name].filter(Boolean).join(' · ') : account)

type Across = { transferLedger?: Transaction['transferLedger'] }

/** The line under the editor's title. */
export function editorDescription(tx: Transaction | null) {
  const note = tx && feeNote(tx)
  const fee = tx && note ? ` ${formatMoney(Math.abs(tx.amountMinor), tx.currency)} ${note}.` : ''
  if (!tx?.transferPairId) return `Amounts are in CAD.${fee}`
  return `${tx.transferEntered ? 'Changes apply to both sides of the transfer.' : 'One of the two records of a transfer. Each keeps its own date, payee and name.'}${fee}`
}

/**
 * What saving does to a transfer's other side when it stops being the other side: the type is now
 * Expense or Income, or (`still`) it's a transfer with another account or another record. Only a
 * record the app added for the transfer is deleted. `account`: the other side's, with its ledger when
 * another ledger holds that record (acrossName). Such a record is never changed from here: it stays
 * in its ledger and counts again there.
 */
export function endingNote(tx: Pick<Transaction, 'transferEntered' | 'transferPairAdded'> & Across, still: boolean, account: string, otherItem = false) {
  if (tx.transferEntered) return `Saving deletes the other side of this transfer, the record in ${account}.`
  if (tx.transferPairAdded) return `Saving deletes the record in ${account}, which the app added for this transfer. This record stays.`
  if (tx.transferLedger)
    return still ? `The record in ${account} stops being the other side. It stays there and counts again.` : `Saving ends this transfer. Both records stay, and the one in ${account} counts again there.`
  return still
    ? `The record in ${account} stops being the other side. It stays and ${goesBack(otherItem)}.`
    : `Saving ends this transfer. Both records stay, and the one in ${account} ${goesBack(otherItem)}.`
}

/** What a record that's no transfer any more gets: a recurring item's payment takes the item's category. */
const goesBack = (item: unknown) => (item ? 'takes its recurring item’s category' : 'goes back to uncategorized')

/**
 * "Not a transfer" on a matched transfer: the line under it and the message after. Both records stay
 * and lose the transfer's category, a recurring item's payment for its item's. Only a record the app
 * added for the transfer is deleted. `account`: the other side's, `otherItem`: it's an item's payment.
 */
export function notTransferWords(tx: Pick<Transaction, 'transferPairAdded'> & Partial<Pick<Transaction, 'recurringItemId'>> & Across, account: string, otherItem = false) {
  if (tx.transferLedger) return { note: `Both records stay. The one in ${account} counts again there.`, done: `No longer a transfer. The record in ${account} stays there and counts again.` }
  if (tx.transferPairAdded)
    return {
      note: `Deletes the record in ${account}, which the app added for this transfer. This record stays and ${goesBack(tx.recurringItemId)}.`,
      done: `No longer a transfer. The record in ${account} was deleted.`,
    }
  if (!tx.recurringItemId && !otherItem) return { note: 'Both records stay and go back to uncategorized.', done: 'No longer a transfer. Both records stay, uncategorized.' }
  const note = `Both records stay. This one ${goesBack(tx.recurringItemId)}, and the one in ${account} ${goesBack(otherItem)}.`
  return { note, done: `No longer a transfer. ${note}` }
}

/** What Delete deletes, on its button and in the message after: both records when the other side is one the app added, else this one. */
export function deleteWords(tx: Pick<Transaction, 'transferPairId' | 'transferPairAdded'> & Across) {
  if (!tx.transferPairId) return { button: 'Delete', done: 'Transaction deleted' }
  if (tx.transferLedger) return { button: 'Delete this record', done: `Record deleted. Its other side stays in ${tx.transferLedger.name} and counts again there.` }
  return tx.transferPairAdded
    ? { button: 'Delete both records', done: 'Transfer deleted, both records' }
    : { button: 'Delete this record', done: 'Record deleted. Its other side stays, uncategorized.' }
}

type Kind = 'expense' | 'income' | 'transfer'
type SaveFields = Pick<
  TransactionUpdate,
  'categoryId' | 'transferAccountId' | 'transferPairId' | 'transferNew' | 'transferOutside' | 'counting' | 'transferFeeMinor' | 'transferDiscountMinor' | 'pairFeeMinor' | 'pairDiscountMinor'
>

/**
 * What saving the form sends for the type, the category, the other account and Exclude from totals.
 * The amount, date and the rest are the form's own.
 * - A transfer: its other account when that's new, changed or still waited for, a transfer category
 *   only when you picked one it doesn't have (`transferCategoryId`, null: not picked, so the server's
 *   own), its fees and the record chosen as its other side (`side`).
 * - An expense or income: its category (`categoryId`, undefined: leave it, as for one split into
 *   categories), and that it's no transfer any more when it was one.
 * - A transfer with an account not in Chipmunk (`transferAccountId` OUTSIDE): `transferOutside`, with no
 *   fees and no other side. Changed to an expense or income, `transferOutside: false`.
 * - Both: `counting` when it changed, or it becomes or stops being a transfer (the server would set it
 *   back to follow its category). Undefined: the form has no switch, as on a transfer inside the ledger.
 */
export function saveFields(s: {
  kind: Kind
  /** The record as it was. Null: a new one. */
  before: Pick<Transaction, 'categoryId' | 'transferPairId' | 'transferAccountId' | 'transferWaiting' | 'transferOutside' | 'counting'> | null
  categoryId: number | null | undefined
  transferCategoryId: number | null
  transferAccountId: number | null
  counting: Counting | undefined
  fees: Pick<SaveFields, 'transferFeeMinor' | 'transferDiscountMinor' | 'pairFeeMinor' | 'pairDiscountMinor'>
  side: Pick<SaveFields, 'transferPairId' | 'transferNew'>
}): SaveFields {
  const { before } = s
  const counting = s.counting && (!before || s.counting !== before.counting || isTransfer(before) !== (s.kind === 'transfer')) ? { counting: s.counting } : {}
  if (s.kind === 'transfer') {
    const category = before ? s.transferCategoryId !== null && s.transferCategoryId !== before.categoryId : true
    if (s.transferAccountId === OUTSIDE)
      return { ...(before?.transferOutside ? {} : { transferOutside: true }), ...(category ? { categoryId: s.transferCategoryId } : {}), ...counting }
    const names = !before || s.transferAccountId !== before.transferAccountId || before.transferWaiting || !!s.side.transferNew
    return {
      ...(names ? { transferAccountId: s.transferAccountId } : {}),
      ...(category ? { categoryId: s.transferCategoryId } : {}),
      ...s.fees,
      ...s.side,
      ...counting,
    }
  }
  if (!before) return { categoryId: s.categoryId, transferAccountId: null, ...counting }
  // Its transfer category goes, unless an expense or income one was picked.
  if (before.transferOutside) return { transferOutside: false, ...(s.categoryId == null ? {} : { categoryId: s.categoryId }), ...counting }
  // A transfer ended with no category picked sends none: the server takes its transfer category off, and a recurring item's payment takes the item's.
  const keeps = s.categoryId === undefined || (namesAccount(before) && s.categoryId === null)
  return {
    ...(keeps ? {} : { categoryId: s.categoryId }),
    ...(namesAccount(before) ? { transferPairId: null } : {}),
    ...counting,
  }
}

/** A category's Exclude from totals switch leaves an expense or income out: a transfer category's is for transfers. */
const excludes = (c: Pick<Category, 'kind' | 'excludeFromTotals'> | undefined) => !!c && c.kind !== 'transfer' && c.excludeFromTotals

/**
 * The small tag a row has for totals. `Excluded`: set to Exclude by hand, or it follows an expense or
 * income category whose switch is on (every part, for one split into categories). `Counted`: a
 * transfer side that counts. Else none, as for most records.
 */
export function totalsTag(
  tx: Pick<Transaction, 'counting' | 'counted' | 'categoryId' | 'parts' | 'transferPairId' | 'transferAccountId' | 'adjustment'>,
  categoryOf: (id: number) => Pick<Category, 'kind' | 'excludeFromTotals'> | undefined,
): 'Excluded' | 'Counted' | null {
  // A balance adjustment never counts: its label says so already.
  if (tx.adjustment) return null
  if (tx.counting === 'exclude') return 'Excluded'
  const of = (id: number | null) => (id === null ? undefined : categoryOf(id))
  if (namesAccount(tx) || of(tx.categoryId)?.kind === 'transfer') return tx.counted ? 'Counted' : null
  const follows = tx.counting === 'category' && (tx.parts?.length ? tx.parts.every((p) => excludes(of(p.categoryId))) : excludes(of(tx.categoryId)))
  return follows ? 'Excluded' : null
}
/** What a totals tag means, as its title. */
export const TOTALS_TITLE = { Excluded: 'Excluded from totals', Counted: 'Counts in totals' } as const

/** A line of the list of a transfer's other sides: a record's id, or the last line (a new record, or the bank's to wait for). */
export type TransferChoice = number | 'new'
type Offered = { transaction: Pick<Transaction, 'id'> } & Pick<TransferCandidate, 'auto' | 'current' | 'exact'>

/**
 * The list as the form uses it. A transfer that keeps its other side (`keeps`) has that record in the
 * list. When it isn't (a payment split between ledgers is never offered), no list is shown and
 * nothing is chosen, so that saving leaves the other side alone.
 */
export const listed = <C extends Offered>(candidates: C[], keeps: boolean): C[] => (keeps && !candidates.some((c) => c.current) ? [] : candidates)

/**
 * The line that's on: yours (`picked`) while it's still offered, else the other side it has now, else
 * the one the app picks by itself, else the last line.
 */
export function transferChoice(candidates: Offered[], picked: TransferChoice | null): TransferChoice {
  if (picked === 'new' || candidates.some((c) => c.transaction.id === picked)) return picked!
  return (candidates.find((c) => c.current) ?? candidates.find((c) => c.auto))?.transaction.id ?? 'new'
}

/**
 * What saving sends for the line that's on. Nothing with no candidates of its amount and the last
 * line on (the app picks, and finds none), for the other side it has already, and for the last line when its other side there is a record the
 * app added for it (`pairAdded`, the server's rule), which is that new record. A hand-entered record
 * that was there on its own is replaced. `transferNew` goes with `transferAccountId`.
 */
export function transferChoiceFields(candidates: Offered[], choice: TransferChoice, pairAdded: boolean): { transferPairId?: number; transferNew?: true } {
  if (choice === 'new') return pairAdded || !candidates.some((c) => c.exact) ? {} : { transferNew: true }
  return candidates.some((c) => c.current && c.transaction.id === choice) ? {} : { transferPairId: choice }
}
