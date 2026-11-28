<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ChevronDown, ChevronLeft, ChevronRight } from '@lucide/vue'
import { addMonths, formatMonth, formatMonthShort, monthOf, type ISODate, type MonthKey } from '@chipmunk/shared'
import CalendarGrid from '@/components/CalendarGrid.vue'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { WeekStart } from '@/lib/calendar'
import { cn } from '@/lib/utils'

/** Picking a day from a month grid. A day tapped is only picked on OK. */
const props = defineProps<{
  day: ISODate
  today: ISODate
  first?: WeekStart
  /** The last month there is. */
  max: MonthKey
}>()
const emit = defineEmits<{ pick: [day: ISODate] }>()
const open = defineModel<boolean>('open', { required: true })

const draft = ref(props.day)
const month = ref(monthOf(props.day))
/** "days": the month's grid. "months": the 12 months of `year`, to jump to another month or year. */
const view = ref<'days' | 'months'>('days')
const year = ref(Number(month.value.slice(0, 4)))
watch(open, (v) => {
  if (!v) return
  draft.value = props.day
  month.value = monthOf(props.day)
  view.value = 'days'
})

function show(d: ISODate) {
  draft.value = d
  month.value = monthOf(d)
  view.value = 'days'
}
function shift(n: number) {
  const next = addMonths(month.value, n)
  if (next <= props.max) month.value = next
}
function showMonths() {
  year.value = Number(month.value.slice(0, 4))
  view.value = 'months'
}
const months = computed(() => Array.from({ length: 12 }, (_, i) => `${year.value}-${String(i + 1).padStart(2, '0')}`))
function pickMonth(m: MonthKey) {
  month.value = m
  view.value = 'days'
}
function ok() {
  emit('pick', draft.value)
  open.value = false
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="gap-3 p-4 sm:max-w-sm" :show-close-button="false">
      <DialogHeader>
        <DialogTitle>Date</DialogTitle>
        <DialogDescription class="sr-only">Pick a day to show</DialogDescription>
      </DialogHeader>

      <div class="flex items-center justify-between">
        <Button
          variant="ghost"
          size="icon-sm"
          :aria-label="view === 'days' ? 'Previous month' : 'Previous year'"
          @click="view === 'days' ? shift(-1) : year--"
        >
          <ChevronLeft />
        </Button>
        <button
          v-if="view === 'days'"
          type="button"
          class="flex items-center gap-1 rounded-md px-2 py-1 text-sm font-semibold tabular hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          :aria-label="`${formatMonth(month)}. Choose a month or year`"
          @click="showMonths"
        >
          {{ formatMonth(month) }}<ChevronDown class="size-3.5 text-muted-foreground" />
        </button>
        <span v-else class="text-sm font-semibold tabular">{{ year }}</span>
        <Button
          variant="ghost"
          size="icon-sm"
          :aria-label="view === 'days' ? 'Next month' : 'Next year'"
          :disabled="view === 'days' ? month >= max : year >= Number(max.slice(0, 4))"
          @click="view === 'days' ? shift(1) : year++"
        >
          <ChevronRight />
        </Button>
      </div>

      <CalendarGrid v-if="view === 'days'" :month="month" :picked="draft" :today="today" :first="first" :max="max" @pick="show" @swipe="shift" />
      <div v-else class="grid grid-cols-3 gap-1.5" role="grid" :aria-label="`Months of ${year}`">
        <button
          v-for="m in months"
          :key="m"
          type="button"
          :disabled="m > max"
          :aria-current="m === month ? 'date' : undefined"
          :class="
            cn(
              'h-11 rounded-md text-sm transition-colors disabled:pointer-events-none disabled:opacity-35',
              m === month ? 'bg-primary font-medium text-primary-foreground' : 'hover:bg-accent',
            )
          "
          @click="pickMonth(m)"
        >
          {{ formatMonthShort(m) }}
        </button>
      </div>

      <div class="flex items-center gap-2">
        <Button variant="ghost" @click="show(today)">Today</Button>
        <Button variant="outline" class="ml-auto" @click="open = false">Cancel</Button>
        <Button @click="ok">OK</Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
