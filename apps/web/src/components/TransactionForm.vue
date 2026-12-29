<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { watchDebounced } from '@vueuse/core'
import { toast } from 'vue-sonner'
import { ArrowDown, ArrowUpDown, Loader2, Sparkles, Trash2 } from '@lucide/vue'
import { formatMoney, parseMoney, recurringLabel, TRANSFER_PAYEE, type CategorySuggestion, type Counting, type Transaction } from '@chipmunk/shared'
import FilterOutOfReport from '@/components/FilterOutOfReport.vue'
import AccountSelect from '@/components/AccountSelect.vue'
import BankDataDialog from '@/components/BankDataDialog.vue'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import CategoryPartsEditor from '@/components/CategoryPartsEditor.vue'
import CategoryPicker from '@/components/CategoryPicker.vue'
import FieldLabel from '@/components/FieldLabel.vue'
import InfoTip from '@/components/InfoTip.vue'
import LedgerMark from '@/components/ledger/LedgerMark.vue'
import PaybackDialog from '@/components/PaybackDialog.vue'
import RefundPicker from '@/components/RefundPicker.vue'
import MoveToMenu from '@/components/sharing/MoveToMenu.vue'
import SplitPaymentDialog from '@/components/sharing/SplitPaymentDialog.vue'
import TagInput from '@/components/TagInput.vue'
import TransactionLinks from '@/components/TransactionLinks.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import {
  suggestCategory,
  useAccounts,
  useCategories,
  useInvalidateAll,
  useLedgers,
  useOtherAccounts,
  useRecurring,
  useRecurringMutations,
  usePayeeNameMutations,
  useSettings,
  useTransaction,
  useTransactionMutations,
  useTransferCandidates,
} from '@/composables/queries'
import { useIsDesktop } from '@/composables/useBreakpoint'
import { useCheckPending } from '@/composables/useCheckPending'
import { usePayeeOptions } from '@/composables/usePayeeOptions'
import { useToday } from '@/composables/useToday'
import { errorMessage } from '@/lib/api'
import { canCheckPending } from '@/lib/bankAccounts'
import { money, shortDate } from '@/lib/format'
import { checkLines, partLines, type PartLine } from '@/lib/parts'
import { currentLedger, ledgerApi, useLedger } from '@/lib/ledger'
import { couldBePaidBack, couldBeRefund, linkedAcross } from '@/lib/links'
import { titleOf } from '@/lib/payee'
import { NOT_TRANSFER, TRANSFER_ONLY } from '@/lib/categories'
import {
  acrossName,
  balanceLine,
  bondedCategory,
  defaultTransferCategory,
  deleteWords,
  endingNote,
  handEntered,
  isTransfer,
  listed,
  moneyChanged,
  namesAccount,
  OUTSIDE,
  saveFields,
  sideTotal,
  nearFill,
  fillBefore,
  type Filled,
  sidesApart,
  transferAmount,
  transferChoice,
  transferChoiceFields,
  transferTotals,
  type TransferChoice,
} from '@/lib/transfer'
import { MOVE_SPLIT, SHARES_OVER, sharedNote, splitHeading as splitHeadingOf, splitLock } from '@/lib/sharing'
import { cn } from '@/lib/utils'
import { useUiStore, type QuickAddDefaults } from '@/stores/ui'

const props = defineProps<{ transaction: Transaction | null; defaults: QuickAddDefaults }>()
const emit = defineEmits<{ done: [] }>()

type Kind = 'expense' | 'income' | 'transfer'
const LAST_ACCOUNT = 'st-last-account'

const today = useToday()
const { active: accounts, byId: accountsById } = useAccounts()
const { categories, byId: categoriesById } = useCategories()
const settings = useSettings()
const m = useTransactionMutations()
/** A change to a transfer linked with a record in another ledger changes that ledger too. */
const invalidateAll = useInvalidateAll()
const ui = useUiStore()
const isDesktop = useIsDesktop()
/** The ledger that holds it (the editor's LedgerScope), and its API. */
const here = useLedger()
const lapi = ledgerApi(here)

const editing = computed(() => props.transaction)
/** A balance adjustment: only its date, signed amount, name, notes and tags are yours to change. */
const adjustment = computed(() => !!editing.value?.adjustment)
/** A synced or imported one's payee is what the bank or file sent: matching and learning go by it. */
const payeeLocked = computed(() => !!editing.value && editing.value.origin !== 'manual')

// Part of a card payment split between the ledgers that share its account. A split row (another
// ledger's share, or what this one gave) has its amount, date, account and payee from the split,
// and the payment keeps its date, account and payee while it's split. The server refuses those
// changes, so they can't be made here, and the reason is said.
const { current: ledger, all: ledgers } = useLedgers()
const split = computed(() => editing.value?.split ?? null)
const splitRow = computed(() => !!split.value && split.value.part !== 'payment')
const splitLocked = computed(() => (split.value ? splitLock(split.value, ledger.value?.name ?? 'this ledger') : null))
const splitHeading = computed(() => (split.value ? splitHeadingOf(split.value, ledger.value?.name ?? 'this ledger') : ''))
/** The payee as it is, not typed over: the bank's or file's, or a split's. */
const payeeFixed = computed(() => payeeLocked.value || !!split.value)
const payeeHint = computed(() =>
  split.value
    ? (splitLocked.value ?? undefined)
    : payeeLocked.value
      ? 'As the bank or file sent it. Matching and learning go by it, so it stays as it is. Rename the payee to show another name on all its transactions.'
      : undefined,
)
const splitOpen = ref(false)

// Renaming its payee, on all of the payee's transactions: a payee name rule is made or changed, right
// here, apart from saving.
const names = usePayeeNameMutations()
const renaming = ref(false)
const renameText = ref('')
const renameInput = useTemplateRef<InstanceType<typeof Input>>('renameInput')
watch(() => editing.value?.id, () => (renaming.value = false))
async function startRename() {
  const tx = editing.value
  if (!tx) return
  renameText.value = tx.payeeName
  renaming.value = true
  await nextTick()
  const el = renameInput.value?.$el as HTMLInputElement | undefined
  el?.focus()
  el?.select()
}
async function saveRename() {
  const tx = editing.value
  if (!tx) return
  const name = renameText.value.trim() || null
  try {
    const { rule } = await names.rename.mutateAsync({ payee: tx.payee, name })
    renaming.value = false
    if (rule) {
      const n = rule.transactionCount
      toast.success(`The payee is ${rule.name}`, { description: `On ${n === 1 ? 'its transaction' : `all ${n} of its transactions`}, and new ones. Custom rules are in App settings → Payees.` })
    } else toast.success('The payee goes by what the rules call it again')
    // The copy open here, named again (what you've typed stays).
    ui.openEdit(await lapi.get<Transaction>(`/transactions/${tx.id}`), false, here())
  } catch (err) {
    toast.error(errorMessage(err))
  }
}
// The recurring item it's a payment of, and a way to say it isn't.
const recurring = useRecurring()
const rm = useRecurringMutations()
const recurringItem = computed(() => (editing.value?.recurringItemId ? recurring.data.value?.find((i) => i.id === editing.value!.recurringItemId) : undefined))
async function notPartOfItem() {
  const tx = editing.value
  if (!tx?.recurringItemId) return
  try {
    const item = await rm.notPayment.mutateAsync({ id: tx.recurringItemId, transactionId: tx.id })
    toast.success(`No longer part of ${recurringLabel(item)}`, { description: namesAccount(tx) ? 'It keeps its transfer category.' : 'It’s uncategorized now.' })
    emit('done')
  } catch (err) {
    toast.error(errorMessage(err))
  }
}
/** Money in linked in full (a refund, a payback) has the category of what it pays back: shown greyed out, never changed here. */
const isRefund = computed(() => editing.value?.categorySource === 'linked')
/** A refund of one purchase has that purchase's name (and follows it), so it isn't yours to change. */
const nameLocked = computed(() => {
  const tx = editing.value
  return !!tx && tx.amountMinor > 0 && tx.links.length === 1 && tx.links[0]!.kind === 'refund'
})
const canBeRefund = computed(() => !!editing.value && couldBeRefund(editing.value))
const canBePaidBack = computed(() => !!editing.value && couldBePaidBack(editing.value))
const paybackOpen = ref(false)
/** Linked as a refund or payback: it shows as one, with the category of what it pays back, keeping what you've typed. */
function linkedRefund(tx: Transaction) {
  ui.editing = tx
  categoryId.value = tx.categoryId
  categoryTouched.value = true
  suggestion.value = null
  // The new category is saved already: not a change of yours.
  const before = JSON.parse(initial.value || '[]') as unknown[]
  // Linked in full, a split into categories is undone. Otherwise the lines stay as typed, saved or not.
  const full = tx.categorySource === 'linked'
  if (full) parts.value = null
  if (before.length) {
    before[4] = tx.categoryId
    if (full) before[12] = null
    initial.value = JSON.stringify(before)
  }
}

