<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch, type ComponentPublicInstance, type Ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useElementSize, useIntersectionObserver } from '@vueuse/core'
import { toast } from 'vue-sonner'
import { ArrowLeftRight, ArrowRightFromLine, Check, GripVertical, HandCoins, Loader2, Receipt, Repeat, Sparkles, Tag, Trash2 } from '@lucide/vue'
import {
  COLUMN_WIDTH_RANGE,
  formatDateLong,
  formatMoney,
  normalizeColumns,
  TRANSFER_PAYEE,
  recurringLabel,
  statementBalance,
  TRANSACTION_COLUMNS,
  type Account,
  type AccountTransaction,
  type AiJobStatus,
  type Transaction,
  type TransactionColumn,
} from '@chipmunk/shared'
import CategoryParts from '@/components/CategoryParts.vue'
import CategoryPicker from '@/components/CategoryPicker.vue'
import EmptyState from '@/components/EmptyState.vue'
import FilterOutOfReport from '@/components/FilterOutOfReport.vue'
import LedgerMark from '@/components/ledger/LedgerMark.vue'
import LedgerScope from '@/components/ledger/LedgerScope.vue'
import LinkBadge from '@/components/LinkBadge.vue'
import MoneyText from '@/components/MoneyText.vue'
import CategoryBadge from '@/components/CategoryBadge.vue'
import PayeeChoicePopover from '@/components/PayeeChoicePopover.vue'
import PaybackDialog from '@/components/PaybackDialog.vue'
import AccountRowDetails from '@/components/sharing/AccountRowDetails.vue'
import MoveToMenu from '@/components/sharing/MoveToMenu.vue'
import TransactionList from '@/components/TransactionList.vue'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  useAccounts,
  useAiJobsIn,
  useAiJobStatus,
  useCategories,
  useCategoriesIn,
  useShownCategory,
  useInvalidateLedger,
  useLedgers,
  useTransferAccountName,
  useRecurring,
  useSettings,
  useTransactionMutations,
  useUpdateSettings,
  type useTransactions,
} from '@/composables/queries'
import { useIsDesktop } from '@/composables/useBreakpoint'
import { useColumnOrder } from '@/composables/useColumnOrder'
import { useColumnWidths } from '@/composables/useColumnWidths'
import { jumpToTransaction } from '@/composables/useGoToTransaction'
import { useToday } from '@/composables/useToday'
import { errorMessage } from '@/lib/api'
import { kindsFor, NOT_TRANSFER } from '@/lib/categories'
import { shortDate } from '@/lib/format'
import { currentLedger, ledgerApi } from '@/lib/ledger'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { feeLines, feeNote, foldTransfers, hintCategory, isTransfer, namesAccount, NOT_SELECTABLE, OUTSIDE_NAME, selectable, totalsTag, TOTALS_TITLE, transferAmount, transferWith } from '@/lib/transfer'
import TransferSum from '@/components/TransferSum.vue'
import { billCount, netAmount } from '@/lib/links'
import { sentPayeeUnder, titleOf } from '@/lib/payee'
import {
  categoryAcross,
  commonCategoryIds,
  commonLedgers,
  foldGiven,
  heldElsewhere,
  idsByLedger,
  listOf,
  lookOnly,
  MOVE_SPLIT,
  MOVE_SPLIT_SELECTED,
  sharedNote,
  sharesAcross,
  sharesFor,
  SHARES_OVER,
  splitTitle,
  transferAcross,
  type ListRow as Item,
} from '@/lib/sharing'
import { cn } from '@/lib/utils'
import { useUiStore } from '@/stores/ui'

/**
 * A list of transactions: a table with columns you can move and resize on larger screens (a transfer
 * you entered is one row in it where both its sides are listed), a list grouped by day on phones, selection with bulk changes, and more loading as you scroll. The
 * Transactions page and each account's page share it, so they look and work the same.
 *
 * With `allLedgersOf` it's a shared account's All ledgers list, like the bank's statement: every
 * ledger's rows, each with the ledger that holds it (the Ledger column) and the whole account's
 * balance after it. Each row works as in its own ledger's list, and is changed there: it sits in a
 * LedgerScope of the ledger that holds it. One an archived ledger holds is only looked at.
 */
const props = defineProps<{
  /** The rows, a page at a time: what useTransactions gives, or useAccountTransactions for All ledgers. */
  list: Pick<ReturnType<typeof useTransactions>, 'kept' | 'hasNextPage' | 'isFetchingNextPage' | 'isFetching' | 'isSuccess' | 'isPending' | 'isPlaceholderData'> & {
    rows: Readonly<Ref<Item[]>>
    fetchNextPage: () => unknown
  }
  /** Every row is the same account (its own page), so there's no Account column. */
  hideAccount?: boolean
  /** The shared account whose rows in every ledger these are. */
  allLedgersOf?: Account
  /** Phone: the rows are all this day's, so they go under one heading, pending ones too. The list then scrolls in an area of its own, not with the page. */
  day?: string
  /** Phone, select mode (the search screen): rows have checkboxes, a tap selects, and the bulk actions show. */
  selecting?: boolean
  emptyTitle: string
  emptyDescription?: string
}>()

const ui = useUiStore()
const today = useToday()
const { byId: accounts } = useAccounts()
const { byId: categories } = useCategories()
const shownCategory = useShownCategory()
const recurring = useRecurring()
const itemLabels = computed(() => new Map((recurring.data.value ?? []).map((i) => [i.id, recurringLabel(i)])))
const m = useTransactionMutations()
/** One account's rows: its own page, or its All ledgers list. */
const oneAccount = computed(() => props.hideAccount || !!props.allLedgersOf)

/** Phone, another day was picked: the rows still here are the last day's, so none show until this day's come. */
const stale = computed(() => !!props.day && props.list.isPlaceholderData.value)
const all = computed<Item[]>(() => (stale.value ? [] : props.list.rows.value))
/**
 * A split payment's given row (what this ledger gave the others of it) sits under its payment as a
 * muted line, not as a row of its own, wherever the payment is listed too. With a filter that leaves
 * the payment out, the given row is a row like any other.
 */
const folded = computed(() => foldGiven(all.value))
const items = computed<Item[]>(() => folded.value.items)
/**
 * The table's rows: a transfer you entered is one row, its paying side's, where both sides are listed
 * (an account's own page lists one, so it stays that side's row). The phone list folds its own.
 */
