<script setup lang="ts">
import { ref } from 'vue'
import { Split } from '@lucide/vue'
import type { TransactionPart } from '@chipmunk/shared'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useCategories } from '@/composables/queries'
import { money } from '@/lib/format'
import { cn } from '@/lib/utils'

/**
 * A transaction split into categories, where its category shows: the mark, and its parts in their
 * order when you point at it or tap it, as a transfer's fee is on its amount. `inline` writes them
 * under the mark instead, where a record is looked at by itself. It's changed in the editor, not here.
 */
const props = defineProps<{ parts: TransactionPart[]; class?: string; inline?: boolean }>()
const { byId, colorOf } = useCategories()
const open = ref(false)
const nameOf = (p: TransactionPart) => byId.value.get(p.categoryId ?? -1)?.name ?? 'Uncategorized'
const dotOf = (p: TransactionPart) => ({
  background: colorOf(byId.value.get(p.categoryId ?? -1)) ?? 'transparent',
  border: p.categoryId ? undefined : '1px dashed currentColor',
})
const amountOf = (p: TransactionPart) => money(Math.abs(p.amountMinor))
const PILL = 'inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap'
</script>

<template>
  <span :class="cn('flex min-w-0 flex-col items-start gap-0.5', props.class)">
    <template v-if="inline">
      <span :class="PILL">
        <Split class="size-3 shrink-0 text-muted-foreground" />
        <span class="truncate">Split by category</span>
      </span>
      <span class="flex max-w-full flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
        <template v-for="(p, i) in parts" :key="i">
          <span v-if="i" aria-hidden="true">·</span>
          <span class="inline-flex min-w-0 items-center gap-1 whitespace-nowrap">
            <span class="size-1.5 shrink-0 rounded-full" :style="dotOf(p)" />{{ nameOf(p) }} <span class="tabular">{{ amountOf(p) }}</span>
          </span>
        </template>
      </span>
    </template>
    <Tooltip v-else v-model:open="open" :delay-duration="150" disable-closing-trigger>
      <TooltipTrigger as-child>
        <button
          type="button"
          :class="cn(PILL, 'focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none')"
          :aria-label="`Split by category: ${parts.map((p) => `${nameOf(p)} ${amountOf(p)}`).join(', ')}`"
          @click.stop.prevent="open = !open"
          @keydown.enter.stop
        >
          <Split class="size-3 shrink-0 text-muted-foreground" />
          <span class="truncate underline decoration-muted-foreground/60 decoration-dotted underline-offset-4">Split by category</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">
        <dl class="grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5 tabular">
          <template v-for="(p, i) in parts" :key="i">
            <dt class="flex items-center gap-1.5"><span class="size-1.5 shrink-0 rounded-full" :style="dotOf(p)" />{{ nameOf(p) }}</dt>
            <dd class="text-right">{{ amountOf(p) }}</dd>
          </template>
        </dl>
      </TooltipContent>
    </Tooltip>
  </span>
</template>
