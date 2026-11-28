<script setup lang="ts">
import { computed, ref, useTemplateRef, watch } from 'vue'
import { ChevronDown, ChevronLeft, ChevronRight } from '@lucide/vue'
import { addMonths, formatMonth, formatMonthShort, monthOf, type ISODate, type MonthKey } from '@chipmunk/shared'
import CalendarGrid from '@/components/CalendarGrid.vue'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useTransactionSpan } from '@/composables/queries'
import { yearsToPick, type WeekStart } from '@/lib/calendar'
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
/** "days": the month's grid. "months": the 12 months of `year`, to jump to another month. "years": the years there are transactions in, to jump to another year. */
const view = ref<'days' | 'months' | 'years'>('days')
const grid = useTemplateRef('grid')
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
const span = useTransactionSpan()
const maxYear = computed(() => Number(props.max.slice(0, 4)))
const years = computed(() => yearsToPick(span.data.value?.first, maxYear.value, year.value))
function pickYear(y: number) {
  year.value = y
  view.value = 'months'
}
function pickMonth(m: MonthKey) {
  month.value = m
  view.value = 'days'
}
const body = useTemplateRef<HTMLElement>('body')
watch(
  [view, year],
  ([v], [was]) => {
    const q = (sel: string) => body.value?.querySelector<HTMLElement>(sel)
    const marked = q('[aria-pressed="true"]') ?? q('[aria-current]') ?? q('button:not(:disabled)')
    // The button that changed the view is gone with the focus on it: focus goes to the marked one of the new view.
    if (v !== was && !(document.activeElement instanceof HTMLButtonElement)) marked?.focus()
    else if (v === 'years') marked?.scrollIntoView({ block: 'nearest' })
  },
  { flush: 'post' },
)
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
          @click="view === 'days' ? grid?.slide(-1) : year--"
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
        <button
          v-else-if="view === 'months'"
          type="button"
          class="flex items-center gap-1 rounded-md px-2 py-1 text-sm font-semibold tabular hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          :aria-label="`${year}. Choose a year`"
          @click="view = 'years'"
        >
          {{ year }}<ChevronDown class="size-3.5 text-muted-foreground" />
        </button>
        <span v-else class="text-sm font-semibold tabular">{{ year }}</span>
        <Button
          variant="ghost"
          size="icon-sm"
          :aria-label="view === 'days' ? 'Next month' : 'Next year'"
          :disabled="view === 'days' ? month >= max : year >= maxYear"
          @click="view === 'days' ? grid?.slide(1) : year++"
        >
          <ChevronRight />
        </Button>
      </div>

      <div ref="body">
        <CalendarGrid v-if="view === 'days'" ref="grid" :month="month" :picked="draft" :today="today" :first="first" :max="max" @pick="show" @swipe="shift" />
        <div v-else-if="view === 'months'" class="grid grid-cols-3 gap-1.5" role="grid" :aria-label="`Months of ${year}`">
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
        <!-- p-1: room for the focus ring inside the scrolling. -->
        <div v-else class="-m-1 grid max-h-64 grid-cols-3 gap-1.5 overflow-y-auto p-1" role="group" aria-label="Years">
          <button
            v-for="y in years"
            :key="y"
            type="button"
            :aria-current="y === year ? 'date' : undefined"
            :class="cn('h-11 rounded-md text-sm tabular transition-colors', y === year ? 'bg-primary font-medium text-primary-foreground' : 'hover:bg-accent')"
            @click="pickYear(y)"
          >
            {{ y }}
          </button>
        </div>
      </div>

      <div class="flex items-center gap-2">
        <Button variant="ghost" @click="show(today)">Today</Button>
        <Button variant="outline" class="ml-auto" @click="open = false">Cancel</Button>
        <Button @click="ok">OK</Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
