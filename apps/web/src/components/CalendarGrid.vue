<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue'
import { usePreferredReducedMotion } from '@vueuse/core'
import { formatDateLong, monthOf, type ISODate, type MonthKey } from '@chipmunk/shared'
import { gridPage, type WeekStart } from '@/lib/calendar'
import { cn } from '@/lib/utils'

/**
 * A month as whole weeks of days to pick from: the days of the months around it are lighter, today
 * is marked and the picked day has a ring. `week` shows only the picked day's week. A drag left or
 * right moves the grid with the finger, the next or previous one beside it. Let go past a quarter of
 * the width, or flicked, it slides there and then asks for it: `swipe` (1 or -1) for a month, `pick`
 * of the same weekday for a week. A day of another month slides there the same way before its `pick`.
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

const weekdayFmt = new Intl.DateTimeFormat('en-CA', { weekday: 'short', timeZone: 'UTC' })
const weekday = (d: ISODate) => weekdayFmt.format(new Date(`${d}T00:00:00Z`))

const still = usePreferredReducedMotion()
const root = useTemplateRef<HTMLElement>('root')
/** How far the grid is from its place, in pixels. */
const x = ref(0)
/** The pages beside are there: during a drag and a slide. */
const beside = ref(false)
const settling = ref(false)
/** Where a slide ends, and the day picked there when a day was tapped. */
const landing = ref<{ by: 1 | -1; day?: ISODate } | null>(null)

const page = (by: -1 | 0 | 1) => gridPage(props.month, props.picked, by, !!props.week, props.first)
const pages = computed(() =>
  (beside.value ? ([-1, 0, 1] as const) : ([0] as const)).map((by) => ({ by, ...page(by), ...(landing.value?.by === by && landing.value.day ? { picked: landing.value.day } : {}) })),
)
const rows = computed(() => page(landing.value?.by ?? 0).weeks.length)
const canGo = (by: 1 | -1) => !props.max || page(by).month <= props.max

function land() {
  const l = landing.value
  if (!l) return reset()
  // The grid stays where it slid to until the parent shows that month or week (the watch below), so nothing flashes.
  if (l.day) emit('pick', l.day)
  else if (props.week) emit('pick', page(l.by).picked!)
  else emit('swipe', l.by)
}
function reset() {
  x.value = 0
  beside.value = settling.value = false
  landing.value = null
}
watch(
  () => [props.month, props.picked, props.week],
  () => {
    // The focused day can be on a page that's taken away: focus then goes to the picked day.
    const focused = root.value?.contains(document.activeElement)
    reset()
    if (focused) void nextTick(() => root.value?.contains(document.activeElement) || root.value?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus())
  },
)
/** Slides to the page beside (0: back into place), or changes at once with reduced motion. */
function settle(by: -1 | 0 | 1, day?: ISODate) {
  landing.value = by ? { by, day } : null
  const to = -by * (root.value?.offsetWidth ?? 0)
  if (still.value === 'reduce' || to === x.value) return land()
  beside.value = settling.value = true
  x.value = to
}
/** To the next or previous month or week, as a finished swipe. */
function slide(by: 1 | -1, day?: ISODate) {
  if (!settling.value && canGo(by)) settle(by, day)
}
defineExpose({ slide })

function pick(d: ISODate) {
  // A pick during a slide would put the grid back and lose the slide.
  if (settling.value) return
  const m = monthOf(d)
  if (props.week || m === props.month) emit('pick', d)
  else slide(m > props.month ? 1 : -1, d)
}

let drag: { id: number; x: number; y: number; t: number; axis?: 'x' | 'y' } | null = null
let dragged = false
function down(e: PointerEvent) {
  dragged = false
  if (settling.value || !e.isPrimary || e.button !== 0) return
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp }
}
function move(e: PointerEvent) {
  if (e.pointerId !== drag?.id) return
  // A mouse let go outside the grid before the drag was taken sends no pointerup here.
  if (!e.buttons && drag.axis !== 'x') return void (drag = null)
  const dx = e.clientX - drag.x
  const dy = e.clientY - drag.y
  if (!drag.axis) {
    // Under 8px it's still a tap. Past it the drag is sideways or up and down for good.
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return
    drag.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y'
    if (drag.axis === 'x') {
      dragged = true
      root.value?.setPointerCapture(e.pointerId)
      beside.value = still.value !== 'reduce'
    }
  }
  // Nothing that way: the grid follows a quarter as far.
  if (beside.value) x.value = canGo(dx < 0 ? 1 : -1) ? dx : dx / 4
}
function up(e: PointerEvent) {
  if (e.pointerId !== drag?.id) return
  const { axis, x: x0, t } = drag
  drag = null
  if (axis !== 'x') return
  const dx = e.type === 'pointercancel' ? 0 : e.clientX - x0
  const by = dx < 0 ? 1 : -1
  const far = Math.abs(dx) > (root.value?.offsetWidth ?? 0) / 4 || (Math.abs(dx) > 30 && e.timeStamp - t < 250)
  settle(far && canGo(by) ? by : 0)
}
/** The click a mouse sends after a drag picks nothing (`detail` is 0 for a click from the keyboard). */
function click(e: MouseEvent) {
  if (dragged && e.detail) e.stopPropagation()
}
</script>

<template>
  <!-- pan-y: the page still scrolls up and down from here, and sideways is the drag. -->
  <div ref="root" class="touch-pan-y select-none" @pointerdown="down" @pointermove="move" @pointerup="up" @pointercancel="up" @click.capture="click">
    <div class="grid grid-cols-7 pb-1 text-center text-xs text-muted-foreground" aria-hidden="true">
      <span v-for="d in pages[0]!.weeks[0]" :key="d">{{ weekday(d) }}</span>
    </div>
    <!-- A row is 2.75rem (h-11). The height follows the page a slide ends on. -->
    <div :class="cn('overflow-hidden', settling && 'transition-[height] duration-200 ease-out')" :style="{ height: `${rows * 2.75}rem` }">
      <div
        :class="cn('relative', settling && 'transition-transform duration-200 ease-out')"
        :style="{ transform: `translateX(${x}px)` }"
        @transitionend.self="land"
      >
        <!-- The pages beside are for show: not read out, and no focus goes there. -->
        <div
          v-for="p in pages"
          :key="p.weeks[0]![0]"
          :class="p.by ? 'absolute top-0 w-full' : undefined"
          :style="p.by ? { left: `${p.by * 100}%` } : undefined"
          :aria-hidden="p.by ? true : undefined"
          :inert="p.by !== 0"
        >
          <div v-for="w in p.weeks" :key="w[0]" class="grid grid-cols-7">
            <button
              v-for="d in w"
              :key="d"
              type="button"
              :disabled="!!max && monthOf(d) > max"
              :aria-label="formatDateLong(d)"
              :aria-pressed="d === p.picked"
              :aria-current="d === today ? 'date' : undefined"
              class="group grid h-11 place-items-center text-sm tabular focus-visible:outline-none disabled:pointer-events-none disabled:opacity-35"
              @click="pick(d)"
            >
              <span
                :class="
                  cn(
                    'relative grid size-9 place-items-center rounded-full transition-colors group-focus-visible:ring-3 group-focus-visible:ring-ring/50',
                    monthOf(d) !== p.month && 'text-muted-foreground/60',
                    d === today && 'bg-muted font-semibold text-foreground',
                    d === p.picked && 'ring-2 ring-primary',
                  )
                "
              >
                {{ Number(d.slice(8)) }}
                <span v-if="dots?.has(d)" class="absolute bottom-1 size-1 rounded-full bg-primary" />
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