const kind = ref<Kind>('expense')
const amountText = ref('')
const payee = ref('')
/** What it is; a recurring item's payments share the item's name. */
const name = ref('')
/** An expense's or an income's category. A transfer's is `transferCategory`. */
const categoryId = ref<number | null>(null)
/** The transfer category you picked for a transfer. Null: the one it has, or the one the server gives it. */
const transferCategory = ref<number | null>(null)
/** Exclude from totals as stored: `category` follows the category's switch, `exclude` and `include` are set by hand. */
const counting = ref<Counting>('category')
const accountId = ref<number | null>(null)
/** A transfer's other account. */
const transferAccountId = ref<number | null>(null)
/** The line you chose in the list of records that could be its other side, null until you do. Another account starts over. */
const picked = ref<TransferChoice | null>(null)
/** The fee and discount a choice of a record with another amount filled in, on the side that pays, and what that side had before. */
const filled = ref<Filled | null>(null)
watch(transferAccountId, () => {
  picked.value = null
  takeBack()
})
/** The side this transaction's account is on: From (out) or To (in). One that exists starts as its amount says. */
const direction = ref<'out' | 'in'>('out')
/** Each side's fee and discount as typed (`pair`: the other side's), and whether its fields are open. */
const feeText = reactive({ own: { fee: '', discount: '' }, pair: { fee: '', discount: '' } })
const feesOpen = reactive({ own: false, pair: false })
const asText = (minor: number) => (minor / 100).toFixed(2)
const feeAsText = (minor: number) => (minor ? asText(minor) : '')
const date = ref('')
/** Its time of day (HH:MM), if you know it: orders a day's transactions. */
const time = ref('')
const tags = ref<string[]>([])
const notes = ref('')
/** Its lines while it's split into categories, or null. */
const parts = ref<PartLine[] | null>(null)
const showBankData = ref(false)
const errors = ref<Record<string, string>>({})

const suggestion = ref<CategorySuggestion | null>(null)
const suggesting = ref(false)
const categoryTouched = ref(false)
const amountInput = ref<InstanceType<typeof Input> | null>(null)

function lastAccount(): number | null {
  try {
    const id = Number(localStorage.getItem(LAST_ACCOUNT))
    return accountsById.value.has(id) ? id : null
  } catch {
    return null
  }
}

function reset(keep = false) {
  const tx = editing.value
  if (tx) {
    // A transfer has another account: its other side's, the one it waits for, or one not in Chipmunk. Anything else is an expense or an income by its sign.
    const transfer = isTransfer(tx)
    // "Link to an account" in the overview opens a record that looks like a transfer on Transfer.
    kind.value = transfer || (props.defaults.transfer && tx.transferHint && !tx.split) ? 'transfer' : tx.amountMinor > 0 ? 'income' : 'expense'
    transferAccountId.value = tx.transferOutside ? OUTSIDE : tx.transferAccountId
    direction.value = tx.amountMinor > 0 ? 'in' : 'out'
    feeText.own = { fee: feeAsText(tx.transferFeeMinor), discount: feeAsText(tx.transferDiscountMinor) }
    feeText.pair = { fee: '', discount: '' }
    feesOpen.own = !!(tx.transferFeeMinor || tx.transferDiscountMinor)
    feesOpen.pair = false
    // A transfer you entered has its amount typed. A bank's or a file's record, and a side of a matched transfer, has its total (typesTotal).
    const total = Math.abs(tx.amountMinor)
    amountText.value = asText(transfer && handEntered(tx) && !tx.transferMatched ? transferAmount(total, tx.amountMinor > 0, tx.transferFeeMinor, tx.transferDiscountMinor) : total)
    if (tx.adjustment) amountText.value = asText(tx.amountMinor)
    payee.value = tx.payee
    name.value = tx.name ?? ''
    // A transfer's category is a transfer one, which an expense or income can't have: as one, it starts with none.
    categoryId.value = transfer ? null : tx.categoryId
    counting.value = tx.counting
    accountId.value = tx.accountId
    date.value = tx.date
    time.value = tx.datetime?.slice(11, 16) ?? ''
    tags.value = tx.tags.map((t) => t.name)
    notes.value = tx.notes ?? ''
    parts.value = tx.parts ? partLines(tx.parts) : null
    categoryTouched.value = !tx.needsReview && !transfer
    suggestion.value = tx.needsReview && tx.categoryId
      ? { categoryId: tx.categoryId, source: tx.categorySource === 'ai' ? 'ai' : 'history', confidence: tx.categoryConfidence ?? 0, reason: '' }
      : null
  } else {
    const d = props.defaults
    if (!keep) {
      kind.value = d.amountMinor && d.amountMinor > 0 ? 'income' : 'expense'
      accountId.value = d.accountId ?? lastAccount() ?? accounts.value[0]?.id ?? null
      date.value = d.date ?? today.value
      time.value = ''
      transferAccountId.value = null
      direction.value = 'out'
    }
    feeText.own = { fee: '', discount: '' }
    feeText.pair = { fee: '', discount: '' }
    feesOpen.own = feesOpen.pair = false
    amountText.value = d.amountMinor ? (Math.abs(d.amountMinor) / 100).toFixed(2) : ''
    payee.value = d.payee ?? ''
    name.value = ''
    categoryId.value = d.categoryId ?? null
    counting.value = 'category'
    tags.value = []
    notes.value = ''
    parts.value = null
    categoryTouched.value = d.categoryId !== undefined && d.categoryId !== null
    suggestion.value = null
  }
  errors.value = {}
  overwrite.value = false
  picked.value = null
  filled.value = null
  transferCategory.value = null
  initial.value = fields()
  initialMoney.value = moneyFields()
  fillPair()
  // An existing one already has its suggestion (from when it came in): it's shown, not asked again.
  askedFor = tx ? suggestionKey() : ''
}

/** The fields, to tell whether you changed anything since it opened. */
const fields = () =>
  JSON.stringify([kind.value, amountText.value, payee.value, name.value, categoryId.value, accountId.value, transferAccountId.value, transferCategory.value, date.value, time.value, tags.value, notes.value, parts.value, kind.value === 'transfer' && direction.value, feeText, chosen.value, counting.value])
const initial = ref('')
/** A transfer's amount, fees, discounts and direction, to tell whether you changed one: only then must its two sides balance to save. */
const moneyFields = () => JSON.stringify([amountText.value, feeText, direction.value])
const initialMoney = ref('')
const dirty = computed(() => !!initial.value && fields() !== initial.value)
watch(dirty, (d) => (ui.editorDirty = d), { immediate: true })
onBeforeUnmount(() => (ui.editorDirty = false))

onMounted(() => {
  reset()
  // On a phone a field with the focus brings the keyboard up over the sheet before you've seen it: you tap the field you want.
  if (isDesktop.value) nextTick(() => (amountInput.value?.$el as HTMLInputElement | undefined)?.focus())
})
// Another transaction (not a newer copy of this one, like after linking a refund), or new defaults.
watch([() => props.transaction?.id, () => props.defaults], () => reset())

// A shared account's transactions can move to another ledger that has it, and a payment onto it can
// be split between them.
const editedAccount = computed(() => (editing.value ? accountsById.value.get(editing.value.accountId) : undefined))
/** In an account that syncs with a bank (or from one, in a ledger the account is shared with): its amount is the bank's side of the balance. */
const inSynced = computed(() => !!editing.value && (!!editedAccount.value?.bank || editing.value.origin === 'sync'))
/** Its other side, entered here and so following it, is in an account that syncs with a bank: a new amount here is a new amount there. */
const pairInSynced = computed(() => {
  const p = keptPair.value
  // Entered here and not the bank's since: the server's rule for a side that follows, whatever this side is. Nothing follows into another ledger.
  return !!p && !editing.value?.transferLedger && handEntered(p) && !!accountsById.value.get(p.accountId)?.bank
})
/** You said to overwrite the amount. Until then it can't be typed over. */
const overwrite = ref(false)
const amountLocked = computed(() => (inSynced.value || pairInSynced.value) && !overwrite.value)
async function unlockAmount(id: string) {
  overwrite.value = true
  await nextTick()
  const el = document.getElementById(id) as HTMLInputElement | null
  el?.focus()
  el?.select()
}
/** Saving a new amount there asks first: what's asked and the answer, while it's asked. */
const overwriteAsked = ref<{ text: string; answer: (ok: boolean) => void } | null>(null)
const askOverwrite = (text: string) =>
  new Promise<boolean>((resolve) => {
    overwriteAsked.value = {
      text,
      answer: (ok) => {
        overwriteAsked.value = null
        resolve(ok)
      },
    }
  })
/**
 * What saving would overwrite in a synced account, in words: this transaction's amount, or its other side's. Null: nothing.
 * `replaced`: another record becomes its other side, and the one it had keeps its amount.
 */
function overwrites(replaced: boolean): string | null {
  const tx = editing.value
  if (!tx || amountMinor.value === null) return null
  const said = (what: string, from: number, to: number) =>
    `${what} in a synced account. Changing its amount from ${formatMoney(from, tx.currency)} to ${formatMoney(to, tx.currency)} may make the account’s balance differ from what the bank reports.`
  // However it changed (typed over, the other type, a fee, From and To swapped): what the bank says no longer adds up to it.
  if (inSynced.value && amountMinor.value !== tx.amountMinor) return said('This transaction is', tx.amountMinor, amountMinor.value)
  const [pair, t] = [replaced ? null : keptPair.value, transfer.value]
  const pairTotal = pair && t ? (ownIn.value ? -t.other : t.other) : null
  return pair && pairTotal !== null && pairInSynced.value && pairTotal !== pair.amountMinor ? said('The other side of this transfer is', pair.amountMinor, pairTotal) : null
}
const moveLedgers = computed(() => editedAccount.value?.sharing?.ledgers ?? [])
/** A split payment and the rows of its split stay until the split is undone. What's typed here and not saved wouldn't go along. */
const moveBlocked = computed(() => (split.value ? MOVE_SPLIT : dirty.value ? 'Save your changes first to move it.' : null))
/** A card payment: money onto the account that's a transfer, in a transfer category or looks like a transfer, linked to nothing. One that's split already stays one. */
const canSplit = computed(() => {
  const tx = editing.value
  if (!tx || !editedAccount.value?.sharing) return false
  if (tx.split) return tx.split.part === 'payment'
  return tx.amountMinor > 0 && !tx.links.length && (!!tx.transferPairId || tx.transferHint || categoriesById.value.get(tx.categoryId ?? -1)?.kind === 'transfer')
})

