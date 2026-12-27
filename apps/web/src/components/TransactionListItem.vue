<script setup lang="ts">
import { computed, ref } from 'vue'
import { Repeat } from '@lucide/vue'
import { toast } from 'vue-sonner'
import { formatMoney, TRANSFER_PAYEE, type Transaction } from '@chipmunk/shared'
import CategoryBadge from '@/components/CategoryBadge.vue'
import CategoryParts from '@/components/CategoryParts.vue'
import LedgerMark from '@/components/ledger/LedgerMark.vue'
import LinkBadge from '@/components/LinkBadge.vue'
import { billCount, netAmount } from '@/lib/links'
import { sentPayeeUnder, titleOf } from '@/lib/payee'
import { feeLines, feeNote, isTransfer, NOT_SELECTABLE, OUTSIDE_NAME, selectable, totalsTag, TOTALS_TITLE, transferAmount } from '@/lib/transfer'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import TransferSum from '@/components/TransferSum.vue'
import { categoryAcross, heldElsewhere, lookOnly, sharesAcross, sharesFor, SHARES_OVER, splitTitle, transferAcross, type ListRow } from '@/lib/sharing'
import MoneyText from '@/components/MoneyText.vue'
import { Checkbox } from '@/components/ui/checkbox'
import { useAccounts, useCategories, useLedgers, useShownCategory, useTransferAccountName } from '@/composables/queries'
import { shortDate } from '@/lib/format'
import { useUiStore } from '@/stores/ui'

// Absent boolean props are cast to false by Vue, so showDate needs an explicit default.
const props = withDefaults(
  defineProps<{
    /** With `across`, a row of a shared account's All ledgers list: it says its ledger (the LedgerScope it's in), and one an archived ledger holds is only looked at. */
    tx: Transaction & Pick<ListRow, 'across'>
    today?: string
    showAccount?: boolean
    showDate?: boolean
    /** The account's balance after this transaction, as its statement shows it. */
    balance?: number | null
    /** A split payment whose given row is folded under it: what it gave shows as an amount too. */
    givenUnder?: boolean
    /** The side that receives, when this row stands for both sides of a transfer. */
    into?: Transaction
    /** Phone, select mode: a checkbox by the title, and a tap selects the row instead of opening it. */
    selecting?: boolean
    selected?: boolean
  }>(),
  { showDate: true, balance: null },
)
/** The amount's small sum is showing (a tap opens it, where there's no pointer to hover with). */
const sumOpen = ref(false)
const emit = defineEmits<{ open: [Transaction]; accept: [Transaction]; toggle: [Transaction] }>()
// A touch screen has no hover for the disabled checkbox's title, so a tap says why.
const tap = () =>
  !props.selecting ? emit('open', props.tx) : canSelect.value ? emit('toggle', props.tx) : toast(notSelectable.value, { id: 'not-selectable' })

const { byId: accounts } = useAccounts()
/** The categories of the ledger that holds it (the LedgerScope it's in), for its totals tag. */
const { byId: categories } = useCategories()
const totals = computed(() => totalsTag(props.tx, (id) => categories.value.get(id)))
const shownCategory = useShownCategory()
const ledgers = useLedgers()
/** All ledgers: the row as that list has it, and the ledger that holds it. */
const across = computed(() => props.tx.across)
const holder = computed(() => ledgers.all.value.find((l) => l.slug === across.value?.ledger.slug))
/** All ledgers, a row only looked at: shown as the list has it, not changed here. */
const elsewhere = computed(() => (lookOnly(across.value, ledgers.active.value.map((l) => l.slug)) ? across.value : undefined))
const notSelectable = computed(() => (elsewhere.value ? heldElsewhere(elsewhere.value) : NOT_SELECTABLE))
const canSelect = computed(() => !elsewhere.value && selectable(props.tx))
const otherSide = computed(() => (elsewhere.value?.transfer ? transferAcross(elsewhere.value) : null))
// A transfer whose other side another ledger holds says that account and its ledger, "Joint · Family".
const otherName = useTransferAccountName(() => !!props.tx.transferLedger)
const there = computed(() => ledgers.all.value.find((l) => l.slug === (props.tx.transferLedger ?? otherSide.value?.ledger)?.slug))
const ui = useUiStore()
/** Open in the editor panel beside the list. */
const open = computed(() => ui.editorOpen && ui.editing?.id === props.tx.id)
const account = computed(() => accounts.value.get(props.tx.accountId))
/** One row for a transfer: its name, the amount that moved, and the sums of the sides with a fee or discount. */
const title = computed(() => (props.into ? (props.tx.name ?? props.into.name ?? 'Transfer') : (splitTitle(props.tx) ?? titleOf(props.tx))))
const amount = computed(() =>
  props.into ? transferAmount(-props.tx.amountMinor, false, props.tx.transferFeeMinor, props.tx.transferDiscountMinor) : props.tx.amountMinor,
)
const sums = computed(() => [props.tx, ...(props.into ? [props.into] : [])].filter((t) => feeLines(t)))
// The app's own payee would repeat the accounts the row already says.
const sent = computed(() => (props.into && props.tx.payee === TRANSFER_PAYEE ? null : sentPayeeUnder(props.tx)))
const date = computed(() => shortDate(props.tx.date, props.today))
const badge = computed(() => ({
  categoryId: shownCategory(props.tx),
  held: elsewhere.value && categoryAcross(elsewhere.value),
  needsReview: props.tx.needsReview,
  source: props.tx.categorySource,
  confidence: props.tx.categoryConfidence,
  transfer: isTransfer(props.tx) || !!elsewhere.value?.transfer,
  hint: props.tx.transferHint,
  bills: billCount(props.tx),
  acceptable: !elsewhere.value,
  // Looked at in the phone's overview: the ✓ there asks about its payee, not the one under the Drawer.
  txId: ui.viewing && open.value ? undefined : props.tx.id,
}))
/** Date and account, under the payee while a computer's row is too narrow for their own columns. */
const meta = computed(() => {
  const parts: string[] = []
  if (props.showDate) parts.push(date.value)
  if (props.showAccount && account.value) parts.push(account.value.name)
  return parts.join(' · ')
})
</script>

