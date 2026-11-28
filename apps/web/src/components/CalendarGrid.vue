<script setup lang="ts">
import { computed, useTemplateRef } from 'vue'
import { useSwipe } from '@vueuse/core'
import { formatDateLong, monthOf, type ISODate, type MonthKey } from '@chipmunk/shared'
import { monthWeeks, weekOf, type WeekStart } from '@/lib/calendar'
import { cn } from '@/lib/utils'

/**
 * A month as whole weeks of days to pick from: the days of the months around it are lighter, today
 * is marked and the picked day has a ring. `week` shows only the picked day's week. A swipe left or
 * right asks for the next or previous one (`swipe`, 1 or -1).
 */
const props = defineProps<{
  month: MonthKey
  picked: ISODate
  today: ISODate
  first?: WeekStart
  week?: boolean
  /** Days with a dot under them. */
  dots?: Set<ISODate>
  /** The last month there is: later days can't be picked. */
  max?: MonthKey
}>()
const emit = defineEmits<{ pick: [day: ISODate]; swipe: [by: 1 | -1] }>()

const weeks = computed(() => (props.week ? [weekOf(props.picked, props.first)] : monthWeeks(props.month, props.first)))
const weekdayFmt = new Intl.DateTimeFormat('en-CA', { weekday: 'short', timeZone: 'UTC' })
const weekday = (d: ISODate) => weekdayFmt.format(new Date(`${d}T00:00:00Z`))

const root = useTemplateRef<HTMLElement>('root')
useSwipe(root, {
  threshold: 40,
  onSwipeEnd: (_, direction) => {
    if (direction === 'left') emit('swipe', 1)
    else if (direction === 'right') emit('swipe', -1)
  },
})
</script>

<template>
  <!-- pan-y: the page still scrolls up and down from here, and sideways is the swipe. -->
  <div ref="root" class="touch-pan-y select-none">
    <div class="grid grid-cols-7 pb-1 text-center text-xs text-muted-foreground" aria-hidden="true">
      <span v-for="d in weeks[0]" :key="d">{{ weekday(d) }}</span>
    </div>
    <div v-for="w in weeks" :key="w[0]" class="grid grid-cols-7">
      <button
        v-for="d in w"
        :key="d"
        type="button"
        :disabled="!!max && monthOf(d) > max"
        :aria-label="formatDateLong(d)"
        :aria-pressed="d === picked"
        :aria-current="d === today ? 'date' : undefined"
        class="group grid h-11 place-items-center text-sm tabular focus-visible:outline-none disabled:pointer-events-none disabled:opacity-35"
        @click="emit('pick', d)"
      >
        <span
          :class="
            cn(
              'relative grid size-9 place-items-center rounded-full transition-colors group-focus-visible:ring-3 group-focus-visible:ring-ring/50',
              monthOf(d) !== month && 'text-muted-foreground/60',
              d === today && 'bg-muted font-semibold text-foreground',
              d === picked && 'ring-2 ring-primary',
            )
          "
        >
          {{ Number(d.slice(8)) }}
          <span v-if="dots?.has(d)" class="absolute bottom-1 size-1 rounded-full bg-primary" />
        </span>
      </button>
    </div>
  </div>
</template>
