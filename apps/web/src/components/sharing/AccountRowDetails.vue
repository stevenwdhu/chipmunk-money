<script setup lang="ts">
import { computed } from 'vue'
import { ArrowLeftRight, ArrowRightFromLine } from '@lucide/vue'
import { formatDateLong, type Account, type AccountTransaction, type MoveResult } from '@chipmunk/shared'
import CategoryBadge from '@/components/CategoryBadge.vue'
import LedgerMark from '@/components/ledger/LedgerMark.vue'
import MoneyText from '@/components/MoneyText.vue'
import { Button } from '@/components/ui/button'
import { useLedgers } from '@/composables/queries'
import { categoryAcross, MOVE_SPLIT, transferAcross } from '@/lib/sharing'
import { transferWith } from '@/lib/transfer'
import MoveToMenu from './MoveToMenu.vue'

/**
 * A shared account's transaction that another ledger holds, read-only: what it is, and Move to…,
 * which moves it out of the ledger that holds it (here, to edit it).
 */
const props = defineProps<{ account: Account; row: AccountTransaction }>()
const emit = defineEmits<{ moved: [MoveResult] }>()
const title = computed(() => props.row.name ?? props.row.payeeName)
const ledgers = useLedgers()
const otherSide = computed(() => transferAcross(props.row))
const there = computed(() => ledgers.all.value.find((l) => l.slug === otherSide.value.ledger?.slug))
</script>

<template>
  <div class="grid gap-4">
    <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
      <dt class="text-muted-foreground">Amount</dt>
      <dd><MoneyText :amount="row.amountMinor" class="font-medium" /></dd>
      <dt class="text-muted-foreground">Date</dt>
      <dd>{{ formatDateLong(row.date) }}<template v-if="row.status === 'pending'"> · pending</template></dd>
      <template v-if="title !== row.payee">
        <dt class="text-muted-foreground">Payee</dt>
        <dd class="break-words">{{ row.payee }}</dd>
      </template>
      <dt class="text-muted-foreground">Ledger</dt>
      <dd>{{ row.ledger.name }}</dd>
      <dt class="text-muted-foreground">Category</dt>
      <dd class="min-w-0"><CategoryBadge :category-id="null" :held="categoryAcross(row)" :transfer="!!row.transfer" class="max-w-full" /></dd>
      <template v-if="row.transfer">
        <dt class="text-muted-foreground">Transfer</dt>
        <dd class="flex min-w-0 items-center gap-1.5">
          <ArrowLeftRight class="size-3.5 shrink-0 text-muted-foreground" />
          <span class="truncate">{{ transferWith(row, otherSide.name) }}</span>
          <LedgerMark v-if="otherSide.ledger" :ledger="there" size="sm" />
        </dd>
      </template>
      <template v-if="row.tags.length">
        <dt class="text-muted-foreground">Tags</dt>
        <dd class="flex flex-wrap gap-1">
          <span v-for="t in row.tags" :key="t" class="rounded-full border px-1.5 text-[11px] text-muted-foreground">#{{ t }}</span>
        </dd>
      </template>
      <template v-if="row.split">
        <dt class="text-muted-foreground">Split</dt>
        <dd>
          <span v-for="s in row.split.shares" :key="s.ledger.slug" class="block">{{ s.ledger.name }} <MoneyText :amount="s.amountMinor" :colored="false" /></span>
          <span class="block">{{ row.ledger.name }} keeps <MoneyText :amount="row.split.keptMinor" :colored="false" /></span>
        </dd>
      </template>
      <template v-if="row.notes">
        <dt class="text-muted-foreground">Notes</dt>
        <dd class="break-words whitespace-pre-line">{{ row.notes }}</dd>
      </template>
    </dl>
    <MoveToMenu v-slot="{ busy }" :ids="[row.id]" :ledgers="account.sharing?.ledgers ?? []" :from="row.ledger.slug" :blocked="row.split ? MOVE_SPLIT : null" @moved="emit('moved', $event)">
      <Button type="button" variant="outline" class="justify-self-start" :disabled="busy"><ArrowRightFromLine />Move to…</Button>
    </MoveToMenu>
  </div>
</template>
