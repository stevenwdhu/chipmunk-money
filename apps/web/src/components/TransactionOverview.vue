<script setup lang="ts">
import { computed, ref } from 'vue'
import { toast } from 'vue-sonner'
import { ArrowRightFromLine, Loader2, Pencil, Trash2 } from '@lucide/vue'
import { formatDateLong, formatMoney, TRANSFER_PAYEE, type Transaction } from '@chipmunk/shared'
import CategoryBadge from '@/components/CategoryBadge.vue'
import CategoryParts from '@/components/CategoryParts.vue'
import MoneyText from '@/components/MoneyText.vue'
import PaybackDialog from '@/components/PaybackDialog.vue'
import RefundPicker from '@/components/RefundPicker.vue'
import MoveToMenu from '@/components/sharing/MoveToMenu.vue'
import TransactionLinks from '@/components/TransactionLinks.vue'
import TransferSum from '@/components/TransferSum.vue'
import { Button } from '@/components/ui/button'
import { useAccounts, useCategories, useInvalidateAll, useLedgers, useShownCategory, useTransaction, useTransactionMutations, useTransferAccountName } from '@/composables/queries'
import { useCheckPending } from '@/composables/useCheckPending'
import { errorMessage } from '@/lib/api'
import { canCheckPending } from '@/lib/bankAccounts'
import { currentLedger, useLedger } from '@/lib/ledger'
import { billCount, couldBePaidBack, couldBeRefund, linkedAcross } from '@/lib/links'
import { payeeOf, titleOf } from '@/lib/payee'
import { MOVE_SPLIT, SHARES_OVER, splitHeading, splitLock, splitTitle } from '@/lib/sharing'
import { deleteWords, feeLines, isTransfer, totalsTag, TOTALS_TITLE } from '@/lib/transfer'
import { useUiStore } from '@/stores/ui'

/**
 * A transaction to look at, in the phone's Drawer: what it is and what it's linked to, with the few
 * things done most from a phone. Everything else is in the form, behind Edit.
 */
const props = defineProps<{ transaction: Transaction }>()
const emit = defineEmits<{ done: [] }>()

const ui = useUiStore()
// The ledger of this copy, which a late callback keeps when the drawer has moved on to another.
const here = useLedger()
const m = useTransactionMutations()
const invalidateAll = useInvalidateAll()
const { byId: accounts } = useAccounts()
const shownCategory = useShownCategory()
const { current: ledger } = useLedgers()

// As it is now: the copy the list had, until it's read again after each change (an accept, a link, a save elsewhere).
const live = useTransaction(() => props.transaction.id)
const tx = computed(() => (live.data.value?.id === props.transaction.id ? live.data.value : props.transaction))
const { byId: categories } = useCategories()
const totals = computed(() => totalsTag(tx.value, (id) => categories.value.get(id)))

const title = computed(() => splitTitle(tx.value) ?? titleOf(tx.value))
/** Its payee as sent, when it shows as something else. */
const sent = computed(() => {
  const t = tx.value
  const payee = t.payee === TRANSFER_PAYEE ? payeeOf(t) : t.payee
  return payee !== title.value ? payee : null
})
const when = computed(() => {
  const time = tx.value.datetime?.slice(11, 16)
  const at = time ? new Date(`${tx.value.date}T${time}`).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' }) : null
  return [formatDateLong(tx.value.date), at].filter(Boolean).join(', ')
})
const badge = computed(() => ({
  categoryId: shownCategory(tx.value),
  needsReview: tx.value.needsReview,
  source: tx.value.categorySource,
  confidence: tx.value.categoryConfidence,
  transfer: isTransfer(tx.value),
  hint: tx.value.transferHint,
  bills: billCount(tx.value),
  acceptable: true,
  txId: tx.value.id,
}))
const split = computed(() => tx.value.split)
const ledgerName = computed(() => ledger.value?.name ?? 'this ledger')

// A transfer with another account: From, then To, each with what leaves or reaches it.
const pair = useTransaction(
  () => tx.value.transferPairId,
  () => tx.value.transferLedger?.slug,
)
const otherName = useTransferAccountName(() => !!tx.value.transferLedger)
const sides = computed(() => {
  const t = tx.value
  if (!isTransfer(t)) return null
  const other = pair.data.value?.id === t.transferPairId ? pair.data.value : undefined
  const name = (id: number | null | undefined) => accounts.value.get(id ?? -1)?.name ?? 'Another account'
  const own = { account: name(t.accountId), tx: t as Transaction | undefined, waiting: false }
  // The other side in another ledger: its account with that ledger, "Joint · Family".
  const there = { account: t.transferOutside ? 'An account not in Chipmunk' : t.transferLedger ? (otherName(t) ?? 'Another account') : name(other?.accountId ?? t.transferAccountId), tx: other, waiting: t.transferWaiting }
  return (t.amountMinor < 0 ? [own, there] : [there, own]).map((s, i) => ({ ...s, label: i ? 'To' : 'From' }))
})

