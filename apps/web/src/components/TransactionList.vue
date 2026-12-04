<script setup lang="ts" generic="T extends Transaction & Pick<ListRow, 'across'>">
import { computed } from 'vue'
import { useIsDesktop } from '@/composables/useBreakpoint'
import { foldTransfers } from '@/lib/transfer'
import type { Transaction } from '@chipmunk/shared'
import LedgerScope from '@/components/ledger/LedgerScope.vue'
import TransactionListItem from '@/components/TransactionListItem.vue'
import { foldGiven, type ListRow } from '@/lib/sharing'
import { cn } from '@/lib/utils'

/**
 * Transactions as rows that share one grid, so their columns line up and fit their contents. A wide
 * list has Date · Payee · Category · Account · Amount, each as wide as its longest entry, with the
 * payee taking the rest (and the first to be cut short). In a narrow one, each row shows the
 * category under the payee, and on a phone the account under the amount, and a transfer with both
 * sides listed on one day is one row. On a computer only a transfer you entered is, as in the table. What a split payment gave the other ledgers shows
 * under the payment when both are listed, not as a row of its own. A row of a shared account's All
 * ledgers list says the ledger that holds it before its category, and reads and saves in that ledger.
 */
const props = withDefaults(
  defineProps<{
    items: T[]
    today?: string
    showDate?: boolean
    showAccount?: boolean
    /** The account's balance after each transaction, if the list has one. */
    balanceOf?: (tx: T) => number | null
    /** Rows shown faded: changed so they no longer match the filters, kept until those change. */
    faded?: Set<number>
    /** Split payments whose given row was folded under them before the list got them (its rows are already folded). */
    under?: Set<number>
    /** Phone, select mode: the selected rows. Each row then has a checkbox, and a tap emits `toggle`. */
    selected?: Set<number>
  }>(),
  { showDate: true },
)
const emit = defineEmits<{ open: [Transaction]; accept: [Transaction]; toggle: [Transaction] }>()

const folded = computed(() => foldGiven(props.items))
const isDesktop = useIsDesktop()
/** A transfer's two sides are one row: on a phone when they're on one day, on a computer when you entered it. Not in the phone's select mode, as before. */
const transfers = computed(() => (props.selected ? null : foldTransfers(folded.value.items, isDesktop.value)))
const shown = computed(() => transfers.value?.items ?? folded.value.items)
/** A split payment with its given row folded under it, here or before. */
const givenUnder = (tx: T) => folded.value.under.has(tx.id) || !!props.under?.has(tx.id)

// Written out in full so Tailwind sees each one.
const WIDE: Record<string, string> = {
  'date,account': '@xl:grid-cols-[auto_minmax(8rem,1fr)_auto_auto_auto]',
  date: '@xl:grid-cols-[auto_minmax(8rem,1fr)_auto_auto]',
  account: '@xl:grid-cols-[minmax(8rem,1fr)_auto_auto_auto]',
  '': '@xl:grid-cols-[minmax(8rem,1fr)_auto_auto]',
}
const columns = computed(() => WIDE[[props.showDate && 'date', props.showAccount && 'account'].filter(Boolean).join(',')]!)
</script>

<template>
  <div class="@container">
    <!-- Narrow, each row sizes itself (a long category shouldn't squeeze every payee); wide, they share columns. -->
    <ul :class="cn('grid grid-cols-1 gap-x-3 [&>li:first-child>div]:border-t-0', columns)">
      <LedgerScope v-for="tx in shown" :key="tx.id" :slug="tx.across?.ledger.slug">
      <TransactionListItem
        :tx="tx"
        :today="today"
        :show-date="showDate"
        :show-account="showAccount"
        :balance="balanceOf?.(tx) ?? null"
        :given-under="givenUnder(tx)"
        :into="transfers?.into.get(tx.id)"
        :class="faded?.has(tx.id) && 'opacity-60'"
        :title="faded?.has(tx.id) ? 'It doesn’t match the filters any more. It stays until you change them.' : undefined"
        :selecting="!!selected"
        :selected="selected?.has(tx.id)"
        @open="emit('open', $event)"
        @toggle="emit('toggle', $event)"
        @accept="emit('accept', $event)"
      />
      </LedgerScope>
    </ul>
  </div>
</template>