const table = computed(() => foldTransfers(items.value, true))
/** The side that receives, when the row stands for both sides of a transfer. */
const into = (tx: Item) => table.value.into.get(tx.id)
/** A hidden receiving side's row: its paying side's id. */
const rowOf = (id: number) => [...table.value.into].find(([, t]) => t.id === id)?.[0] ?? id
const isOpen = (tx: Item) => ui.editorOpen && !!ui.editing && (ui.editing.id === tx.id || ui.editing.id === into(tx)?.id)
const titleIn = (tx: Item) => (into(tx) ? (tx.name ?? into(tx)!.name ?? 'Transfer') : (splitTitle(tx) ?? titleOf(tx)))
// The app's own payee would repeat the accounts the row already says.
const sentIn = (tx: Item) => (into(tx) && tx.payee === TRANSFER_PAYEE ? null : sentPayeeUnder(tx))
/** "Chequing", or "Chequing → Savings" for both sides of a transfer. */
const accountIn = (tx: Item) => [tx, into(tx)].map((t) => t && accounts.value.get(t.accountId)?.name).filter(Boolean).join(' → ')
/** What moved: a transfer's amount once, without a sign. */
const amountIn = (tx: Item) => (into(tx) ? transferAmount(-tx.amountMinor, false, tx.transferFeeMinor, tx.transferDiscountMinor) : tx.amountMinor)
/** The sides with a fee or discount, for the small sum on the amount. */
const sumsIn = (tx: Item) => [tx, ...(into(tx) ? [into(tx)!] : [])].filter((t) => feeLines(t))

/** The split payments with their given row folded under them, for the phone list (its rows are already folded). */
const foldedUnder = computed(() => new Set(folded.value.under.keys()))
/** The server sends running balances for one account's list with no filter but dates. */
const hasBalances = computed(() => items.value.some((t) => t.balanceAfterMinor !== null))
/** Changed so it no longer matches the filters: still listed, faded, until they change. */
const kept = computed(() => props.list.kept.value)
const KEPT_TITLE = 'It doesn’t match the filters any more. It stays until you change them.'
/** A running balance as the bank's statement shows it: for a credit card, what you owe. */
const balanceOf = (tx: Item) => {
  const after = balanceAfter(tx)
  return after === null ? null : statementBalance(after, accounts.value.get(tx.accountId)?.type ?? 'chequing')
}
/**
 * The hidden given row counts as coming right after its payment: the payment shows the balance after
 * both, and so does every row listed between the two, which the server's balance has without it.
 */
function balanceAfter(tx: Item) {
  return tx.balanceAfterMinor === null ? null : tx.balanceAfterMinor + (folded.value.shift.get(tx.id) ?? 0)
}
const overdrawn = (tx: Item) => !accounts.value.get(tx.accountId)?.isLiability && (balanceAfter(tx) ?? 0) < 0

/**
 * Desktop table columns: drag a header to move one, or its right edge to resize it. The rightmost
 * column fills the rest of the row. When the columns don't fit, Name, Account and then Notes step
 * out and show under the payee instead. Ledger is a column of the All ledgers list only: it keeps
 * its place and width for there, and takes no room anywhere else.
 */
const COLUMNS: Record<TransactionColumn, { label: string; width: number }> = {
  date: { label: 'Date', width: 112 },
  payee: { label: 'Payee', width: 240 },
  notes: { label: 'Notes', width: 200 },
  ledger: { label: 'Ledger', width: 160 },
  category: { label: 'Category', width: 192 },
  account: { label: 'Account', width: 160 },
  amount: { label: 'Amount', width: 128 },
  balance: { label: 'Balance', width: 128 },
}
const OPTIONAL_COLUMNS: TransactionColumn[] = ['account', 'notes']
/** The checkbox and the right padding. */
const FIXED_WIDTH = 56
const RIGHT_ALIGNED: TransactionColumn[] = ['amount', 'balance']
// Order and widths are app settings, so they're the same on every device and every list.
const settings = useSettings()
const updateSettings = useUpdateSettings()
const saveSetting = (input: Parameters<typeof updateSettings.mutateAsync>[0], what: string) =>
  updateSettings.mutateAsync(input).catch((err) => {
    toast.error(`Couldn’t save the ${what}. ${errorMessage(err)}`)
    throw err
  })
const tableCard = useTemplateRef<ComponentPublicInstance>('tableCard')
const widths = useColumnWidths(
  Object.fromEntries(TRANSACTION_COLUMNS.map((c) => [c, COLUMNS[c].width])) as Record<TransactionColumn, number>,
  {
    table: tableCard,
    saved: () => settings.data.value?.transactionColumnWidths,
    save: (next) => saveSetting({ transactionColumnWidths: next }, 'column widths'),
    ...COLUMN_WIDTH_RANGE,
  },
)
const { width: tableWidth } = useElementSize(tableCard)
const visibleColumns = computed<TransactionColumn[]>(() => {
  let cols: TransactionColumn[] = columns.order.value.filter(
    (c) => (c !== 'balance' || hasBalances.value) && (c !== 'account' || !oneAccount.value) && (c !== 'ledger' || !!props.allLedgersOf),
  )
  for (const optional of OPTIONAL_COLUMNS) {
    if (FIXED_WIDTH + cols.reduce((n, c) => n + widths.width(c), 0) <= tableWidth.value) break
    cols = cols.filter((c) => c !== optional)
  }
  return cols
})
// A newer server can list a column this page doesn't have yet (the page updates only when you
// accept the reload), so the saved order keeps only the ones it can draw.
const savedOrder = computed(() => settings.data.value && normalizeColumns(settings.data.value.transactionColumns))
const columns = useColumnOrder(TRANSACTION_COLUMNS, {
  table: tableCard,
  saved: savedOrder,
  save: (next) => saveSetting({ transactionColumns: next }, 'column order'),
  visible: visibleColumns,
})
const fillColumn = computed(() => visibleColumns.value[visibleColumns.value.length - 1])
const shows = (col: TransactionColumn) => visibleColumns.value.includes(col)

// The one opened (from a link, say) is brought into view when it's listed. The page is held still
// for the panel, but not for this.
watch(
  () => (ui.editorOpen ? ui.editing?.id : null),
  async (id) => {
    if (id == null) return
    await nextTick()
    const card = tableCard.value?.$el as HTMLElement | undefined
    card?.querySelector(`tr[data-tx-id="${rowOf(id)}"]`)?.scrollIntoView({ block: 'nearest' })
  },
)

// Sent here to show one (?jump=, from a link label on another page): more loads until it's listed,
// then it's scrolled to and flashed, and the URL goes back to the list's.
const route = useRoute()
const router = useRouter()
const jumpTo = computed(() => (typeof route.query.jump === 'string' ? Number(route.query.jump) : null))
/** A given row under its payment isn't a row here: going to it goes to its payment. */
const jumpId = computed(() => (jumpTo.value ? rowOf(folded.value.paymentOf.get(jumpTo.value) ?? jumpTo.value) : null))
function jumped() {
  const query = { ...route.query }
  delete query.jump
  router.replace({ query })
}
watch(
  [jumpId, items, () => props.list.isFetching.value],
  async ([id, list, fetching]) => {
    if (!id || fetching) return
    if (list.some((t) => t.id === id)) {
      await nextTick()
      jumpToTransaction(id)
      jumped()
    } else if (props.list.hasNextPage.value) props.list.fetchNextPage()
    else if (props.list.isSuccess.value) {
      jumped()
      toast.error('That transaction isn’t listed. It may have been deleted.')
    }
  },
  { immediate: true },
)