// The note for a shared account whose balances another ledger carries: for the account picked, the
// one it was on, and the other side of a transfer.
const pair = useTransaction(
  () => editing.value?.transferPairId ?? null,
  () => editing.value?.transferLedger?.slug,
)
/** The other side's fee and discount, once it's read: not a change of yours. */
function fillPair() {
  const p = pair.data.value
  if (!p || p.id !== editing.value?.transferPairId) return
  const clean = !dirty.value
  feeText.pair = { fee: feeAsText(p.transferFeeMinor), discount: feeAsText(p.transferDiscountMinor) }
  feesOpen.pair = !!(p.transferFeeMinor || p.transferDiscountMinor)
  if (clean) {
    initial.value = fields()
    initialMoney.value = moneyFields()
  }
}
watch(() => pair.data.value, fillPair)
const sharedAccountNote = computed(() =>
  sharedNote(
    [accountId.value, editing.value?.accountId, kind.value === 'transfer' ? transferAccountId.value : null, pair.data.value?.accountId].map((id) =>
      id ? accountsById.value.get(id) : undefined,
    ),
    here(),
  ),
)

const typedMinor = computed(() => {
  const v = parseMoney(amountText.value)
  return v === null ? null : Math.abs(v)
})

// A transfer: one amount, and two sides with a fee, a discount and a total each (lib/transfer.ts).
/**
 * Which way it went when that can't change here, as its amount says: a row of a split between ledgers,
 * one a bank or a file gave, and one that stays bonded to a side a bank or a file gave. Null: yours to swap.
 */
const fixedIn = computed(() => {
  const tx = editing.value
  if (!tx) return null
  const bankPair = !!tx.transferPairId && tx.transferMatched && transferAccountId.value === tx.transferAccountId
  return split.value || tx.origin !== 'manual' || tx.externalId || bankPair ? tx.amountMinor > 0 : null
})
/** This side receives: it's the To side. */
const ownIn = computed(() => fixedIn.value ?? direction.value === 'in')
// The other side may be a record another ledger holds: its accounts are offered after this ledger's, and only a record that's there can be chosen.
const others = useOtherAccounts()
const otherGroups = computed(() =>
  others.byLedger.value
    .filter((g) => !g.ledger.archived || g.ledger.slug === editing.value?.transferLedger?.slug)
    .map((g) => ({ ledger: g.ledger, accounts: g.accounts.filter((a) => !a.archived) }))
    .filter((g) => g.accounts.length),
)
const accountOf = (id: number | null) => accountsById.value.get(id ?? -1) ?? others.byId.value.get(id ?? -1)?.account
const otherAccount = computed(() => (kind.value === 'transfer' && transferAccountId.value ? accountOf(transferAccountId.value) : undefined))
/** A transfer with an account not in Chipmunk: no other side, so no list of records, fee or discount. */
const outside = computed(() => kind.value === 'transfer' && transferAccountId.value === OUTSIDE)
/** The ledger the other account is in, when this ledger doesn't have it. */
const otherLedger = computed(() => (otherAccount.value && !accountsById.value.has(otherAccount.value.id) ? others.byId.value.get(otherAccount.value.id)?.ledger : undefined))
const otherName = computed(() => acrossName(otherAccount.value?.name, otherLedger.value ?? null))
const ledgerOf = (slug: string) => ledgers.value.find((l) => l.slug === slug)
/** This record is a bank's or a file's: its total is what that says, and stays as it is inside a transfer. */
const ownFixed = computed(() => !!editing.value && !handEntered(editing.value))
/** It stays the transfer with the account it has now: its other side is still the other side. */
const keeps = computed(() => kind.value === 'transfer' && !!editing.value?.transferPairId && transferAccountId.value === editing.value.transferAccountId)
/** Two records and a link, not one thing you entered: each side shows its own total, and the two must balance. */
const matched = computed(() => keeps.value && !!editing.value?.transferMatched)
/** Its other side, while it stays the other side. */
const keptPair = computed(() => {
  const p = pair.data.value
  return keeps.value && p && p.id === editing.value?.transferPairId ? p : null
})
/** The other side is a bank's or a file's, or a record another ledger holds: its total never changes from here. */
const pairFixed = computed(() => !!keptPair.value && (!handEntered(keptPair.value) || !!editing.value?.transferLedger))
/** A matched transfer's hand-entered other side keeps its own total until you change an amount, a fee or a discount: only then does saving work it out again. */
const pairUntouched = computed(() => matched.value && !!keptPair.value && moneyFields() === initialMoney.value)
/** What the one number typed is: this side's total, or (a transfer you enter) the transfer's amount, which each side's total follows. */
const typesTotal = computed(() => kind.value !== 'transfer' || ownFixed.value || matched.value)
/** A fee or discount as typed, in minor units: 0 when empty or not allowed, null when it isn't a number of 0 or more. */
const n = (text: string, on = true) => {
  const v = on && text.trim() ? parseMoney(text) : 0
  return v === null || v < 0 ? null : v
}
// What hits the account stays as it is when the number changes its meaning (another type, another account, or one not in
// Chipmunk, which has no fee) with a fee or discount typed on this side. Right away, so that a form being filled again
// (reset) has the last word.
watch(
  () => typesTotal.value || outside.value,
  (total) => {
    const [typed, fee, discount] = [typedMinor.value, n(feeText.own.fee), n(feeText.own.discount)]
    if (typed === null || fee === null || discount === null || !(fee || discount)) return
    amountText.value = asText((total ? sideTotal : transferAmount)(typed, ownIn.value, fee, discount))
  },
  { flush: 'sync' },
)
/** The four fees and discounts in minor units: 0 when empty or not allowed, null when one isn't a number of 0 or more. */
const fees = computed(() => {
  const [fee, discount, pairFee, pairDiscount] = [
    n(feeText.own.fee, !outside.value),
    n(feeText.own.discount, !outside.value),
    n(feeText.pair.fee, !!otherAccount.value),
    n(feeText.pair.discount, !!otherAccount.value),
  ]
  return fee === null || discount === null || pairFee === null || pairDiscount === null ? null : { fee, discount, pairFee, pairDiscount }
})
/** The transfer's amount and each side's total, all above zero when it's right (lib/transfer.ts). Null until the numbers are there. */
const transfer = computed(() => {
  const f = fees.value
  if (!f || typedMinor.value === null) return null
  return transferTotals({ typedMinor: typedMinor.value, typesTotal: typesTotal.value, ownIn: ownIn.value, ...f, otherFixedMinor: pairFixed.value || pairUntouched.value ? Math.abs(keptPair.value!.amountMinor) : null })
})
/**
 * How far apart the two records are, 0 when they balance: a matched transfer's, or this one and the record chosen
 * in the list as its other side. Null when there's nothing to say: neither, or the last line of the list is on.
 */
const apart = computed(() => {
  const [t, f, c] = [transfer.value, fees.value, chosenRecord.value]
  if (!t || !f || !(c || (matched.value && keptPair.value && chosen.value === null))) return null
  return sidesApart(
    { totalMinor: t.own, isIn: ownIn.value, feeMinor: f.fee, discountMinor: f.discount },
    c ? { ...asOther(c), isIn: !ownIn.value } : { totalMinor: t.other, isIn: !ownIn.value, feeMinor: f.pairFee, discountMinor: f.pairDiscount },
  )
})
/**
 * Save waits while the sides are apart and you changed an amount, a fee or a discount. One a bank sync left apart
 * still saves a new name or date. A record chosen in the list always waits: the server links only what balances.
 */