<template>
  <!-- A row of TransactionList's grid: its cells line up with every other row's. -->
  <li class="contents">
    <div
      role="button"
      tabindex="0"
      :data-tx-id="tx.id"
      :class="[
        'grid grid-cols-[minmax(7rem,1fr)_auto] items-start gap-x-3 border-t px-4 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none md:px-6 @xl:col-span-full @xl:grid-cols-subgrid',
        open && !elsewhere && 'bg-muted shadow-[inset_3px_0_0_var(--primary)]',
      ]"
      :aria-pressed="selecting ? selected : undefined"
      :aria-disabled="selecting && !canSelect ? true : undefined"
      @click="tap"
      @keydown.enter.prevent="tap"
    >
      <span v-if="showDate" class="hidden pt-px text-sm whitespace-nowrap text-muted-foreground tabular @xl:block">{{ date }}</span>
      <div class="min-w-0">
        <!-- Its name, or what you call its payee, or its payee as sent (then that, small, under it). -->
        <div class="flex items-center gap-1.5">
          <!-- The row is the button: the checkbox only shows its state. -->
          <Checkbox v-if="selecting && canSelect" :model-value="selected" tabindex="-1" aria-hidden="true" class="pointer-events-none" />
          <Checkbox v-else-if="selecting" disabled :model-value="false" :title="notSelectable" :aria-label="notSelectable" />
          <!-- A split row says what it is: whose payment it's a share of, or who its shares are for. -->
          <span :class="['truncate text-sm font-medium', tx.split?.part === 'given' && 'text-muted-foreground']">{{ title }}</span>
          <span v-if="tx.split?.part === 'payment'" class="shrink-0 rounded-full border px-1.5 text-[11px] text-muted-foreground">Split between ledgers</span>
          <span v-if="tx.status === 'pending'" class="shrink-0 rounded-full border px-1.5 text-[11px] text-muted-foreground">Pending</span>
          <span v-if="totals" class="shrink-0 rounded-full border px-1.5 text-[11px] text-muted-foreground" :title="TOTALS_TITLE[totals]">{{ totals }}</span>
          <LinkBadge :tx="tx" />
          <Repeat v-if="tx.recurringItemId" class="size-3 shrink-0 text-muted-foreground" aria-label="Recurring" />
        </div>
        <!-- All ledgers, a row only looked at: a split payment's shares, each ledger's. -->
        <div v-if="elsewhere?.split" class="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          <span v-for="s in sharesAcross(elsewhere)" :key="s.name" class="whitespace-nowrap">{{ s.name }} <MoneyText :amount="s.minor" :colored="false" /></span>
          <span v-if="elsewhere.split.keptMinor < 0" class="text-amber-700 dark:text-amber-400">{{ SHARES_OVER }}</span>
        </div>
        <!-- A split payment: what it gave the other ledgers, under it. The amount only when its given row is folded here, so the totals have it. -->
        <div v-else-if="tx.split?.part === 'payment'" class="flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
          <span class="truncate">{{ sharesFor(tx.split.shares).text }}</span>
          <MoneyText v-if="givenUnder" :amount="-sharesFor(tx.split.shares).minor" :colored="false" />
          <span v-if="tx.split.keptMinor < 0" class="text-amber-700 dark:text-amber-400">{{ SHARES_OVER }}</span>
        </div>
        <div v-if="sent" class="truncate text-xs text-muted-foreground max-md:hidden">{{ sent }}</div>
        <!-- While the list is too narrow for their own columns: the category (All ledgers: after the ledger that holds it), then date and account. -->
        <div v-if="tx.transferLedger || otherSide?.ledger || tx.transferOutside" class="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <LedgerMark v-if="!tx.transferOutside" :ledger="there" size="sm" />
          <span class="truncate">{{ tx.amountMinor < 0 ? 'To' : 'From' }} {{ otherSide ? otherSide.name : tx.transferOutside ? OUTSIDE_NAME : otherName(tx) }}</span>
        </div>
        <div v-if="into" class="mt-1 truncate text-xs text-muted-foreground">{{ account?.name }} → {{ accounts.get(into.accountId)?.name }}</div>
        <template v-else>
          <div v-if="across" class="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground @xl:hidden">
            <LedgerMark :ledger="holder" size="sm" />
            <span class="truncate">{{ across.ledger.name }}</span>
          </div>
          <CategoryParts v-if="tx.parts" :parts="tx.parts" class="mt-1 @xl:hidden" />
          <CategoryBadge v-else-if="!tx.adjustment" v-bind="badge" class="mt-1 max-w-full @xl:hidden" @accept="emit('accept', tx)" />
        </template>
        <div v-if="meta" class="mt-1 truncate text-xs text-muted-foreground max-md:hidden @xl:hidden">{{ meta }}</div>
        <!-- Phone: the payee as sent comes after the category, and the account is under the amount. -->
        <div v-if="sent" class="mt-1 truncate text-xs text-muted-foreground md:hidden">{{ sent }}</div>
        <div v-if="showDate" class="mt-1 text-xs text-muted-foreground md:hidden @xl:hidden">{{ date }}</div>
        <p v-if="tx.notes" class="mt-1 line-clamp-2 max-md:line-clamp-1 text-xs break-words whitespace-pre-line text-foreground/80">{{ tx.notes }}</p>
        <div v-if="tx.tags.length" class="mt-1 flex flex-wrap gap-1">
          <span v-for="t in tx.tags" :key="t.id" class="rounded-full border px-1.5 text-[11px] text-muted-foreground">#{{ t.name }}</span>
        </div>
      </div>
      <!-- The category, with a button to accept a suggested one. -->
      <!-- All ledgers: the ledger that holds it, then its category. -->
      <span v-if="across" class="hidden min-w-0 items-center gap-1.5 text-sm text-muted-foreground @xl:flex">
        <LedgerMark :ledger="holder" size="sm" />
        <span class="truncate">{{ across.ledger.name }}</span>
        <CategoryParts v-if="tx.parts" :parts="tx.parts" />
        <CategoryBadge v-else-if="!tx.adjustment" v-bind="badge" class="min-w-0" @accept="emit('accept', tx)" />
      </span>
      <CategoryParts v-else-if="tx.parts" :parts="tx.parts" class="hidden @xl:flex" />
      <!-- A balance adjustment has no category: its payee says what it is, once. The empty cell keeps the grid's columns. -->
      <span v-else-if="tx.adjustment" class="hidden @xl:block" />
      <CategoryBadge v-else v-bind="badge" class="hidden @xl:inline-flex" @accept="emit('accept', tx)" />
      <span v-if="showAccount" class="hidden pt-px text-sm whitespace-nowrap text-muted-foreground @xl:block">{{ account?.name }}</span>
      <div class="flex min-w-0 flex-col items-end gap-1">
        <!-- A transfer's fee and discount: a small sum when you point at its amount or tap it, which a dotted line marks. -->
        <Tooltip v-if="sums.length" v-model:open="sumOpen" :delay-duration="150" disable-closing-trigger>
          <TooltipTrigger as-child>
            <button
              type="button"
              class="flex rounded-sm underline decoration-muted-foreground/60 decoration-dotted underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
              :aria-label="`${formatMoney(amount, tx.currency)}, ${sums.map(feeNote).join(', ')}`"
              @click.stop.prevent="sumOpen = !sumOpen"
              @keydown.enter.stop
            >
              <MoneyText :amount="amount" :colored="!into" class="text-sm font-medium whitespace-nowrap" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="top">
            <div class="grid gap-2">
              <div v-for="s in sums" :key="s.id">
                <p v-if="into" class="font-medium">{{ accounts.get(s.accountId)?.name }}</p>
                <TransferSum :tx="s" />
              </div>
            </div>
          </TooltipContent>
        </Tooltip>
        <MoneyText v-else :amount="amount" :colored="!into" class="text-sm font-medium whitespace-nowrap" />
        <span v-if="into" class="rounded-full border px-1.5 text-[11px] text-muted-foreground @xl:hidden">Transfer</span>
        <span v-else-if="showAccount && account" class="max-w-32 truncate rounded-full border px-1.5 text-[11px] text-muted-foreground md:hidden @xl:hidden">{{ account.name }}</span>
        <span v-if="netAmount(tx) !== null" class="text-xs whitespace-nowrap text-muted-foreground">net {{ formatMoney(netAmount(tx)!, tx.currency, { signed: true }) }}</span>
        <MoneyText v-if="balance !== null" :amount="balance" :colored="false" class="text-xs whitespace-nowrap text-muted-foreground" />
      </div>
    </div>
  </li>
</template>