// Infinite scroll
const sentinel = ref<HTMLElement | null>(null)
useIntersectionObserver(sentinel, ([entry]) => {
  const list = props.list
  if (entry?.isIntersecting && list.hasNextPage.value && !list.isFetchingNextPage.value) list.fetchNextPage()
})

// Phone: group by day. Pending ones come first from the server, under one Pending heading.
const days = computed(() => {
  const groups: Array<{ date: string; items: Item[]; total: number }> = []
  const listed = new Set(items.value.map((t) => t.id))
  for (const t of all.value) {
    const date = props.day ?? (t.status === 'pending' ? 'pending' : t.date)
    let g = groups[groups.length - 1]
    if (!g || g.date !== date) {
      g = { date, items: [], total: 0 }
      groups.push(g)
    }
    // A given row under its payment still counts in the day's total.
    if (listed.has(t.id)) g.items.push(t)
    if (!t.transferPairId || oneAccount.value) g.total += t.amountMinor
  }
  return groups
})

// Selection & bulk actions (desktop). What's no longer listed (say, after a filter) drops out.
const selected = ref(new Set<number>())
const ledgers = useLedgers()
/** All ledgers: a row is only looked at when its ledger isn't one the caller can use that's open (an archived one holds it). */
const usable = computed(() => ledgers.active.value.map((l) => l.slug))
const look = (tx: Pick<Item, 'across'>) => lookOnly(tx.across, usable.value)
/** Why a row has no checkbox to tick, when it hasn't. */
const notSelectable = (tx: Item) => (look(tx) ? heldElsewhere(tx.across!) : selectable(tx) ? null : NOT_SELECTABLE)
const selectableItems = computed(() => items.value.filter((t) => !notSelectable(t)))
watch(selectableItems, (list) => {
  if (!selected.value.size) return
  const shown = new Set(list.map((t) => t.id))
  const kept = [...selected.value].filter((id) => shown.has(id))
  if (kept.length !== selected.value.size) selected.value = new Set(kept)
})
// Phone, select mode: the bulk bar sticks under the header, so the day headings stick under the bar.
const { height: barHeight } = useElementSize(useTemplateRef<HTMLElement>('bulkBar'), undefined, { box: 'border-box' })
// The table's head sticks under the page header, and under the bulk bar while that shows. A day's list scrolls in its own box.
const headTop = computed(() => (props.day ? '0px' : selected.value.size ? `calc(4rem + ${barHeight.value}px)` : '3.5rem'))
// Leaving the phone's select mode drops the selection.
watch(
  () => props.selecting,
  (on) => {
    if (!on) selected.value = new Set()
  },
)
const allSelected = computed(() => selectableItems.value.length > 0 && selectableItems.value.every((t) => selected.value.has(t.id)))
/** The row last checked or unchecked: shift-clicking another checks (or unchecks) the ones between too. */
let anchor: number | null = null
/** Shift was held on the checkbox click being handled (noted before the checkbox handles it). */
let shift = false
function noteShift(e: MouseEvent) {
  shift = e.shiftKey
}
// Shift-clicking a checkbox doesn't select the text between.
function keepTextUnselected(e: MouseEvent) {
  if (e.shiftKey) e.preventDefault()
}
function toggle(id: number, on: boolean) {
  const ids = selectableItems.value.map((t) => t.id)
  if (!ids.includes(id)) return
  const [from, to] = [shift && anchor !== null ? ids.indexOf(anchor) : -1, ids.indexOf(id)]
  const range = from >= 0 && to >= 0 ? ids.slice(Math.min(from, to), Math.max(from, to) + 1) : [id]
  const next = new Set(selected.value)
  for (const r of range) {
    if (on) next.add(r)
    else next.delete(r)
  }
  selected.value = next
  anchor = id
  shift = false
}
function toggleAll(on: boolean) {
  selected.value = on ? new Set(selectableItems.value.map((t) => t.id)) : new Set()
  anchor = null
}
watch(
  () => selected.value.size,
  (n) => {
    if (!n) anchor = null
  },
)
const bulkCategory = ref<number | null>(null)
const bulkTag = ref('')
/**
 * One request per ledger that holds selected rows, sent together. What failed is said, with what was
 * done beside it, and stays selected.
 * shortcut: not one change across ledgers, so one ledger's part can fail while another's is saved, one cross-ledger request if that ever bites.
 */
async function perLedger<T>(send: (ids: number[], ledger: string | undefined) => Promise<T>) {
  const groups = [...byHolder.value].map(([ledger, ids]) => ({ ledger, ids }))
  const results = await Promise.allSettled(groups.map((g) => send(g.ids, g.ledger)))
  const done = groups.flatMap((g, i) => (results[i]!.status === 'fulfilled' ? [{ ...g, value: (results[i] as PromiseFulfilledResult<T>).value }] : []))
  const failed = groups.filter((_, i) => results[i]!.status === 'rejected')
  if (failed.length) {
    const why = [...new Set(results.flatMap((r) => (r.status === 'rejected' ? [errorMessage(r.reason)] : [])))].join(' ')
    if (groups.length === 1) toast.error(why)
    else toast.error(`Not done in ${listOf(failed.map((g) => nameOf(g.ledger)))}`, { description: done.length ? `${why} Done in ${listOf(done.map((g) => nameOf(g.ledger)))}.` : why })
  }
  selected.value = new Set(failed.flatMap((g) => g.ids))
  return { done, failed: failed.length > 0 }
}
async function bulk(action: 'category' | 'tag' | 'accept' | 'delete') {
  if (!selected.value.size) return
  // A stale pick (the selection changed ledgers under it) is never sent.
  if (action === 'category' && bulkCategory.value !== null && commonIds.value && !commonIds.value.has(bulkCategory.value))
    return void toast.error('Pick a category that every selected row’s ledger has.')
  const input = (ids: number[]) =>
    action === 'category'
      ? { ids, categoryId: bulkCategory.value }
      : action === 'tag'
        ? { ids, addTags: [bulkTag.value] }
        : action === 'accept'
          ? { ids, acceptSuggestions: true }
          : { ids, delete: true }
  // Deleting from a shared account whose balances another ledger carries changes that ledger's balance.
  const on = selectedItems.value.map((t) => accounts.value.get(t.accountId))
  const note = action === 'delete' ? holders.value.map((l) => sharedNote(on, l ?? currentLedger.value)).find(Boolean) : null
  const { done, failed } = await perLedger((ids, ledger) => m.bulk.mutateAsync({ ledger, ...input(ids) }))
  if (failed) return
  const updated = done.reduce((n, g) => n + g.value.updated, 0)
  toast.success(`${action === 'delete' ? 'Deleted' : 'Updated'} ${updated} transaction${updated === 1 ? '' : 's'}`, { description: note ?? undefined })
  bulkTag.value = ''
}