const apartWaiting = computed(() => !!apart.value && (!!chosenRecord.value || moneyFields() !== initialMoney.value))
const FIXED = 'From a bank or a file, so its amount stays as it is. A fee or a discount can still be set.'
const FIXED_ACROSS = 'In another ledger, so its amount stays as it is. A fee or a discount can still be set.'
/** The two sides in the order they show: From, then To. */
const sides = computed(() => {
  const [c, t, f] = [chosenRecord.value, transfer.value, fees.value]
  const across = c ? !!chosenOffer.value?.ledger : !!keptPair.value && !!editing.value?.transferLedger
  // The last line on, where saving puts a new record in place of the other side it has (transferChoiceFields): that one's total follows this side's.
  const fresh = !c && keeps.value && choice.value === 'new' && !editing.value?.transferPairAdded && offered.value.some((o) => o.exact)
  const otherTotal = c ? Math.abs(c.amountMinor) : fresh && t && f ? sideTotal(t.amount, !ownIn.value, f.pairFee, f.pairDiscount) : (t?.other ?? null)
  const own = { key: 'own' as const, label: ownIn.value ? 'To' : 'From', fees: !outside.value, total: t?.own ?? null, fixed: ownFixed.value, tip: FIXED }
  const other = { key: 'pair' as const, label: ownIn.value ? 'From' : 'To', fees: !!otherAccount.value, total: otherTotal, fixed: c ? across || !handEntered(c) : !fresh && pairFixed.value, tip: across ? FIXED_ACROSS : FIXED }
  return ownIn.value ? [other, own] : [own, other]
})
/** The other side's fee and discount as saving sends them, or neither. */
const pairFees = () => {
  const f = feeFields()
  return { feeMinor: f.pairFeeMinor, discountMinor: f.pairDiscountMinor }
}
// The records in the other account that could be its other side, for the transfer as it's typed.
// A row of a split between ledgers keeps the side it has.
const candidateQuery = computed(() => {
  const [other, t] = [otherAccount.value, transfer.value]
  if (!other || split.value || !accountId.value || !t || t.amount <= 0 || !date.value) return null
  return { accountId: other.id, ownAccountId: accountId.value, amountMinor: t.amount, side: ownIn.value ? ('out' as const) : ('in' as const), date: date.value, ...pairFees(), exceptId: editing.value?.id, near: true }
})
const candidates = useTransferCandidates(candidateQuery)
const offered = computed(() => (candidateQuery.value ? listed(candidates.data.value ?? [], keeps.value) : []))
const choice = computed(() => transferChoice(offered.value, picked.value))
/** The record that's on in the list, when it isn't the other side it has already: it keeps the total it has, and the two must balance. */
const chosenOffer = computed(() => offered.value.find((c) => c.transaction.id === choice.value && !c.current))
const chosenRecord = computed(() => chosenOffer.value?.transaction ?? null)
/** A record of the list as the other side: its total, with the fee and discount saving sends, else its own, as the server counts them. */
// shortcut: a free record with a fee of its own that should get none stays apart, send zeros for it if records ever keep a fee when unlinked
const asOther = (c: NonNullable<typeof chosenRecord.value>) => {
  const sent = pairFees()
  return { totalMinor: Math.abs(c.amountMinor), feeMinor: sent.feeMinor ?? c.transferFeeMinor, discountMinor: sent.discountMinor ?? c.transferDiscountMinor }
}
// The list as it was when a record with another amount was chosen: the fee it filled in makes that
// record the one that fits, and the lines would change places under the pointer.
const frozen = shallowRef<typeof offered.value | null>(null)
watch(filled, (f) => !f && (frozen.value = null))
const shown = computed(() => frozen.value ?? offered.value)
/** The line that's on, when it isn't the one the list starts on: a change of yours. */
const chosen = computed(() => (choice.value === transferChoice(offered.value, null) ? null : choice.value))
/**
 * Chooses a line of the list. A record with another amount gets the difference as a fee or a discount
 * on the side that pays (lib/transfer.ts nearFill), and both records keep their totals. Any other line
 * takes that back, unless you typed over it since.
 */
function pick(line: TransferChoice) {
  const list = shown.value
  picked.value = line
  const [t, f] = [transfer.value, fees.value]
  if (!t || !f) return
  const side = ownIn.value ? 'pair' : 'own'
  const form = side === 'own' ? { feeMinor: f.fee, discountMinor: f.discount } : { feeMinor: f.pairFee, discountMinor: f.pairDiscount }
  const before = fillBefore(filled.value, side, form)
  const o = offered.value.find((c) => c.transaction.id === line)
  let to = before
  // The other side it has already is never filled in: a pair a bank sync left apart stays as it is.
  if (o && !o.current) {
    const theirs = asOther(o.transaction)
    to = ownIn.value ? nearFill(theirs.totalMinor, { totalMinor: t.own, feeMinor: f.fee, discountMinor: f.discount }, theirs, before) : nearFill(t.own, theirs, form, before)
  }
  if (!to) return
  setFees(side, to)
  filled.value = to === before ? null : { side, before: before ?? form, after: to }
  frozen.value = filled.value && list
}
/** Writes a side's fee and discount for a choice, or back to what they were. */
function setFees(side: Filled['side'], to: Filled['after']) {
  // A transfer you enter has its amount typed: what leaves stays, and the amount follows the fee.
  const total = side === 'own' && !typesTotal.value ? (transfer.value?.own ?? null) : null
  feeText[side] = { fee: feeAsText(to.feeMinor), discount: feeAsText(to.discountMinor) }
  if (to.feeMinor || to.discountMinor) feesOpen[side] = true
  if (total !== null) amountText.value = asText(transferAmount(total, false, to.feeMinor, to.discountMinor))
}
/** The choice is dropped without a click (another account, From and To swapped): what it filled in is taken back, unless you typed over it since. */
function takeBack() {
  const was = filled.value
  filled.value = null
  if (!was) return
  // As typed, whether or not the accounts now allow a fee.
  const n = (text: string) => (text.trim() ? parseMoney(text) : 0)
  const [feeMinor, discountMinor] = [n(feeText[was.side].fee), n(feeText[was.side].discount)]
  const before = feeMinor === null || discountMinor === null ? null : fillBefore(was, was.side, { feeMinor, discountMinor })
  if (before) setFees(was.side, before)
}
function swap() {
  takeBack()
  direction.value = ownIn.value ? 'out' : 'in'
}
/** What saving does to its other side when the two stop being one transfer (lib/transfer.ts). Null while they stay one. */
const endNote = computed(() => {
  const tx = editing.value
  if (!tx?.transferPairId) return null
  const p = keptPair.value
  // Still that account: the other side stays unless another line of the list is on. Unread yet, nothing is said.
  if (keeps.value && (!p || !offered.value.length || choice.value === p.id || (choice.value === 'new' && tx.transferPairAdded))) return null
  const otherItem = pair.data.value?.id === tx.transferPairId && !!pair.data.value.recurringItemId
  return endingNote(tx, kind.value === 'transfer', acrossName(accountOf(tx.transferAccountId)?.name, tx.transferLedger) ?? 'the other account', otherItem)
})
/** A transfer's category: the one you picked, else the one it or its other side has, else the one the server gives it. */
const transferCategoryId = computed(() => {
  if (transferCategory.value !== null) return transferCategory.value
  // What linking keeps: a legacy record's own, or the chosen record's. A record another ledger holds keeps its own ledger's.
  const on = offered.value.find((c) => c.transaction.id === choice.value)
  const other = on && !on.ledger ? on.transaction.categoryId : null
  const kept = bondedCategory((id) => categoriesById.value.get(id ?? -1)?.kind, editing.value?.categoryId ?? null, other)
  return kept ?? defaultTransferCategory(categories.value, accountOf(ownIn.value ? accountId.value : transferAccountId.value)?.type)
})
// Exclude from totals: one switch that shows whether it's left out, and stores whether that's its category's say or yours.
/** A transfer with a record in another ledger: its side can count in this ledger. */
const acrossLedgers = computed(() => kind.value === 'transfer' && (!!otherLedger.value || (keeps.value && !!editing.value?.transferLedger)))
/** It has the switch: an expense, an income, or a transfer across ledgers. Never a share of a split payment, which never counts. */
const hasSwitch = computed(() => !adjustment.value && !splitRow.value && (kind.value !== 'transfer' || acrossLedgers.value || outside.value))
const categoryOf = (id: number | null) => (id === null ? undefined : categoriesById.value.get(id))
/** A transfer's category as saving leaves it: a kept side with none picked keeps its own, which may not be a transfer one. */
const sideCategory = computed(() => {
  const c = categoryOf(keeps.value && transferCategory.value === null ? (editing.value?.categoryId ?? null) : transferCategoryId.value)
  return c?.kind === 'transfer' ? c : undefined
})
/** What its category says: its switch, every part's for one split into categories. A transfer in no transfer category takes the transfer default, left out. */
const categoryExcludes = computed(() => {
  if (kind.value === 'transfer') return sideCategory.value?.excludeFromTotals ?? true
  if (parts.value) return parts.value.every((p) => !!categoryOf(p.categoryId)?.excludeFromTotals)
  return !!categoryOf(categoryId.value)?.excludeFromTotals
})
const excluded = computed(() => counting.value === 'exclude' || (counting.value === 'category' && categoryExcludes.value))
/** Turned to differ from its category, it's set by hand. Turned back to match, it follows the category again. */
const setExcluded = (on: boolean) => (counting.value = on === categoryExcludes.value ? 'category' : on ? 'exclude' : 'include')
const countingNote = computed(() => {
  if (counting.value !== 'category') return 'Set by hand'
  if (kind.value !== 'transfer' && parts.value) return 'Each part follows its category'
  if (kind.value === 'transfer' && !sideCategory.value) return 'Follows the transfer default, which is excluded'
  const c = kind.value === 'transfer' ? sideCategory.value : categoryOf(categoryId.value)
  return c ? `Follows its category, ${c.name}${categoryExcludes.value ? ', which is excluded' : ''}` : 'Follows its category'
})
const countsAs = computed(() => ((acrossLedgers.value || outside.value) && !excluded.value ? `Counts as ${ownIn.value ? 'income' : 'spending'} in this ledger` : null))

/** What hits the account, signed: a transfer's is its own side's total. */
const amountMinor = computed(() => {
  if (adjustment.value) return parseMoney(amountText.value)
  if (kind.value === 'transfer') return transfer.value ? (ownIn.value ? transfer.value.own : -transfer.value.own) : null
  if (typedMinor.value === null) return null
  return kind.value === 'income' ? typedMinor.value : -typedMinor.value
})

function setKind(k: Kind) {
  if (k === kind.value) return
  // A bank's or a file's record goes into a transfer with the amount it has, whatever was typed over it.
  if (k === 'transfer' && ownFixed.value) {
    amountText.value = asText(Math.abs(editing.value!.amountMinor))
    overwrite.value = false
  }
  // A hand choice on a transfer side means something else on an expense or income: it follows its category again, as the server does (R18).
  if ((k === 'transfer') !== (kind.value === 'transfer')) counting.value = 'category'
  kind.value = k
}