/** As the form tells them apart: a transfer (it has another account) is neither money in to refund something nor a bill to pay back. */
const kind = computed(() => (isTransfer(tx.value) ? 'transfer' : tx.value.amountMinor > 0 ? 'income' : 'expense'))
const canBeRefund = computed(() => kind.value === 'income' && couldBeRefund(tx.value))
const canBePaidBack = computed(() => kind.value === 'expense' && couldBePaidBack(tx.value))
const paybackOpen = ref(false)

async function accept() {
  if (tx.value.transferHint) return ui.openEdit(tx.value, true)
  try {
    const saved = await m.accept.mutateAsync({ id: tx.value.id })
    ui.askAboutPayee(saved, saved.categoryId, true, here() === currentLedger.value ? null : here())
  } catch (err) {
    toast.error(errorMessage(err))
  }
}

/** "It's not a transfer", for a record the app marked as looking like one: it counts again, and gets what your history says. */
async function notATransfer() {
  try {
    const saved = await m.update.mutateAsync({ id: tx.value.id, transferHint: false })
    toast.success('Not a transfer', { description: saved.categoryId ? 'It counts again, with a category from your history.' : 'It counts again. Pick a category for it.' })
  } catch (err) {
    toast.error(errorMessage(err))
  }
}

const { check, checking } = useCheckPending()
async function checkPending() {
  const { id } = tx.value
  const found = await check(id)
  // Gone from this ledger: removed, or posted and sent to another ledger. A sync can take a while, so not when another is open by now.
  if (found && props.transaction.id === id && (found.outcome === 'removed' || live.isError.value)) emit('done')
}