// AI looks at the selection's categories again, in the background. When it's done, what it changed
// is there to review.
const aiEnabled = computed(() => !!settings.data.value?.ai.enabled)
const aiJob = useAiJobStatus(aiEnabled)
const aiRunning = computed(() => !!aiJob.data.value?.running)
const askedAi = ref(false)
const refresh = useInvalidateLedger()
/** All ledgers: the other ledgers AI was asked in from here, each watched until its run is done. */
const askedIn = ref<string[]>([])
const jobsIn = useAiJobsIn(askedIn)
async function askAiAgain() {
  if (!selected.value.size) return
  // One run per ledger: each ledger learns for itself.
  const { done, failed } = await perLedger((ids, ledger) =>
    isHere(ledger) ? m.askAiAgain.mutateAsync(ids) : ledgerApi(() => ledger!).post<AiJobStatus>('/categorize/again', { ids }),
  )
  if (done.some((g) => isHere(g.ledger))) askedAi.value = true
  askedIn.value = [...new Set([...askedIn.value, ...done.flatMap((g) => (isHere(g.ledger) ? [] : [g.ledger!]))])]
  if (failed) return
  const n = done.reduce((sum, g) => sum + g.ids.length, 0)
  toast(`Asking AI about ${n} transaction${n === 1 ? '' : 's'}…`)
}
watch(jobsIn, (jobs) => {
  // The runs come a tick after the ledgers asked for change: not read against another ledger's.
  if (jobs.length !== askedIn.value.length) return
  const over = askedIn.value.filter((_, i) => jobs[i]!.isFetchedAfterMount && !jobs[i]!.data?.running)
  if (!over.length) return
  askedIn.value = askedIn.value.filter((l) => !over.includes(l))
  refresh()
  toast(`AI is done in ${listOf(over.map(nameOf))}`, { description: 'A category it changed is marked to review.' })
})
watch(aiRunning, (running, was) => {
  if (running || !was || !askedAi.value) return
  askedAi.value = false
  refresh()
  const n = aiJob.data.value?.categorized ?? 0
  if (n) toast.success(`Changed ${n} categor${n === 1 ? 'y' : 'ies'}`, { description: 'What AI picked is marked to review. Payees you always set one way got your category.' })
  else toast('No categories changed', { description: 'AI picked the ones they have.' })
})

/**
 * Marking the selection as a payback: the money in selected pays back bills together, their amounts
 * added up, in the payback dialog. Bills selected too come picked there. Just a bill, it opens from
 * the bill, to pick the money in that paid it back.
 */
const selectedItems = computed(() => items.value.filter((t) => selected.value.has(t.id)))
/** Said beside Set category when the selection holds a transaction split into categories: one category undoes the split. */
const splitByCategory = computed(() => {
  const n = selectedItems.value.filter((t) => t.parts).length
  if (!n) return null
  if (n === selectedItems.value.length) return n === 1 ? 'Setting a category undoes its split by category.' : 'Setting a category undoes their splits by category.'
  return `Setting a category undoes the split by category of ${n} of them.`
})
/** The ledgers the selection can move to: the ones every selected row's account is shared with. */
const moveLedgers = computed(() => commonLedgers(selectedItems.value.map((t) => accounts.value.get(t.accountId))))
/**
 * Why a selection with a shared account's transactions in it has no ledger they can all move to,
 * when it hasn't: said where Move to… would be. Nothing unless one of their shared accounts has an
 * open ledger to move to, and nothing when the ledger they share is only archived (Move to… has no
 * ledger to offer then, as for one shared account whose other ledgers are archived).
 */
const moveRefused = computed(() => {
  const of = selectedItems.value.map((t) => accounts.value.get(t.accountId))
  const open = (slug: string) => slug !== currentLedger.value && !ledgers.all.value.find((l) => l.slug === slug)?.archived
  if (!of.some((a) => a?.sharing?.ledgers.some((l) => open(l.slug)))) return null
  if (of.some((a) => !a?.sharing)) return 'Only transactions on a shared account can move to another ledger.'
  const several = new Set(of.map((a) => a!.id)).size > 1
  return several && !moveLedgers.value.some((l) => l.slug !== currentLedger.value) ? 'Their accounts aren’t shared with the same ledger, so they can’t move together.' : null
})
/** The ledgers that hold the selected rows, in an All ledgers list (elsewhere just the list's own, undefined), with each one's rows. */
const byHolder = computed(() => idsByLedger(selectedItems.value))
const holders = computed(() => [...byHolder.value.keys()])
const isHere = (ledger: string | undefined) => !ledger || ledger === currentLedger.value
const nameOf = (ledger: string | undefined) => ledgerOf(ledger ?? currentLedger.value)?.name ?? ledger ?? ''
/** All ledgers: each listed ledger's categories, for what a selection in several can be set to and a row's suggested transfer category. */
const categoriesIn = useCategoriesIn(() => (props.allLedgersOf?.sharing?.ledgers ?? []).map((l) => l.slug).filter((s) => usable.value.includes(s)))
/** All ledgers: the categories every holder of the selection has. A category id only goes to a ledger that has it. */
const commonIds = computed(() => (props.allLedgersOf ? commonCategoryIds(holders.value.map((l) => categoriesIn.value.get(l!))) : null))
/** The bulk picker lists the first holder's categories: these of them aren't every holder's. */
const notCommon = computed(() => (categoriesIn.value.get(holders.value[0] ?? '') ?? []).map((c) => c.id).filter((id) => !commonIds.value?.has(id)))
// A category picked for rows of other ledgers isn't kept for these.
watch(
  () => holders.value.join(' '),
  () => (bulkCategory.value = null),
)
/** A split payment, and the rows of its split, stay where they are until the split is undone. */
const moveBlocked = computed(() => (selectedItems.value.some((t) => t.split) ? (selectedItems.value.length === 1 ? MOVE_SPLIT : MOVE_SPLIT_SELECTED) : null))
const payback = ref<{ tx: Transaction; together: Transaction[]; preselect: Transaction[]; ledger?: string } | null>(null)
const paybackOpen = ref(false)
function markPayback() {
  const ins = selectedItems.value.filter((t) => t.amountMinor > 0)
  const outs = selectedItems.value.filter((t) => t.amountMinor < 0)
  const transfer = selectedItems.value.find((t) => t.transferPairId)
  if (transfer) return void toast.error(`${titleOf(transfer)} is a transfer, so it can’t be part of a payback. Unselect it, or say it’s not a transfer first.`)
  const adjusted = selectedItems.value.find((t) => t.adjustment)
  if (adjusted) return void toast.error(`${titleOf(adjusted)} is a balance adjustment, so it can’t be part of a payback. Unselect it.`)
  const payment = ins.find((t) => t.recurringItemId)
  if (payment) return void toast.error(`${titleOf(payment)} is a recurring item’s payment, so it can’t pay anything back.`)
  if (ins.length) {
    // From the latest: the bills it finds are from before it.
    const [tx, ...together] = [...ins].sort((a, b) => b.date.localeCompare(a.date))
    payback.value = { tx: tx!, together, preselect: outs, ledger: holders.value[0] }
  } else if (outs.length === 1) payback.value = { tx: outs[0]!, together: [], preselect: [], ledger: holders.value[0] }
  else return void toast.error('Also select the money in that pays them back.')
  paybackOpen.value = true
}