const payeeOptions = usePayeeOptions()

/** What a suggestion depends on. It's asked for again only when one of these changes, or with Ask again. */
const suggestionKey = () => JSON.stringify([payee.value.trim(), kind.value, amountMinor.value, accountId.value])
let askedFor = ''
const canSuggest = computed(() => !adjustment.value && !isRefund.value && kind.value !== 'transfer' && !parts.value && payee.value.trim().length >= 2)

/** History first, then AI when history has nothing. `again`: you asked, so even with a category you picked. */
async function runSuggestion(again = false) {
  if (!canSuggest.value) return
  if (!again && (categoryTouched.value || suggestionKey() === askedFor)) return
  askedFor = suggestionKey()
  const query = { payee: payee.value, amountMinor: amountMinor.value ?? undefined, accountId: accountId.value ?? undefined }
  suggesting.value = true
  try {
    let s = await suggestCategory({ ...query, useAi: false }, lapi)
    if (!s.categoryId && settings.data.value?.ai.enabled) s = await suggestCategory({ ...query, useAi: true }, lapi)
    // You picked one while it was asking.
    if (!again && categoryTouched.value) return
    suggestion.value = s.categoryId ? s : null
    if (s.categoryId) {
      categoryId.value = s.categoryId
      categoryTouched.value = false
    } else if (again) {
      toast.info('No suggestion for this payee yet.')
    }
  } catch (err) {
    // Suggestions are best-effort, unless you asked.
    if (again) toast.error(errorMessage(err))
  } finally {
    suggesting.value = false
  }
}
watchDebounced([payee, kind, amountMinor, accountId], () => runSuggestion(), { debounce: 400 })

function pickCategory(id: number | null) {
  categoryId.value = id
  categoryTouched.value = true
}

// Split into categories: not a transfer, a refund or payback with the category of what it pays back,
// or part of a payment split between ledgers. A card payment is refused by the server, in its words.
// One that's still a transfer until it's saved as an expense or income can't be split by the same save: the server refuses it.
const canSplitByCategory = computed(() => kind.value !== 'transfer' && !isRefund.value && !split.value && !(editing.value && isTransfer(editing.value)))
const partsCheck = computed(() => (parts.value ? checkLines(parts.value, amountMinor.value === null ? null : Math.abs(amountMinor.value)) : null))
/** It starts with its category on the first line and the whole amount on the last. */
function splitByCategory() {
  parts.value = [
    { categoryId: categoryId.value, amountText: '', note: '' },
    { categoryId: null, amountText: '', note: '' },
  ]
}
/** Back to one category: its largest part's, as the server keeps. */
function undoSplit() {
  const amounts = partsCheck.value?.amounts ?? []
  const largest = amounts.indexOf(Math.max(...amounts))
  if (parts.value && largest >= 0) pickCategory(parts.value[largest]!.categoryId)
  parts.value = null
}
/** The parts as the server takes them, of the transaction's sign. */
function partsInput() {
  const sign = (amountMinor.value ?? 0) < 0 ? -1 : 1
  return (parts.value ?? []).map((l, i) => ({ categoryId: l.categoryId, amountMinor: sign * partsCheck.value!.amounts[i]!, note: l.note.trim() || null }))
}
/** The parts changed from what it has: only then are they sent, as sending one category would undo them. */
const partsChanged = (tx: Transaction) =>
  JSON.stringify(partsInput()) !== JSON.stringify((tx.parts ?? []).map((p) => ({ categoryId: p.categoryId, amountMinor: p.amountMinor, note: p.note })))

const suggestionText = computed(() => {
  const s = suggestion.value
  if (isRefund.value || parts.value || !s?.categoryId || categoryId.value !== s.categoryId) return null
  const name = categoriesById.value.get(s.categoryId)?.name
  const who = s.source === 'ai' ? 'AI suggestion' : s.source === 'fuzzy' ? 'Similar to a past payee' : 'From your history'
  return `${who}${name ? `: ${name}` : ''}${s.confidence ? ` · ${Math.round(s.confidence * 100)}% sure` : ''}`
})

function validate() {
  const e: Record<string, string> = {}
  const t = transfer.value
  if (kind.value === 'transfer' && !fees.value) e.amount = 'A fee or a discount is a number, 0 or more'
  else if (amountMinor.value === null || amountMinor.value === 0) e.amount = 'Enter an amount'
  else if (kind.value === 'transfer' && t && (t.amount <= 0 || t.own <= 0 || (otherAccount.value && t.other <= 0))) e.amount = 'The fee and discount leave nothing to transfer'
  // A transfer has no payee to ask for: a new one gets TRANSFER_PAYEE, which lists show as "Transfer to Savings", and one that exists keeps its own.
  if (kind.value !== 'transfer' && !payeeFixed.value && !payee.value.trim()) e.payee = 'Enter who you paid'
  if (!accountId.value) e.account = 'Pick an account'
  if (kind.value === 'transfer' && !transferAccountId.value) e.transfer = 'Pick the account on the other side'
  if (!date.value) e.date = 'Pick a date'
  // Said in the editor.
  if (kind.value !== 'transfer' && partsCheck.value?.problem) e.parts = partsCheck.value.problem
  errors.value = e
  return Object.keys(e).length === 0
}

const saving = computed(() => m.create.isPending.value || m.update.isPending.value)
/** Save waits until the parts add up, and a matched transfer's sides balance. */
const partsWaiting = computed(() => (kind.value !== 'transfer' && !!partsCheck.value?.problem) || apartWaiting.value)
/** Its date and time, keeping the seconds a bank gave when the time isn't changed. */
const datetime = () => {
  if (!time.value) return null
  const was = editing.value?.datetime
  return was?.slice(11, 16) === time.value ? `${date.value}${was.slice(10)}` : `${date.value}T${time.value}`
}
const nameChanged = computed(() => (name.value.trim() || null) !== (editing.value?.name ?? null))

/**
 * A transfer's fees and discounts as the server takes them. The other side's only when you gave it
 * some or it's there already: left out, a record found in that account keeps its own.
 */
function feeFields(): { transferFeeMinor?: number; transferDiscountMinor?: number; pairFeeMinor?: number; pairDiscountMinor?: number } {
  const f = fees.value
  if (!f) return {}
  return {
    transferFeeMinor: f.fee,
    transferDiscountMinor: f.discount,
    ...(otherAccount.value && (keptPair.value || f.pairFee || f.pairDiscount) ? { pairFeeMinor: f.pairFee, pairDiscountMinor: f.pairDiscount } : {}),
  }
}