/** Delete says what goes: both records of a transfer whose other side the app added, else this one. */
const deletes = computed(() => deleteWords(tx.value))
async function remove() {
  const { id } = tx.value
  const { done } = deletes.value
  // Its other side, or a record it's linked with, is another ledger's: that ledger's numbers change too.
  const across = !!tx.value.transferLedger || linkedAcross(tx.value)
  try {
    await m.remove.mutateAsync(id)
    if (across) void invalidateAll()
    toast(done, { action: { label: 'Undo', onClick: () => m.restore.mutate(id) } })
    emit('done')
  } catch (err) {
    toast.error(errorMessage(err))
  }
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="grid gap-1">
      <div class="flex items-start justify-between gap-3">
        <!-- A balance adjustment: the sheet's title says what it is, so only a name of its own is said here. -->
        <h3 v-if="!tx.adjustment || tx.name" class="min-w-0 text-lg leading-snug font-semibold break-words">{{ title }}</h3>
        <MoneyText :amount="tx.amountMinor" class="ml-auto text-xl font-semibold" />
      </div>
      <p v-if="sent && !tx.adjustment" class="text-sm break-words text-muted-foreground">{{ sent }}</p>
      <div v-if="tx.status === 'pending' || totals" class="flex flex-wrap items-center gap-1.5">
        <span v-if="tx.status === 'pending'" class="rounded-full border px-1.5 text-[11px] text-muted-foreground">Pending</span>
        <Button v-if="canCheckPending(tx, accounts.get(tx.accountId))" type="button" variant="ghost" size="xs" :disabled="checking" @click="checkPending">
          <Loader2 v-if="checking" class="animate-spin" />Check with the bank
        </Button>
        <span v-if="totals" class="rounded-full border px-1.5 text-[11px] text-muted-foreground" :title="TOTALS_TITLE[totals]">{{ totals }}</span>
      </div>
    </div>

    <!-- The app marked it as half of a transfer: no category and left out of totals until it's decided, as in the form. -->
    <div v-if="tx.transferHint" class="grid gap-2 rounded-md border bg-muted/30 px-3 py-2 text-sm">
      <p class="font-medium">Looks like a transfer</p>
      <p class="text-xs text-muted-foreground">It isn’t counted until you decide. Link it to the account on its other side, pick a category, or say it’s not a transfer.</p>
      <div class="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" :disabled="!!split" @click="ui.openEdit(tx, true)">Link to an account</Button>
        <Button type="button" variant="ghost" size="sm" :disabled="m.update.isPending.value" @click="notATransfer">It’s not a transfer</Button>
      </div>
    </div>

    <TransactionLinks :tx="tx" />
    <!-- Part of a payment split between ledgers: what it is, and what that keeps as it is. -->
    <div v-if="split" class="grid gap-1 rounded-md border bg-muted/30 px-3 py-2 text-sm">
      <p class="font-medium">{{ splitHeading(split, ledgerName) }}</p>
      <p v-if="split.part === 'payment' && split.keptMinor < 0" class="text-amber-700 dark:text-amber-400">{{ SHARES_OVER }}.</p>
      <p class="text-xs text-muted-foreground">{{ splitLock(split, ledgerName) }}</p>
    </div>

    <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2.5 text-sm [&>dt]:text-muted-foreground">
      <template v-if="sides">
        <template v-for="s in sides" :key="s.label">
          <dt>{{ s.label }}</dt>
          <dd class="grid gap-1">
            <div class="flex items-baseline justify-between gap-3">
              <span class="min-w-0 break-words">{{ s.account }}</span>
              <span v-if="s.tx" class="font-medium tabular">{{ formatMoney(Math.abs(s.tx.amountMinor), s.tx.currency) }}</span>
            </div>
            <TransferSum v-if="s.tx && feeLines(s.tx)" :tx="s.tx" class="justify-self-end text-xs text-muted-foreground" />
            <p v-if="s.waiting" class="text-xs text-muted-foreground">Waiting for the other side</p>
          </dd>
        </template>
      </template>
      <!-- A transfer says its category only while it's a suggestion to accept. -->
      <template v-if="(!sides || tx.needsReview) && !tx.adjustment">
        <dt>Category</dt>
        <dd>
          <CategoryParts v-if="tx.parts" :parts="tx.parts" inline />
          <CategoryBadge v-else v-bind="badge" class="max-w-full" @accept="accept" />
        </dd>
      </template>
      <template v-if="!sides">
        <dt>Account</dt>
        <dd class="break-words">{{ accounts.get(tx.accountId)?.name }}</dd>
      </template>
      <dt>Date</dt>
      <dd>{{ when }}</dd>
      <template v-if="tx.tags.length">
        <dt>Tags</dt>
        <dd class="flex flex-wrap gap-1">
          <span v-for="t in tx.tags" :key="t.id" class="rounded-full border px-1.5 text-[11px] text-muted-foreground">#{{ t.name }}</span>
        </dd>
      </template>
      <template v-if="tx.notes">
        <dt>Notes</dt>
        <dd class="break-words whitespace-pre-line">{{ tx.notes }}</dd>
      </template>
    </dl>

    <div v-if="canBeRefund || canBePaidBack" class="flex flex-wrap gap-2">
      <RefundPicker v-if="canBeRefund" :tx="tx">
        <Button type="button" variant="outline" size="sm">Mark as refund</Button>
      </RefundPicker>
      <Button v-if="canBeRefund || canBePaidBack" type="button" variant="outline" size="sm" @click="paybackOpen = true">
        {{ canBeRefund ? 'Payback for bills you paid' : 'Paid back by others' }}
      </Button>
    </div>
    <PaybackDialog v-model:open="paybackOpen" :tx="tx" />

    <div class="flex flex-col-reverse gap-2 pt-1">
      <Button
        type="button"
        variant="ghost"
        class="text-destructive hover:text-destructive"
        :disabled="!!split || m.remove.isPending.value"
        :title="split ? splitLock(split, ledgerName) : undefined"
        @click="remove"
      >
        <Trash2 />{{ deletes.button }}
      </Button>
      <!-- On a shared account: to another ledger that has it. Nothing shows on any other account. -->
      <MoveToMenu v-slot="{ busy }" :ids="[tx.id]" :ledgers="accounts.get(tx.accountId)?.sharing?.ledgers ?? []" align="center" :blocked="split ? MOVE_SPLIT : null" @moved="emit('done')">
        <Button type="button" variant="outline" :disabled="busy"><ArrowRightFromLine />Move to…</Button>
      </MoveToMenu>
      <Button type="button" @click="ui.openEdit(tx)"><Pencil />Edit</Button>
    </div>
  </div>
</template>
