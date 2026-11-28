<script setup lang="ts">
import type { Transaction } from '@chipmunk/shared'
import { feeLines } from '@/lib/transfer'

/** A transfer side's small sum, for a tooltip on its amount: the amount, its fee and discount, and the total. */
defineProps<{ tx: Pick<Transaction, 'amountMinor' | 'transferFeeMinor' | 'transferDiscountMinor' | 'currency'> }>()
</script>

<template>
  <dl class="grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5 tabular">
    <template v-for="l in feeLines(tx)" :key="l.label">
      <dt :class="l.label === 'Total' && 'mt-0.5 border-t border-current/30 pt-1 font-medium'">{{ l.label }}</dt>
      <dd :class="['text-right', l.label === 'Total' && 'mt-0.5 border-t border-current/30 pt-1 font-medium']">{{ l.text }}</dd>
    </template>
  </dl>
</template>