/** Saves it: true when it did (and the form is done, unless adding another). */
async function save(addAnother = false): Promise<boolean> {
  if (!validate() || apartWaiting.value) return false
  // Its other side says whether it's in a synced account: read first, when it hasn't been yet.
  if (editing.value?.transferPairId && !pair.data.value) await pair.refetch()
  try {
    if (editing.value && adjustment.value) {
      const before = editing.value
      await m.update.mutateAsync({
        id: before.id,
        date: date.value,
        datetime: datetime(),
        ...moneyChanged({ amountMinor: amountMinor.value! }, before, null),
        ...(nameChanged.value ? { name: name.value.trim() || null } : {}),
        notes: notes.value.trim() || null,
        tags: tags.value,
      })
      toast.success('Balance adjustment saved')
      emit('done')
      return true
    }
    // The list as it is for what's typed now, not the one shown while that was read. Unread, it isn't saved: the app would pick with no list shown.
    const unread = !!candidateQuery.value && (candidates.isPlaceholderData.value || !candidates.data.value)
    const list = unread ? listed((await candidates.refetch({ throwOnError: true })).data ?? [], keeps.value) : offered.value
    const on = transferChoice(list, picked.value)
    // Typed over since it was chosen: the server would refuse it.
    if (kind.value === 'transfer' && list.some((c) => c.transaction.id === on && !c.exact)) {
      errors.value = { transfer: 'The record chosen has another amount now. Set a fee or a discount for the difference, or choose another line.' }
      return false
    }
    // The app links two records that are there, and never adds one to another ledger.
    if (kind.value === 'transfer' && otherLedger.value && !keeps.value && on === 'new') {
      errors.value = { transfer: `Choose the record in ${otherName.value} that is its other side. The app doesn’t add a record to another ledger.` }
      return false
    }
    const side = kind.value === 'transfer' ? transferChoiceFields(list, on, keeps.value && !!editing.value?.transferPairAdded) : {}
    const overwritten = overwrites(!!(side.transferPairId || side.transferNew))
    if (overwritten && !(await askOverwrite(overwritten))) return false
    try {
      localStorage.setItem(LAST_ACCOUNT, String(accountId.value))
    } catch {
      // ignore
    }
    // The type, the category, the other account and Exclude from totals, as the server takes them (lib/transfer.ts).
    const sent = (before: Transaction | null) =>
      saveFields({
        kind: kind.value,
        before,
        // Split into categories, its parts say it. A refund's is its purchase's (sent as it is, saving accepts it when it's waiting for review).
        categoryId: before && parts.value ? undefined : before && isRefund.value ? before.categoryId : categoryId.value,
        transferCategoryId: transferCategory.value,
        transferAccountId: transferAccountId.value,
        counting: hasSwitch.value ? counting.value : undefined,
        // An update sends only the fees and discounts that changed (lib/transfer.ts).
        // Another record chosen takes the other side's as typed, not only what differs from the one it had.
        fees: before ? moneyChanged(feeFields(), before, side.transferPairId ? null : keptPair.value) : feeFields(),
        side,
      })
    if (editing.value) {
      const before = editing.value
      const fields = sent(before)
      const saved = await m.update.mutateAsync({
        id: editing.value.id,
        accountId: accountId.value!,
        date: date.value,
        datetime: datetime(),
        ...moneyChanged({ amountMinor: amountMinor.value! }, before, null),
        ...(payeeFixed.value || kind.value === 'transfer' ? {} : { payee: payee.value.trim() }),
        ...(nameChanged.value ? { name: name.value.trim() || null } : {}),
        notes: notes.value.trim() || null,
        tags: tags.value,
        ...fields,
        ...(kind.value !== 'transfer' && parts.value && partsChanged(before) ? { parts: partsInput() } : {}),
      })
      const said = [
        saved.transferWaiting && !before.transferWaiting && `It waits for its other side from ${accountsById.value.get(saved.transferAccountId ?? -1)?.name ?? 'the bank'}.`,
        saved.correctedAt && !before.correctedAt && 'You corrected the bank’s data, so bank syncs leave its amount and date alone.',
        // A recurring item's payments share one category, except its transfers, which keep their own. One that took the item's sent none.
        saved.recurringItemId && !saved.parts && !namesAccount(saved) && fields.categoryId !== undefined && saved.categoryId !== before.categoryId && 'Its recurring item’s other payments have the new category too.',
        // And one name.
        saved.recurringItemId && saved.name !== before.name && 'Its recurring item and its other payments have the new name too.',
      ].filter(Boolean)
      if (before.transferLedger || saved.transferLedger) void invalidateAll()
      toast.success('Transaction saved', { description: said.length ? said.join(' ') : undefined })
      // Nothing is learned from a split into categories.
      if (kind.value !== 'transfer' && saved.categorySource !== 'linked' && !saved.parts && (saved.categoryId !== before.categoryId || before.needsReview)) ui.askAboutPayee(saved, undefined, false, here() === currentLedger.value ? null : here())
      emit('done')
      return true
    }
    const created = await m.create.mutateAsync({
      accountId: accountId.value!,
      date: date.value,
      datetime: datetime(),
      amountMinor: amountMinor.value!,
      payee: kind.value === 'transfer' ? TRANSFER_PAYEE : payee.value.trim(),
      name: name.value.trim() || null,
      notes: notes.value.trim() || null,
      tags: tags.value,
      ...sent(null),
      ...(kind.value !== 'transfer' && parts.value ? { parts: partsInput() } : {}),
    })
    if (created.transferLedger) void invalidateAll()
    toast.success(`Added ${formatMoney(created.amountMinor)} · ${titleOf(created)}`, {
      action: { label: 'Undo', onClick: () => m.remove.mutate(created.id) },
    })
    if (addAnother) {
      reset(true)
      nextTick(() => (amountInput.value?.$el as HTMLInputElement | undefined)?.focus())
    } else {
      emit('done')
    }
    return true
  } catch (err) {
    toast.error(errorMessage(err))
    return false
  }
}
defineExpose({ save })

async function remove() {
  const tx = editing.value
  if (!tx) return
  try {
    await m.remove.mutateAsync(tx.id)
    if (tx.transferLedger || linkedAcross(tx)) void invalidateAll()
    toast(deleteWords(tx).done, { action: { label: 'Undo', onClick: () => m.restore.mutate(tx.id) } })
    emit('done')
  } catch (err) {
    toast.error(errorMessage(err))
  }
}

const { check, checking } = useCheckPending()
async function checkPending() {
  const tx = editing.value
  if (!tx) return
  const found = await check(tx.id)
  // Posted, removed, or still pending with the bank's new amount or date, it isn't what the fields here say any more. What you've typed meanwhile, or another one opened, stays.
  if (found && found.outcome !== 'unknown' && editing.value?.id === tx.id && !dirty.value) emit('done')
}

/** "It's not a transfer", for a record the app marked as looking like one: said right away, apart from saving. What's typed stays. */
async function notATransfer() {
  const tx = editing.value
  if (!tx) return
  try {
    const saved = await m.update.mutateAsync({ id: tx.id, transferHint: false })
    toast.success('Not a transfer', { description: saved.categoryId ? 'It counts again, with a category from your history.' : 'It counts again. Pick a category for it.' })
    ui.editing = saved
    // What your history says of its payee, unless you picked one: saved already, so not a change of yours.
    if (!categoryTouched.value && !parts.value) {
      const clean = !dirty.value
      categoryId.value = saved.categoryId
      suggestion.value = saved.needsReview && saved.categoryId ? { categoryId: saved.categoryId, source: 'history', confidence: saved.categoryConfidence ?? 0, reason: '' } : null
      if (clean) initial.value = fields()
    }
  } catch (err) {
    toast.error(errorMessage(err))
  }
}

const kinds: Array<{ value: Kind; label: string }> = [
  { value: 'expense', label: 'Expense' },
  { value: 'income', label: 'Income' },
  { value: 'transfer', label: 'Transfer' },
]
</script>