// The All ledgers list: each row is changed in the ledger that holds it. One an archived ledger holds is only looked at.
const isDesktop = useIsDesktop()
const ledgerOf = (slug: string) => ledgers.all.value.find((l) => l.slug === slug)
/** The ledger that holds a row of an All ledgers list. */
const heldIn = (tx: Pick<Item, 'across'>) => tx.across?.ledger.slug
/** The same, for the store: null for the ledger the app shows. */
const heldElse = (tx: Pick<Item, 'across'>) => (isHere(heldIn(tx)) ? null : heldIn(tx)!)
/** A transfer's other account, with its ledger when another ledger holds the other side. */
const otherName = useTransferAccountName(() => items.value.some((t) => t.transferLedger))
/** A transfer row's category and other side. Another ledger's row says them itself: its categories and accounts aren't this ledger's. */
const transferOf = (tx: Item) =>
  tx.across && !tx.across.here
    ? { category: tx.across.category, ...transferAcross(tx.across) }
    : { category: categories.value.get(tx.categoryId ?? -1)?.name, name: tx.transferOutside ? OUTSIDE_NAME : otherName(tx), ledger: tx.transferLedger }
/** The category a row shows: for another ledger's that looks like a transfer, that ledger's transfer category. */
const shownIn = (tx: Item) =>
  tx.across && !tx.across.here && tx.transferHint
    ? hintCategory(tx, categoriesIn.value.get(tx.across.ledger.slug) ?? [], accounts.value.get(tx.accountId)?.type)
    : shownCategory(tx)
/** A row's totals tag, read with the categories of the ledger that holds it. */
const tagOf = (tx: Item) =>
  totalsTag(tx, (id) => (tx.across && !tx.across.here ? categoriesIn.value.get(tx.across.ledger.slug)?.find((c) => c.id === id) : categories.value.get(id)))
/** A look-only row, opened to look at. */
const viewing = ref<AccountTransaction | null>(null)
const viewOpen = computed({ get: () => !!viewing.value, set: (v) => !v && (viewing.value = null) })
function open(tx: Transaction & Pick<Item, 'across'>) {
  if (look(tx)) return void (viewing.value = tx.across!)
  ui.openView(tx.across?.transaction ?? tx, heldIn(tx))
}

async function setCategory(tx: Transaction & Pick<Item, 'across'>, id: number | null) {
  try {
    const saved = await m.update.mutateAsync({ id: tx.id, ledger: heldIn(tx), categoryId: id })
    // A recurring item's payments share one category, except its transfers, which keep their own.
    if (tx.recurringItemId && !namesAccount(saved) && id !== tx.categoryId) toast.success(`Changed for all of ${itemLabels.value.get(tx.recurringItemId) ?? 'its recurring item'}’s payments`)
    ui.askAboutPayee(saved, saved.categoryId, false, heldElse(tx))
  } catch (err) {
    toast.error(errorMessage(err))
  }
}
async function accept(tx: Transaction & Pick<Item, 'across'>) {
  if (look(tx)) return
  // A transfer needs its other account: the form asks for it.
  if (tx.transferHint) return ui.openEdit(tx, true, heldIn(tx))
  try {
    const saved = await m.accept.mutateAsync({ id: tx.id, ledger: heldIn(tx) })
    ui.askAboutPayee(saved, saved.categoryId, true, heldElse(tx))
  } catch (err) {
    toast.error(errorMessage(err))
  }
}
</script>

<template>
  <div :class="cn('flex min-w-0 flex-col gap-3 md:gap-4', props.day && 'min-h-0 flex-1')">
    <!-- Bulk bar -->
    <!-- Phone, select mode: one row to scroll sideways, under the header. The footer says how many are selected, and the header has Cancel. -->
    <div
      v-if="selected.size"
      ref="bulkBar"
      :class="
        cn(
          'sticky top-16 z-10 flex-wrap items-center gap-2 rounded-lg border bg-background p-2 shadow-sm md:flex',
          selecting ? 'flex max-md:top-[calc(3.5rem+env(safe-area-inset-top))] max-md:flex-nowrap max-md:overflow-x-auto max-md:whitespace-nowrap max-md:[&>*]:shrink-0' : 'hidden',
        )
      "
    >
      <!-- All ledgers: the pickers and dialogs of the bar work in the ledger that holds the selected rows (the first, for rows of several). -->
      <LedgerScope :key="holders[0] ?? ''" :slug="holders[0]">
        <span class="px-2 text-sm font-medium max-md:hidden">{{ selected.size }} selected</span>
        <CategoryPicker v-model="bulkCategory" :kinds="NOT_TRANSFER" :exclude="notCommon" size="sm" class="w-48" placeholder="Set category…" />
        <Button size="sm" variant="outline" :disabled="m.bulk.isPending.value" @click="bulk('category')">Apply</Button>
        <span v-if="splitByCategory" class="text-sm text-muted-foreground">{{ splitByCategory }}</span>
        <Popover>
          <PopoverTrigger as-child><Button size="sm" variant="outline"><Tag />Add tag</Button></PopoverTrigger>
          <PopoverContent class="w-56" align="start">
            <form class="flex gap-2" @submit.prevent="bulkTag && bulk('tag')">
              <Input v-model="bulkTag" placeholder="trip-japan" aria-label="Tag name" />
              <Button size="sm" type="submit">Add</Button>
            </form>
          </PopoverContent>
        </Popover>
        <Button size="sm" variant="outline" @click="bulk('accept')"><Check />Accept suggestions</Button>
        <Button
          v-if="aiEnabled"
          size="sm"
          variant="outline"
          :disabled="aiRunning || askedIn.length > 0 || m.askAiAgain.isPending.value"
          title="AI picks each one’s category again. A different pick is marked to review."
          @click="askAiAgain"
        >
          <Sparkles class="text-ai" />Ask AI again
        </Button>
        <!-- A payback, a custom report and a move are one ledger's. -->
        <span v-if="holders.length > 1" class="text-sm text-muted-foreground">Select rows of one ledger to mark a payback, filter them out of a report or move them.</span>
        <template v-else>
          <Button size="sm" variant="outline" @click="markPayback"><HandCoins />Mark as payback</Button>
          <FilterOutOfReport :transactions="items.filter((t) => selected.has(t.id))" variant="button" @done="selected = new Set()" />
          <!-- All ledgers: out of the ledger that holds them, to another that has the account. -->
          <MoveToMenu
            v-if="allLedgersOf"
            v-slot="{ busy }"
            :ids="[...selected]"
            :ledgers="allLedgersOf.sharing?.ledgers ?? []"
            :from="holders[0]"
            :blocked="moveBlocked"
            @moved="selected = new Set()"
          >
            <Button size="sm" variant="outline" :disabled="busy"><ArrowRightFromLine />Move to…</Button>
          </MoveToMenu>
          <!-- On a shared account: to another ledger that has it. -->
          <span v-else-if="moveRefused" class="text-sm text-muted-foreground">{{ moveRefused }}</span>
          <MoveToMenu v-else v-slot="{ busy }" :ids="[...selected]" :ledgers="moveLedgers" :blocked="moveBlocked" @moved="selected = new Set()">
            <Button size="sm" variant="outline" :disabled="busy"><ArrowRightFromLine />Move to…</Button>
          </MoveToMenu>
        </template>
        <Button size="sm" variant="ghost" class="text-destructive hover:text-destructive" @click="bulk('delete')"><Trash2 />Delete</Button>
        <Button size="sm" variant="ghost" class="ml-auto max-md:hidden" @click="selected = new Set()">Cancel</Button>
      </LedgerScope>
    </div>

    <p v-if="askedAi && aiRunning" class="hidden items-center gap-2 px-1 text-sm text-muted-foreground md:flex">
      <Loader2 class="size-3.5 animate-spin" />AI is looking at their categories again: {{ aiJob.data.value?.done ?? 0 }} of {{ aiJob.data.value?.total ?? 0 }}
    </p>

    <!-- Desktop table -->
    <!-- Clipped, not hidden, and the table's own box doesn't scroll: either would keep the head from sticking to the page. -->
    <Card ref="tableCard" class="relative hidden gap-0 overflow-clip py-0 md:flex [&>[data-slot=table-container]]:overflow-visible">
      <Table v-if="items.length" class="sticky-head" :style="{ '--head-top': headTop }">
        <TableHeader>
          <TableRow>
            <TableHead class="w-10 pl-4">
              <Checkbox :model-value="allSelected" :disabled="!selectableItems.length" :title="selectableItems.length ? undefined : NOT_SELECTABLE" aria-label="Select all" @update:model-value="(v) => toggleAll(!!v)" />
            </TableHead>
            <TableHead
              v-for="col in visibleColumns"
              :key="col"
              v-bind="columns.headerProps(col)"
              :data-col="col"
              :style="{ ...columns.cellStyle(col), boxShadow: `var(--line-${col}, inset 0 -1px 0 var(--border))`, ...widths.widthStyle(col, col === fillColumn) }"
              :class="
                cn(
                  'group cursor-grab select-none focus-visible:bg-muted focus-visible:outline-none',
                  RIGHT_ALIGNED.includes(col) && 'text-right',
                  columns.dragging.value === col && 'cursor-grabbing',
                )
              "
              title="Drag to move this column (or Alt + ← / →)"
            >
              <span class="inline-flex items-center gap-1" :class="RIGHT_ALIGNED.includes(col) && 'flex-row-reverse'">
                {{ COLUMNS[col].label }}
                <GripVertical class="size-3.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
              </span>
              <!-- The rightmost column fills the rest of the row, so it has no grip. -->
              <span
                v-if="col !== fillColumn"
                v-bind="widths.handleProps(col, COLUMNS[col].label)"
                class="absolute inset-y-0 -right-1.5 z-10 w-3 cursor-col-resize touch-none after:absolute after:inset-y-2 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-border hover:after:w-0.5 hover:after:bg-primary focus-visible:outline-none focus-visible:after:w-0.5 focus-visible:after:bg-primary"
              />
            </TableHead>
            <TableHead class="w-4 p-0" aria-hidden="true" />
          </TableRow>
        </TableHeader>
        <TableBody>
          <!-- All ledgers: what's in a row reads and saves in the ledger that holds it. -->
          <LedgerScope v-for="tx in table.items" :key="tx.id" :slug="heldIn(tx)">
          <TableRow
            :data-tx-id="tx.id"
            :class="
              cn(
                'cursor-pointer scroll-mt-32 scroll-mb-4',
                kept.has(tx.id) && 'opacity-60',
                isOpen(tx) && !look(tx) && 'bg-muted shadow-[inset_3px_0_0_var(--primary)]',
              )
            "
            :title="look(tx) ? heldElsewhere(tx.across!) : kept.has(tx.id) ? KEPT_TITLE : undefined"
            :data-state="selected.has(tx.id) ? 'selected' : undefined"
            @click="open(tx)"
          >
            <TableCell class="pl-4" @click.stop @click.capture="noteShift" @mousedown="keepTextUnselected">
              <Checkbox v-if="notSelectable(tx)" disabled :model-value="false" :title="notSelectable(tx)!" :aria-label="notSelectable(tx)!" />
              <Checkbox v-else :model-value="selected.has(tx.id)" :aria-label="`Select ${titleOf(tx)}`" @update:model-value="(v) => toggle(tx.id, !!v)" />
            </TableCell>
            <template v-for="col in visibleColumns" :key="col">
              <TableCell v-if="col === 'date'" :style="columns.cellStyle(col)" class="max-w-0 truncate text-muted-foreground tabular">{{ shortDate(tx.date, today) }}</TableCell>
              <TableCell v-else-if="col === 'payee'" :style="columns.cellStyle(col)" class="max-w-0">
                <!-- Its name, or what you call its payee, or its payee as sent. -->
                <div class="flex min-w-0 items-center gap-1.5">
                  <span :class="cn('truncate font-medium', tx.split?.part === 'given' && 'text-muted-foreground')">{{ titleIn(tx) }}</span>
                  <span v-if="tx.split?.part === 'payment'" class="shrink-0 rounded-full border px-1.5 text-[11px] text-muted-foreground">Split between ledgers</span>
                  <span v-if="tx.status === 'pending'" class="shrink-0 rounded-full border px-1.5 text-[11px] text-muted-foreground">Pending</span>
                  <span v-if="tagOf(tx)" class="shrink-0 rounded-full border px-1.5 text-[11px] text-muted-foreground" :title="TOTALS_TITLE[tagOf(tx)!]">{{ tagOf(tx) }}</span>
                  <LinkBadge :tx="tx" />
                  <Repeat v-if="tx.recurringItemId" class="size-3.5 shrink-0 text-muted-foreground" aria-label="Recurring" />
                </div>
                <!-- All ledgers, a row only looked at: a split payment's shares, each ledger's. -->
                <div v-if="look(tx) && tx.across!.split" class="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                  <span v-for="s in sharesAcross(tx.across!)" :key="s.name" class="whitespace-nowrap">{{ s.name }} <MoneyText :amount="s.minor" :colored="false" /></span>
                  <span v-if="tx.across!.split!.keptMinor < 0" class="text-amber-700 dark:text-amber-400">{{ SHARES_OVER }}</span>
                </div>
                <!-- A split payment: what it gave the other ledgers, under it. The amount only when its given row is folded here, so the totals have it. -->
                <div v-else-if="tx.split?.part === 'payment'" class="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <span class="truncate">{{ sharesFor(tx.split.shares).text }}</span>
                  <MoneyText v-if="folded.under.has(tx.id)" :amount="-sharesFor(tx.split.shares).minor" :colored="false" />
                  <span v-if="tx.split.keptMinor < 0" class="shrink-0 text-amber-700 dark:text-amber-400">{{ SHARES_OVER }}</span>
                </div>
                <!-- Under it: its payee as sent, when it shows as something else. Without an Account or Notes column (a narrow table), those too. -->
                <div
                  v-if="tx.tags.length || sentIn(tx) || (!oneAccount && !shows('account')) || (tx.notes && !shows('notes'))"
                  class="mt-0.5 flex min-w-0 items-center gap-1.5"
                >
                  <span v-if="sentIn(tx)" class="min-w-0 shrink truncate text-xs text-muted-foreground" :title="sentIn(tx)!">{{ sentIn(tx) }}</span>
                  <span v-if="!oneAccount && !shows('account')" class="shrink-0 text-xs text-muted-foreground">{{ sentIn(tx) ? '· ' : '' }}{{ accountIn(tx) }}</span>
                  <span v-for="t in tx.tags" :key="t.id" class="shrink-0 rounded-full border px-1.5 text-[11px] text-muted-foreground">#{{ t.name }}</span>
                  <span v-if="tx.notes && !shows('notes')" class="truncate text-xs text-foreground/80" :title="tx.notes">{{ tx.notes }}</span>
                </div>
              </TableCell>
              <TableCell v-else-if="col === 'notes'" :style="columns.cellStyle(col)" class="max-w-0 truncate text-sm text-muted-foreground" :title="tx.notes ?? undefined">
                {{ tx.notes }}
              </TableCell>
              <TableCell v-else-if="col === 'ledger'" :style="columns.cellStyle(col)" class="max-w-0">
                <span v-if="tx.across" :class="cn('flex min-w-0 items-center gap-1.5', !tx.across.here && 'text-muted-foreground')">
                  <LedgerMark :ledger="ledgerOf(tx.across.ledger.slug)" size="sm" />
                  <span class="truncate">{{ tx.across.ledger.name }}</span>
                </span>
              </TableCell>
              <!-- All ledgers, a row only looked at: its category or transfer there, not changed here. -->
              <TableCell v-else-if="col === 'category' && look(tx)" :style="columns.cellStyle(col)" class="max-w-0">
                <span v-if="tx.across!.transfer" class="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" :title="transferWith(tx, transferAcross(tx.across!).name)">
                  <ArrowLeftRight class="size-3.5 shrink-0" /><span class="truncate">{{ tx.across!.category ?? 'Transfer' }}</span>
                  <LedgerMark v-if="transferAcross(tx.across!).ledger" :ledger="ledgerOf(transferAcross(tx.across!).ledger!.slug)" size="sm" />
                </span>
                <CategoryBadge v-else :category-id="null" :held="categoryAcross(tx.across!)" :adjustment="tx.adjustment" class="max-w-full" />
              </TableCell>
              <!-- Split into categories: changed in the editor the row opens, so picking one here can't undo it by a slip. -->
              <TableCell v-else-if="col === 'category' && tx.parts" :style="columns.cellStyle(col)" class="max-w-0">
                <CategoryParts :parts="tx.parts" />
              </TableCell>
              <TableCell v-else-if="col === 'category' && tx.adjustment" :style="columns.cellStyle(col)" class="max-w-0">
                <CategoryBadge :category-id="null" adjustment class="max-w-full" />
              </TableCell>
              <TableCell v-else-if="col === 'category'" :style="columns.cellStyle(col)" class="max-w-0" @click.stop>
                <span v-if="isTransfer(tx)" class="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" :title="transferWith(tx, transferOf(tx).name)">
                  <ArrowLeftRight class="size-3.5 shrink-0" /><span class="truncate">{{ transferOf(tx).category ?? 'Transfer' }}</span>
                  <!-- Its other side is a record another ledger holds. -->
                  <LedgerMark v-if="transferOf(tx).ledger" :ledger="ledgerOf(transferOf(tx).ledger!.slug)" size="sm" />
                </span>
                <!-- A refund's or payback's is what it pays back's: shown, not changed here. -->
                <CategoryBadge
                  v-else-if="tx.categorySource === 'linked'"
                  :category-id="tx.categoryId"
                  :needs-review="tx.needsReview"
                  :source="tx.categorySource"
                  :bills="billCount(tx)"
                  acceptable
                  class="max-w-full"
                  @accept="accept(tx)"
                />
                <div v-else class="flex items-center gap-1">
                  <CategoryPicker variant="badge" :model-value="shownIn(tx)" :kinds="kindsFor(tx)" :needs-review="tx.needsReview" :hint="tx.transferHint" @update:model-value="(id) => setCategory(tx, id)" />
                  <!-- One that looks like a transfer shows the transfer category suggested for it: accepting links it to an account. -->
                  <Button v-if="tx.needsReview" variant="ghost" size="icon-xs" :aria-label="tx.transferHint ? 'Link to an account' : 'Accept suggested category'" :title="tx.transferHint ? 'Link to an account' : 'Accept suggestion'" @click="accept(tx)">
                    <Check />
                  </Button>
                  <PayeeChoicePopover v-else-if="ui.payeePrompt?.txId === tx.id" />
                </div>
              </TableCell>
              <TableCell v-else-if="col === 'account'" :style="columns.cellStyle(col)" class="max-w-0 truncate text-muted-foreground" :title="into(tx) ? accountIn(tx) : undefined">{{ accountIn(tx) }}</TableCell>
              <TableCell v-else-if="col === 'amount'" :style="columns.cellStyle(col)" class="max-w-0 truncate text-right">
                <!-- A transfer's fee and discount: said when you point at its amount, which a dotted line marks. -->
                <Tooltip v-if="sumsIn(tx).length" :delay-duration="150">
                  <TooltipTrigger as-child>
                    <span class="underline decoration-muted-foreground/60 decoration-dotted underline-offset-4">
                      <MoneyText :amount="amountIn(tx)" :colored="!into(tx)" /><span class="sr-only">, {{ sumsIn(tx).map(feeNote).join(', ') }}</span>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    <div class="grid gap-2">
                      <div v-for="s in sumsIn(tx)" :key="s.id">
                        <p v-if="into(tx)" class="font-medium">{{ accounts.get(s.accountId)?.name }}</p>
                        <TransferSum :tx="s" />
                      </div>
                    </div>
                  </TooltipContent>
                </Tooltip>
                <!-- Both sides of a transfer you entered: what moved, once, in no colour of spending or income. -->
                <MoneyText v-else :amount="amountIn(tx)" :colored="!into(tx)" />
                <div v-if="netAmount(tx) !== null" class="text-xs text-muted-foreground">net {{ formatMoney(netAmount(tx)!, tx.currency, { signed: true }) }}</div>
              </TableCell>
              <TableCell v-else :style="columns.cellStyle(col)" class="max-w-0 truncate text-right text-muted-foreground">
                <MoneyText v-if="balanceOf(tx) !== null" :amount="balanceOf(tx)!" :colored="false" :class="overdrawn(tx) && 'text-negative'" />
              </TableCell>
            </template>
            <TableCell class="p-0" />
          </TableRow>
          </LedgerScope>
        </TableBody>
      </Table>
      <EmptyState v-else-if="list.isSuccess.value" :icon="Receipt" :title="emptyTitle" :description="emptyDescription"><slot name="empty" /></EmptyState>
    </Card>

    <!-- Phone list grouped by day -->
    <div :class="cn('md:hidden', props.day && 'flex min-h-0 flex-col')">
      <label v-if="selecting && selectableItems.length" class="mb-3 flex items-center gap-2 px-4 text-sm font-medium">
        <Checkbox :model-value="allSelected" @update:model-value="(v) => toggleAll(!!v)" />Select all
      </label>
      <!-- No overflow-hidden on a list of days: it would make the card the sticky container for the day headers. -->
      <!-- One day (the phone calendar): the box stays where it is, at most as tall as the space it has, and its rows scroll inside it under the heading. -->
      <Card v-if="items.length" :class="cn('gap-0 py-0', props.day && 'min-h-0 overflow-hidden')">
        <section v-for="(day, i) in days" :key="day.date" :class="props.day && 'flex min-h-0 flex-col'">
          <h2
            :class="[i === 0 && 'rounded-t-xl', props.day ? 'shrink-0' : 'sticky top-[calc(3.5rem+env(safe-area-inset-top))] z-[5]']"
            :style="!props.day && selecting && selected.size ? { top: `calc(3.5rem + env(safe-area-inset-top) + ${barHeight}px)` } : undefined"
            class="flex justify-between border-b bg-muted/90 px-4 py-1.5 text-xs font-medium text-muted-foreground backdrop-blur"
          >
            <span>{{ day.date === 'pending' ? 'Pending' : formatDateLong(day.date) }}</span>
            <MoneyText :amount="day.total" :colored="false" />
          </h2>
          <TransactionList
            :class="props.day && 'min-h-0 overflow-y-auto overscroll-contain'"
            :items="day.items"
            :today="today"
            :faded="kept"
            :show-date="day.date === 'pending'"
            :show-account="!oneAccount"
            :balance-of="balanceOf"
            :under="foldedUnder"
            :selected="selecting ? selected : undefined"
            @toggle="(tx) => toggle(tx.id, !selected.has(tx.id))"
            @open="open"
            @accept="accept"
          />
        </section>
      </Card>
      <p v-else-if="day && list.isSuccess.value && !stale" class="py-6 text-center text-sm text-muted-foreground">{{ emptyTitle }}</p>
      <Card v-else-if="!day && list.isSuccess.value">
        <EmptyState :icon="Receipt" :title="emptyTitle" :description="emptyDescription"><slot name="empty" /></EmptyState>
      </Card>
      <!-- Phone: a page's bar under the list, with the selected rows for what it says of them. -->
      <slot name="footer" :selected="selectedItems" />
    </div>

    <!-- Under one day's box it takes no room while it has nothing to show, so the box ends one gap above the bottom bar. -->
    <div ref="sentinel" :class="cn('flex justify-center py-2', props.day && 'empty:py-0')">
      <Loader2 v-if="list.isFetchingNextPage.value || ((list.isPending.value || stale) && !items.length)" class="size-5 animate-spin text-muted-foreground" />
      <Button v-else-if="list.hasNextPage.value" variant="ghost" size="sm" @click="list.fetchNextPage()">Load more</Button>
    </div>
    <LedgerScope v-if="payback" :key="payback.ledger ?? ''" :slug="payback.ledger">
      <PaybackDialog v-model:open="paybackOpen" :tx="payback.tx" :together="payback.together" :preselect="payback.preselect" @linked="selected = new Set()" />
    </LedgerScope>

    <!-- All ledgers, a row only looked at: a dialog on a computer, a sheet from the bottom on a phone. -->
    <template v-if="allLedgersOf">
      <Dialog v-if="isDesktop" v-model:open="viewOpen">
        <DialogContent v-if="viewing" class="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{{ viewing.name ?? viewing.payeeName }}</DialogTitle>
            <DialogDescription>{{ heldElsewhere(viewing) }}</DialogDescription>
          </DialogHeader>
          <AccountRowDetails :row="viewing" />
        </DialogContent>
      </Dialog>
      <Drawer v-else v-model:open="viewOpen">
        <DrawerContent class="max-h-[92svh]">
          <template v-if="viewing">
            <DrawerHeader class="pb-3 text-left">
              <DrawerTitle>{{ viewing.name ?? viewing.payeeName }}</DrawerTitle>
              <DrawerDescription>{{ heldElsewhere(viewing) }}</DrawerDescription>
            </DrawerHeader>
            <div class="overflow-y-auto px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]">
              <AccountRowDetails :row="viewing" />
            </div>
          </template>
        </DrawerContent>
      </Drawer>
    </template>
  </div>
</template>

<style scoped>
:deep(tr[data-state='selected']) {
  background: var(--muted);
}
</style>