<template>
  <form class="flex flex-col gap-4" novalidate @submit.prevent="save()">
    <TransactionLinks v-if="editing" :tx="editing" @unlinked="emit('done')" />
    <!-- Part of a split payment: what it is, and why some of it can't be changed here. -->
    <div v-if="split" class="grid gap-1 rounded-md border bg-muted/30 px-3 py-2 text-sm">
      <p class="font-medium">{{ splitHeading }}</p>
      <p v-if="split.part === 'payment' && split.keptMinor < 0" class="text-amber-700 dark:text-amber-400">{{ SHARES_OVER }}.</p>
      <p class="text-xs text-muted-foreground">
        {{ splitLocked }}
        <template v-if="splitRow">Its name, notes and tags are yours to change, and its category to another transfer category.</template>
      </p>
    </div>
    <!-- The app marked it as half of a transfer: no category and left out of totals until it's decided, here or by a category. -->
    <div v-if="editing?.transferHint && kind !== 'transfer'" class="grid gap-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
      <p class="font-medium">Looks like a transfer</p>
      <p class="text-xs text-muted-foreground">It isn’t counted until you decide. Link it to the account on its other side, pick a category, or say it’s not a transfer.</p>
      <div class="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" :disabled="!!split" @click="setKind('transfer')">Link to an account</Button>
        <Button type="button" variant="ghost" size="sm" :disabled="saving" @click="notATransfer">It’s not a transfer</Button>
      </div>
    </div>
    <div v-if="!adjustment" class="grid grid-cols-3 rounded-lg bg-muted p-1" role="radiogroup" aria-label="Type">
      <button
        v-for="k in kinds"
        :key="k.value"
        type="button"
        role="radio"
        :aria-checked="kind === k.value"
        :disabled="splitRow || (!!split && (k.value === 'transfer') !== (kind === 'transfer'))"
        :class="
          cn(
            'rounded-md py-1.5 text-sm font-medium transition-colors disabled:opacity-40',
            kind === k.value ? 'bg-background shadow-sm' : 'text-muted-foreground hover:text-foreground',
          )
        "
        @click="setKind(k.value)"
      >
        {{ k.label }}
      </button>
    </div>

    <!-- One number: an expense's or income's total, or the amount of a transfer you enter. A bank's or a file's record in a transfer, and a matched transfer, show each side's total below instead. -->
    <div v-if="kind !== 'transfer' || !typesTotal" class="grid gap-1.5">
      <Label for="tx-amount">Amount</Label>
      <div class="flex items-center gap-2">
        <div class="relative min-w-0 flex-1">
          <span
            class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-lg font-medium"
            :class="kind === 'income' && !adjustment ? 'text-positive' : 'text-muted-foreground'"
            >{{ adjustment ? '$' : kind === 'income' ? '+$' : kind === 'expense' ? '−$' : '$' }}</span
          >
          <Input
            id="tx-amount"
            ref="amountInput"
            v-model="amountText"
            :inputmode="adjustment ? 'text' : 'decimal'"
            autocomplete="off"
            placeholder="0.00"
            :readonly="splitRow || amountLocked"
            :class="cn('h-12 pl-9 text-xl font-semibold tabular', (splitRow || amountLocked) && 'bg-muted/40 text-muted-foreground')"
            :aria-invalid="!!errors.amount"
          />
        </div>
        <!-- In a synced account the amount is the bank's: typing over it is asked for. -->
        <Button v-if="amountLocked && !splitRow" type="button" variant="outline" class="h-12 shrink-0" @click="unlockAmount('tx-amount')">Overwrite</Button>
      </div>
      <p v-if="errors.amount" class="text-xs text-destructive">{{ errors.amount }}</p>
      <p v-else-if="adjustment" class="text-xs text-muted-foreground">What it adds to the balance. A negative amount lowers it.</p>
    </div>

    <datalist id="tx-payee-options">
      <option v-for="p in payeeOptions" :key="p" :value="p" />
    </datalist>
    <div v-if="kind !== 'transfer' && !adjustment" class="grid gap-1.5">
      <FieldLabel html-for="tx-payee" :hint="payeeHint">Payee</FieldLabel>
      <div class="flex items-center gap-2">
        <Input v-if="payeeFixed" id="tx-payee" :model-value="editing!.payee" readonly class="bg-muted/40 text-muted-foreground" />
        <Input
          v-else
          id="tx-payee"
          v-model="payee"
          list="tx-payee-options"
          autocomplete="off"
          placeholder="Where did the money go?"
          :aria-invalid="!!errors.payee"
        />
        <Button v-if="editing && !renaming && !splitRow" type="button" variant="outline" size="sm" class="h-9 shrink-0" @click="startRename">
          Rename
        </Button>
      </div>
      <p v-if="errors.payee" class="text-xs text-destructive">{{ errors.payee }}</p>
      <p v-if="editing && editing.payeeName !== editing.payee && !renaming" class="text-xs text-muted-foreground">
        Called <span class="font-medium text-foreground">{{ editing.payeeName }}</span>
        {{ editing.payeeNameRule !== null ? 'by a custom rule' : 'by AI tidying' }}, on all its transactions.
      </p>
      <!-- Renaming the payee: all its transactions, apart from this one's Save. -->
      <div v-if="renaming" class="grid gap-1.5 rounded-md border bg-muted/30 p-3">
        <FieldLabel
          html-for="tx-payee-rename"
          hint="All its transactions are called this, and new ones too. A name another payee has makes them one payee. Empty: what AI tidying calls it, or as the bank sent it."
        >
          Call this payee
        </FieldLabel>
        <div class="flex items-center gap-2">
          <Input id="tx-payee-rename" ref="renameInput" v-model="renameText" autocomplete="off" @keydown.enter.prevent="saveRename" />
          <Button type="button" size="sm" class="h-9 shrink-0" :disabled="names.rename.isPending.value" @click="saveRename">Save</Button>
          <Button type="button" size="sm" variant="ghost" class="h-9 shrink-0" @click="renaming = false">Cancel</Button>
        </div>
      </div>
    </div>

    <div class="grid gap-1.5">
      <FieldLabel
        html-for="tx-name"
        optional
        :hint="
          nameLocked
            ? 'The name of the purchase it refunds. Renaming that one renames this too.'
            : editing?.recurringItemId
              ? 'What it is. It’s shared with its recurring item: renaming it renames the item and all its payments.'
              : kind === 'transfer' && pair.data.value?.recurringItemId
                ? 'What this transfer is, like “Rent share”. It shows in lists and search finds it. Its other side has its recurring item’s name.'
                : kind === 'transfer'
                ? 'What this transfer is, like “Rent share”. It shows in lists, on both sides when the other one was entered here, and search finds it.'
                : 'What this one is, like “Suitcase”, when the payee doesn’t say. It shows in place of the payee, and search finds it.'
        "
        >Name</FieldLabel
      >
      <Input id="tx-name" v-model="name" autocomplete="off" :disabled="nameLocked" :placeholder="nameLocked ? 'None, like its purchase' : kind === 'transfer' ? 'e.g. Rent share' : 'e.g. Suitcase'" />
    </div>

    <div v-if="kind === 'transfer'" class="grid gap-1.5">
      <Label for="tx-category">Category</Label>
      <CategoryPicker id="tx-category" :model-value="transferCategoryId" :kinds="TRANSFER_ONLY" :allow-none="false" @update:model-value="(v) => (transferCategory = v)" />
    </div>
    <div v-else-if="!adjustment" class="grid gap-1.5">
      <Label for="tx-category">{{ parts ? 'Split into categories' : 'Category' }}</Label>
      <CategoryPartsEditor v-if="parts" v-model="parts" :total-minor="amountMinor === null ? null : Math.abs(amountMinor)" @undo="undoSplit" />
      <CategoryPicker
        v-else
        id="tx-category"
        :model-value="categoryId"
        :kinds="splitRow ? TRANSFER_ONLY : NOT_TRANSFER"
        :suggested-id="isRefund ? null : (suggestion?.categoryId ?? null)"
        :disabled="isRefund"
        :class="suggestionText ? 'border-ai' : ''"
        @update:model-value="pickCategory"
      />
      <p v-if="suggesting && !parts" class="flex items-center gap-1 text-xs text-muted-foreground">
        <Loader2 class="size-3 animate-spin" />Finding a category…
      </p>
      <p v-else-if="suggestionText" class="flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
        <Sparkles class="size-3 text-ai" />{{ suggestionText }}
        <button type="button" class="ml-1 text-primary underline-offset-4 hover:underline" @click="runSuggestion(true)">Ask again</button>
      </p>
      <!-- A transaction without a suggestion: one on request. -->
      <p v-else-if="editing && canSuggest && !categoryId" class="text-xs">
        <button type="button" class="text-primary underline-offset-4 hover:underline" @click="runSuggestion(true)">Suggest a category</button>
      </p>
      <p v-if="!parts && canSplitByCategory" class="text-xs">
        <button type="button" class="text-primary underline-offset-4 hover:underline" @click="splitByCategory">Split into categories…</button>
      </p>
      <p v-if="isRefund && editing?.links.length === 1" class="text-xs text-muted-foreground">
        Always the category of what it pays back: it changes when that one’s does.
      </p>
      <p v-else-if="isRefund" class="text-xs text-muted-foreground">It counts in the categories of the bills it pays back.</p>
      <p v-if="editing?.bankCategory" class="text-xs text-muted-foreground">Your bank’s category: {{ editing.bankCategory }}</p>
    </div>
    <div v-if="hasSwitch" class="grid gap-1">
      <div class="flex items-center gap-2">
        <Switch id="tx-exclude" :model-value="excluded" @update:model-value="setExcluded" />
        <Label for="tx-exclude">Exclude from totals</Label>
      </div>
      <p class="text-xs text-muted-foreground">
        {{ countingNote }}
        <button v-if="counting !== 'category'" type="button" class="ml-1 text-primary underline-offset-4 hover:underline" @click="counting = 'category'">Follow category</button>
      </p>
      <p v-if="countsAs" class="text-xs text-muted-foreground">{{ countsAs }}</p>
    </div>
    <p v-else-if="kind === 'transfer' && otherAccount && !splitRow" class="text-xs text-muted-foreground">A transfer inside one ledger never counts, as its two sides cancel.</p>

    <div v-if="kind !== 'transfer' && !adjustment" class="grid min-w-0 gap-1.5">
      <Label for="tx-account">Account</Label>
      <AccountSelect id="tx-account" v-model="accountId" :disabled="!!split" />
      <p v-if="errors.account" class="text-xs text-destructive">{{ errors.account }}</p>
    </div>
    <!-- A transfer: From, then To, and a button between them that swaps the two. One is this transaction's account, the other another account of the ledger, or one of another ledger for a record that's there. -->
    <div v-else-if="kind === 'transfer'" class="flex min-w-0 flex-col gap-1">
      <!-- Keyed by place, so the button stays where it is (and keeps the focus) when the two swap. -->
      <template v-for="(s, i) in sides" :key="i">
        <div v-if="i" class="relative z-10 -my-3 flex justify-center">
          <!-- Which way it went is fixed (the bank's, a file's or a split's): an arrow, and nothing to press. -->
          <span v-if="fixedIn !== null" class="flex size-8 items-center justify-center rounded-full border bg-background text-muted-foreground" aria-hidden="true">
            <ArrowDown class="size-4" />
          </span>
          <Button
            v-else
            type="button"
            variant="outline"
            size="icon"
            class="size-8 rounded-full dark:bg-background dark:hover:bg-accent"
            title="Swap From and To"
            aria-label="Swap From and To"
            @click="swap"
          >
            <ArrowUpDown class="size-4" />
          </Button>
        </div>
        <div class="grid min-w-0 gap-2 rounded-md border p-3" role="group" :aria-label="s.label">
          <Label :for="s.key === 'own' ? 'tx-account' : 'tx-transfer'">{{ s.label }}</Label>
          <template v-if="s.key === 'own'">
            <AccountSelect id="tx-account" v-model="accountId" :exclude="transferAccountId" :disabled="!!split" />
            <p v-if="errors.account" class="text-xs text-destructive">{{ errors.account }}</p>
          </template>
          <template v-else>
            <AccountSelect id="tx-transfer" v-model="transferAccountId" :exclude="accountId" :disabled="!!split" :others="otherGroups" outside />
            <p v-if="errors.transfer" class="text-xs text-destructive">{{ errors.transfer }}</p>
            <p v-if="outside" class="text-xs text-muted-foreground">Money to or from an account you don’t keep in Chipmunk. It has no other side.</p>
            <!-- The records there that could be its other side, and a last line for none of them. A transfer you entered is one thing: with no other record to choose, there's nothing to ask. -->
            <fieldset v-if="otherAccount && offered.length && !(keeps && !matched && offered.every((c) => c.current))" class="grid min-w-0 gap-1">
              <legend class="mb-1 text-xs text-muted-foreground">The other side in {{ otherName }}</legend>
              <div class="grid max-h-36 min-w-0 overflow-y-auto">
                <template v-for="(c, i) in shown" :key="c.transaction.id">
                  <p v-if="!c.exact && shown[i - 1]?.exact !== false" class="py-1 text-xs text-muted-foreground">With another amount. The difference becomes a fee or a discount.</p>
                  <label class="flex min-w-0 items-center gap-2 py-1 text-sm">
                    <input type="radio" name="tx-other-side" class="shrink-0 accent-primary" :checked="choice === c.transaction.id" @change="pick(c.transaction.id)" />
                    <span class="shrink-0 text-muted-foreground">{{ shortDate(c.transaction.date, today) }}</span>
                    <!-- A record another ledger holds says which. -->
                    <span v-if="c.ledger" class="flex shrink-0 items-center" :title="c.ledger.name">
                      <LedgerMark :ledger="ledgerOf(c.ledger.slug)" size="sm" /><span class="sr-only">{{ c.ledger.name }}</span>
                    </span>
                    <span class="min-w-0 flex-1 truncate">{{ titleOf(c.transaction) }}</span>
                    <span v-if="c.transaction.status === 'pending'" class="shrink-0 text-xs text-muted-foreground">Pending</span>
                    <span class="shrink-0 tabular">{{ formatMoney(c.transaction.amountMinor, c.transaction.currency) }}</span>
                  </label>
                </template>
              </div>
              <!-- An account of another ledger: only a record that's there can be its other side. -->
              <label v-if="!otherLedger" class="flex items-center gap-2 py-1 text-sm">
                <input type="radio" name="tx-other-side" class="shrink-0 accent-primary" :checked="choice === 'new'" @change="pick('new')" />
                {{ otherAccount.bank ? 'Wait for the bank’s record' : 'A new record' }}
              </label>
            </fieldset>
            <!-- Nothing there to link: say what saving does, so linking doesn't look like it did nothing. -->
            <p v-else-if="otherAccount && candidateQuery && candidates.isSuccess.value && !keeps && !editing?.transferWaiting" class="text-xs text-muted-foreground">
              No matching record in {{ otherName }} within a month.
              {{ otherLedger ? 'Add it in that ledger first: the app doesn’t add a record to another ledger.' : otherAccount.bank ? 'This one waits for the bank’s record.' : 'Saving adds one there.' }}
            </p>
            <p v-if="editing?.transferWaiting && otherAccount && otherAccount.id === editing.transferAccountId" class="text-xs text-muted-foreground">
              Waiting for the other side from {{ otherAccount.name }}
            </p>
          </template>
          <template v-if="s.fees">
            <button
              type="button"
              class="justify-self-start text-xs text-primary underline-offset-4 hover:underline"
              :aria-expanded="feesOpen[s.key]"
              @click="feesOpen[s.key] = !feesOpen[s.key]"
            >
              Fee or discount
            </button>
            <div v-if="feesOpen[s.key]" class="grid grid-cols-2 gap-3">
              <div class="grid min-w-0 gap-1.5">
                <Label :for="`tx-${s.key}-fee`">Fee</Label>
                <Input :id="`tx-${s.key}-fee`" v-model="feeText[s.key].fee" inputmode="decimal" autocomplete="off" placeholder="0.00" class="tabular" />
              </div>
              <div class="grid min-w-0 gap-1.5">
                <Label :for="`tx-${s.key}-discount`">Discount</Label>
                <Input :id="`tx-${s.key}-discount`" v-model="feeText[s.key].discount" inputmode="decimal" autocomplete="off" placeholder="0.00" class="tabular" />
              </div>
            </div>
          </template>
          <div v-if="s.key === 'own' || otherAccount" class="flex items-center justify-between gap-3 text-sm">
            <!-- Your own record in a matched transfer: its total is typed, and must balance with the other side's. -->
            <template v-if="s.key === 'own' && matched && !s.fixed">
              <Label for="tx-total">Total</Label>
              <span class="flex items-center gap-2">
                <Button v-if="amountLocked && !split" type="button" variant="outline" size="sm" class="h-8" @click="unlockAmount('tx-total')">Overwrite</Button>
                <Input
                  id="tx-total"
                  v-model="amountText"
                  inputmode="decimal"
                  autocomplete="off"
                  placeholder="0.00"
                  :readonly="!!split || amountLocked"
                  :aria-invalid="!!errors.amount"
                  :class="cn('h-8 w-32 text-right tabular', (!!split || amountLocked) && 'bg-muted/40 text-muted-foreground')"
                />
              </span>
            </template>
            <template v-else>
              <span class="flex items-center gap-1.5 text-muted-foreground">Total<InfoTip v-if="s.fixed" :text="s.tip" /></span>
              <span class="font-medium tabular">{{ s.total === null ? '—' : money(s.total) }}</span>
            </template>
          </div>
        </div>
      </template>
      <p v-if="apart" class="text-xs text-amber-700 dark:text-amber-400">
        {{ balanceLine(apart) }}<template v-if="apartWaiting">. {{ chosenRecord ? 'Set a fee or a discount for the difference, or choose another line' : 'Change a total, a fee or a discount so they match' }}.</template>
      </p>
      <p v-if="typesTotal && errors.amount" class="text-xs text-destructive">{{ errors.amount }}</p>
    </div>

    <div class="grid grid-cols-2 gap-3">
      <div class="grid min-w-0 gap-1.5">
        <Label for="tx-date">Date</Label>
        <Input id="tx-date" v-model="date" type="date" :disabled="!!split" />
      </div>
      <div class="grid min-w-0 gap-1.5">
        <FieldLabel
          html-for="tx-time"
          optional
          hint="When it happened, if you know: a day’s transactions are listed in time order. Without a time, money in counts as first thing that day and money out as last, the other way round on a credit card."
          >Time</FieldLabel
        >
        <Input id="tx-time" v-model="time" type="time" :disabled="!!split" />
      </div>
    </div>

    <div class="grid gap-1.5">
      <Label for="tx-tags">Tags</Label>
      <TagInput id="tx-tags" v-model="tags" placeholder="e.g. trip-japan, reimbursable" />
    </div>

    <div class="grid gap-1.5">
      <Label for="tx-notes">Notes</Label>
      <Textarea id="tx-notes" v-model="notes" rows="2" placeholder="Anything to remember" />
    </div>
    <RefundPicker v-if="canBeRefund && kind === 'income'" :tx="editing!" @linked="linkedRefund" />
    <button
      v-if="(canBeRefund && kind === 'income') || (canBePaidBack && kind === 'expense')"
      type="button"
      class="self-start text-sm text-muted-foreground underline-offset-4 hover:underline"
      @click="paybackOpen = true"
    >
      {{ kind === 'income' ? 'Payback for bills you paid' : 'Paid back by others' }}
    </button>
    <PaybackDialog v-if="editing" v-model:open="paybackOpen" :tx="editing" @linked="linkedRefund" />
    <Dialog :open="!!overwriteAsked" @update:open="(v) => !v && overwriteAsked?.answer(false)">
      <DialogContent class="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Overwrite the amount?</DialogTitle>
          <DialogDescription>{{ overwriteAsked?.text }}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="ghost" @click="overwriteAsked?.answer(false)">Cancel</Button>
          <Button type="button" @click="overwriteAsked?.answer(true)">Overwrite</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <button
      v-if="editing?.recurringItemId"
      type="button"
      class="self-start text-sm text-muted-foreground underline-offset-4 hover:underline"
      :disabled="rm.notPayment.isPending.value"
      @click="notPartOfItem"
    >
      Not part of {{ recurringItem ? recurringLabel(recurringItem) : 'its recurring item' }}
    </button>
    <FilterOutOfReport v-if="editing && !adjustment" :transactions="[editing]" />
    <!-- On a shared account: to another ledger that has it, and a card payment between them. -->
    <template v-if="editing">
      <MoveToMenu v-slot="{ busy }" :ids="[editing.id]" :ledgers="moveLedgers" :blocked="moveBlocked" @moved="emit('done')">
        <button type="button" class="self-start text-sm text-muted-foreground underline-offset-4 hover:underline" :disabled="busy">Move to…</button>
      </MoveToMenu>
      <template v-if="canSplit">
        <button type="button" class="self-start text-sm text-muted-foreground underline-offset-4 hover:underline" @click="splitOpen = true">
          {{ split ? 'Change the split…' : 'Split between ledgers…' }}
        </button>
        <SplitPaymentDialog v-model:open="splitOpen" :tx="editing" @saved="(r) => ui.openEdit(r.transaction)" />
      </template>
    </template>
    <!-- On a phone it's in the overview, beside Pending. -->
    <button
      v-if="isDesktop && editing && canCheckPending(editing, accountsById.get(editing.accountId))"
      type="button"
      class="self-start text-sm text-muted-foreground underline-offset-4 hover:underline disabled:pointer-events-none disabled:opacity-50"
      :disabled="checking || dirty"
      @click="checkPending"
    >
      {{ checking ? 'Checking with the bank…' : dirty ? 'Save your changes first to check with the bank' : 'Check with the bank' }}
    </button>
    <!-- The bank's raw data is for checking a sync, on a computer. -->
    <template v-if="isDesktop && editing?.origin === 'sync'">
      <button type="button" class="self-start text-sm text-muted-foreground underline-offset-4 hover:underline" @click="showBankData = true">
        Show raw data
      </button>
      <BankDataDialog v-model:open="showBankData" :tx="editing" />
    </template>

    <p v-if="sharedAccountNote" class="text-xs text-muted-foreground">{{ sharedAccountNote }}</p>
    <p v-if="endNote" class="text-sm text-amber-700 dark:text-amber-400">{{ endNote }}</p>
    <div class="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center">
      <Button
        v-if="editing"
        type="button"
        variant="ghost"
        class="text-destructive hover:text-destructive sm:mr-auto"
        :disabled="!!split"
        :title="splitLocked ?? undefined"
        @click="remove"
      >
        <Trash2 />{{ deleteWords(editing).button }}
      </Button>
      <Button v-else type="button" variant="outline" class="sm:mr-auto" :disabled="saving || partsWaiting" @click="save(true)">
        Save &amp; add another
      </Button>
      <Button type="submit" :disabled="saving || partsWaiting">
        <Loader2 v-if="saving" class="animate-spin" />{{ editing ? 'Save changes' : 'Save transaction' }}
      </Button>
    </div>
  </form>
</template>
