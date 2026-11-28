<script setup lang="ts">
import { computed, ref, useTemplateRef, watch, type ComponentPublicInstance } from 'vue'
import { RouterLink, useRouter, type RouteLocationRaw } from 'vue-router'
import { useSwipe } from '@vueuse/core'
import { ChartColumn, ChevronDown, ChevronLeft, CircleQuestionMark, EyeOff, ListFilter, Plus, Save, Search, X } from '@lucide/vue'
import {
  addMonths,
  barToFilter,
  filterToParam,
  formatDateShort,
  formatMonth,
  formatMonthShort,
  isEmptyFilter,
  isISODate,
  monthOf,
  monthRange,
  parseFixedRange,
  removeAt,
  withSide,
  type FilterSide,
  type ReportFilter,
  type ReportRange,
} from '@chipmunk/shared'
import CalendarGrid from '@/components/CalendarGrid.vue'
import DatePickerDialog from '@/components/DatePickerDialog.vue'
import FilterChips from '@/components/filters/FilterChips.vue'
import FilterPanel from '@/components/filters/FilterPanel.vue'
import InfoTip from '@/components/InfoTip.vue'
import MoneyText from '@/components/MoneyText.vue'
import PageHeader from '@/components/layout/PageHeader.vue'
import MonthSwitcher from '@/components/MonthSwitcher.vue'
import PeriodSummary from '@/components/PeriodSummary.vue'
import SaveFilterAsReportDialog from '@/components/SaveFilterAsReportDialog.vue'
import TransactionFilterBar from '@/components/TransactionFilterBar.vue'
import TransactionTable from '@/components/TransactionTable.vue'
import TransactionTotals from '@/components/TransactionTotals.vue'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  useCustomReport,
  usePeriodSummary,
  useSettings,
  useTransactionDays,
  useTransactions,
  useTransactionSpan,
  type TransactionFilters,
} from '@/composables/queries'
import { useIsDesktop } from '@/composables/useBreakpoint'
import { useFilterNames } from '@/composables/useFilterNames'
import { useTransactionFilters } from '@/composables/useTransactionFilters'
import { useSelectedMonth, useToday } from '@/composables/useToday'
import { monthWeeks } from '@/lib/calendar'
import { byCategory } from '@/lib/parts'
import { addRecent, parseRecent, quickRanges } from '@/lib/search'
import { cn } from '@/lib/utils'
import { useUiStore } from '@/stores/ui'

const ui = useUiStore()
const router = useRouter()
const { month, current } = useSelectedMonth()
const today = useToday()
const isDesktop = useIsDesktop()
const f = useTransactionFilters()
/** What "Clear" keeps: the period, and the phone calendar's day. */
const keep = ['month', 'period', 'from', 'to', 'day']

/** Dates from Reports (`from`/`to`), in place of the month. */
const dates = computed(() => {
  const valid = (k: string) => {
    const v = f.q(k)
    return v && isISODate(v) ? v : undefined
  }
  const from = valid('from')
  const to = valid('to')
  return from || to ? { from, to } : null
})
// A phone searches all dates, so search text alone is all time there.
const allTime = computed(() => !dates.value && (f.q('period') === 'all' || (!isDesktop.value && !!f.q('q'))))
// Dates or all time go back to a month at a time, and a month goes to all time.
function togglePeriod() {
  if (dates.value || allTime.value) f.setQuery({ from: undefined, to: undefined, period: undefined })
  else f.setQuery({ period: 'all', month: undefined })
}
const period = computed<{ from?: string; to?: string }>(() => dates.value ?? (allTime.value ? {} : monthRange(month.value)))

/**
 * Phone: a month calendar with one picked day's list, while the page goes by month and nothing is
 * searched for. Search text, dates or all time give the search screen: every match, across all dates
 * or its dates.
 */
const calendar = computed(() => !isDesktop.value && !dates.value && !allTime.value)
const searching = computed(() => !isDesktop.value && !calendar.value)
const settings = useSettings()
const weekStart = computed(() => settings.data.value?.firstDayOfWeek ?? 0)
const barFilters = computed<TransactionFilters>(() => ({ accountId: f.accountId.value ?? undefined, ...f.filters.value }))
// The days with a dot: the grid's days and the months beside it, which a swipe slides in. On the
// search screen, every day with a match, for its footer.
const days = useTransactionDays(
  () => {
    if (!calendar.value) return { ...period.value, ...barFilters.value }
    const from = monthWeeks(addMonths(month.value, -1), weekStart.value)[0]![0]
    return { ...barFilters.value, from, to: monthWeeks(addMonths(month.value, 1), weekStart.value).at(-1)![6] }
  },
  { enabled: () => !isDesktop.value },
)
const dots = computed(() => new Set(days.data.value?.days.map((d) => d.date)))
/** The picked day (`?day=`). With none in this month: today, else the month's latest day with transactions, else its 1st. */
const day = computed(() => {
  const d = f.q('day')
  if (d && isISODate(d) && monthOf(d) === month.value) return d
  if (monthOf(today.value) === month.value) return today.value
  const { from, to } = monthRange(month.value)
  return days.data.value?.days.filter((x) => x.date >= from && x.date <= to).at(-1)?.date ?? from
})
const monthParam = (m: string) => (m === current.value ? undefined : m)
function pickDay(d: string) {
  f.setQuery({ day: d, month: monthParam(monthOf(d)) })
}
// Folded to the picked day's week, so more rows fit. This device remembers.
const FOLDED = 'st-calendar-folded'
function readFolded() {
  try {
    return localStorage.getItem(FOLDED) === '1'
  } catch {
    return false
  }
}
const folded = ref(readFolded())
watch(folded, (v) => {
  try {
    localStorage.setItem(FOLDED, v ? '1' : '0')
  } catch {
    // Private mode etc.: it's folded until the page reloads.
  }
})
useSwipe(useTemplateRef<HTMLElement>('handle'), {
  threshold: 10,
  onSwipeEnd: (_, direction) => {
    if (direction === 'up') folded.value = true
    else if (direction === 'down') folded.value = false
  },
})
/** The next or previous month, with no day picked in it yet (folded, the grid picks a day of the week beside). Nothing after this month. */
function swipe(by: 1 | -1) {
  const next = addMonths(month.value, by)
  if (next <= current.value) f.setQuery({ month: monthParam(next), day: undefined })
}
const dateOpen = ref(false)

// Phone: Filter in the header opens the filters, and Search the search screen, over all dates.
const filterOpen = ref(false)
const selecting = ref(false)
const searchField = useTemplateRef<ComponentPublicInstance>('searchField')
/** The Search button was tapped: the field takes the focus once the screen is there. */
let focusSearch = false
function openSearch() {
  filterOpen.value = false
  focusSearch = true
  f.setQuery({ period: 'all' })
}
watch(
  searchField,
  (field) => {
    if (field && focusSearch) field.$el.focus()
    focusSearch = false
  },
  { flush: 'post' },
)
/** Back to the calendar, the filters as they are. */
function closeSearch() {
  f.search.value = ''
  selecting.value = false
  filterOpen.value = false
  f.setQuery({ q: undefined, from: undefined, to: undefined, period: undefined })
}
// Search text from a link: all time is in the URL too, so emptying the field doesn't leave the search screen.
watch(
  () => searching.value && !dates.value && f.q('period') !== 'all',
  (loose) => loose && f.setQuery({ period: 'all' }),
  { immediate: true },
)
watch(searching, (on) => {
  if (!on) selecting.value = false
})

// Recent searches, on this device. One is added when the field is left or Enter is pressed, not at each letter.
const RECENT = 'st-recent-searches'
function readRecent() {
  try {
    return parseRecent(localStorage.getItem(RECENT))
  } catch {
    return []
  }
}
const recent = ref(readRecent())
function setRecent(next: string[]) {
  recent.value = next
  try {
    localStorage.setItem(RECENT, JSON.stringify(next))
  } catch {
    // Private mode etc.: they last until the page reloads.
  }
}
const searchFocused = ref(false)
const showRecent = computed(() => searchFocused.value && !f.search.value && recent.value.length > 0)
function runRecent(text: string) {
  f.search.value = text
  setRecent(addRecent(recent.value, text))
  searchField.value?.$el.blur()
}

// The search filter's dates. All time stays in the URL under them, so taking them off stays on the search screen.
const ranges = computed(() => quickRanges(today.value))
function setDates(from?: string, to?: string) {
  f.setQuery({ from: from || undefined, to: to || undefined, period: 'all' })
}
/** What the footer says of every match: how many, and their total as the day headings add up to. */
const matches = computed(() => {
  const all = days.data.value?.days ?? []
  return { count: all.reduce((n, d) => n + d.count, 0), total: all.reduce((n, d) => n + d.totalMinor, 0) }
})
/** A selection's total, as a day's heading adds its rows up: a transfer's sides don't count. */
const sumOf = (rows: Array<{ amountMinor: number; transferPairId: number | null }>) => rows.reduce((n, t) => (t.transferPairId ? n : n + t.amountMinor), 0)
/** The filters that are on, the search text aside. */
const filterCount = computed(() => f.activeCount.value - (f.q('q') ? 1 : 0) + (f.accountId.value !== null ? 1 : 0) + (searching.value && dates.value ? 1 : 0))

const filters = computed<TransactionFilters>(() => ({
  ...(calendar.value ? { from: day.value, to: day.value } : period.value),
  ...barFilters.value,
}))
const list = useTransactions(filters, 100, { keep: true })
const items = computed(() => list.data.value?.pages.flatMap((p) => p.items) ?? [])

const withYear = (d: string) => `${formatDateShort(d)}, ${d.slice(0, 4)}`
/** "Nov 1, 2025 – Oct 31, 2026", with the year once when both dates are in it. */
function datesLabel(from?: string, to?: string) {
  if (from && to) {
    if (from === to) return withYear(from)
    return `${from.slice(0, 4) === to.slice(0, 4) ? formatDateShort(from) : withYear(from)} – ${withYear(to)}`
  }
  return from ? `From ${withYear(from)}` : `Until ${withYear(to!)}`
}
/** "Nov 2025 – Oct 2026" when the dates are whole months, as Reports says it. */
function monthsLabel(from?: string, to?: string) {
  if (!from || !to || !from.endsWith('-01') || monthRange(to.slice(0, 7)).to !== to) return null
  const name = (d: string) => `${formatMonthShort(d.slice(0, 7))} ${d.slice(0, 4)}`
  return name(from) === name(to) ? name(from) : `${name(from)} – ${name(to)}`
}
const periodLabel = computed(() =>
  dates.value ? datesLabel(dates.value.from, dates.value.to) : allTime.value ? 'All time' : formatMonth(month.value),
)
/** The period in fewer words: whole months as months. Null for all time. */
const periodSpan = computed(() => {
  const d = dates.value
  if (!d) return allTime.value ? null : formatMonth(month.value)
  return monthsLabel(d.from, d.to) ?? datesLabel(d.from, d.to)
})

const filtered = computed(() => f.activeCount.value > 0 || f.accountId.value !== null)
const emptyTitle = computed(() =>
  f.filteredOut.value
    ? 'Nothing is filtered out here.'
    : filtered.value
      ? 'Nothing matches these filters.'
      : `No transactions in ${periodLabel.value}.`,
)

/** What Save as report saves: the report's filter with the bar's on top. */
const toSave = computed(() => barToFilter(f.bar.value, f.reportFilter.value))

// The report's filter as chips (from a report, ones that are gone by the names it kept), and the way
// back to it.
const report = useCustomReport(f.reportId)
const names = useFilterNames(() => [f.reportFilter.value, toSave.value.filter], () => report.data.value?.spec.names)
// One that's gone (deleted, or in another ledger) has no way back.
const fromReport = computed(() => (f.reportId.value !== null && !report.isError.value ? f.reportId.value : null))
/** These dates as Reports' months ("2025-11..2026-10"), for Everything opened from here. */
const rangeParam = computed(() => {
  const d = dates.value
  if (!d?.from || !d.to) return undefined
  const range = `${d.from.slice(0, 7)}..${d.to.slice(0, 7)}`
  return parseFixedRange(range) ? range : undefined
})
const back = computed<{ label: string; to: RouteLocationRaw } | null>(() => {
  if (fromReport.value !== null) {
    return {
      label: `Back to ${report.data.value?.name ?? 'the report'}`,
      to: { name: 'reports', params: { reportId: String(fromReport.value) } },
    }
  }
  if (!f.reportFilter.value) return null
  return {
    label: 'Edit in Reports',
    to: {
      name: 'reports',
      params: { reportId: '' },
      query: { filter: filterToParam(f.reportFilter.value), range: rangeParam.value },
    },
  }
})
// The report you came from (Everything too) is the page before: back to it as you left it, its range,
// unsaved changes and all.
function goBack(e: MouseEvent, navigate: (e?: MouseEvent) => unknown) {
  const before: unknown = window.history.state?.back
  const cameFrom = typeof before === 'string' && before.split(/[?#]/)[0] === router.resolve(back.value!.to).path
  if (!cameFrom || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return navigate(e)
  e.preventDefault()
  router.back()
}

const sideLabel = computed(() => (f.side.value === 'income' ? 'Income only' : f.side.value === 'spending' ? 'Spending only' : null))
const bannerText = computed(() => {
  const by = (fromReport.value !== null && report.data.value?.name) || 'this filter'
  return periodSpan.value ? `Filtered out by ${by}, ${periodSpan.value}` : `Filtered out by ${by}`
})

const entriesTip = 'This counts transactions. A transfer between two accounts on the same day is listed as one row, so there can be more entries than rows'
const rowsTip = 'Rows show their own date and amount, so they can differ a little from the report. A payback counts on its bill’s date there'

type ChipAt = { side: FilterSide; kind: 'only' | 'rule' | 'picked' | 'keep'; index: number }

// The filter panel, as on Reports: it edits the filter in the URL, and the list follows each edit.
const panelOpen = ref(false)
const panelAt = ref<ChipAt | null>(null)
function openPanel(at?: ChipAt) {
  panelAt.value = at ?? null
  panelOpen.value = true
}
// Phone search: the builder is a sheet of its own, so the filter's sheet closes for it.
function moreFilters() {
  filterOpen.value = false
  openPanel()
}
/** The report's filter, or an empty one to start from. */
const filter = computed<ReportFilter>(() => f.reportFilter.value ?? { v: 1 })
// Its figures (what's counted, and what each rule filters out) are the period's and the bar's, as the
// list shows them, fetched while it's open. Edits still go to the report's filter only.
const apiFilter = computed(() => filterToParam(toSave.value.filter))
const panelSummary = usePeriodSummary(() => ({ ...period.value, filter: apiFilter.value }), { enabled: panelOpen })
const span = useTransactionSpan()
/** The period for "Pick purchases": all time (or an open end) goes as far as there are transactions. */
const panelRange = computed(() => ({
  from: period.value.from ?? span.data.value?.first ?? today.value,
  to: period.value.to ?? span.data.value?.last ?? today.value,
}))

const saveOpen = ref(false)
/** The months shown, as a report's fixed months: none for all time, or dates that can't be. */
const saveRange = computed<ReportRange | null>(() => {
  if (allTime.value) return null
  return dates.value ? ((rangeParam.value as ReportRange | undefined) ?? null) : `${month.value}..${month.value}`
})

function removeChip(at: ChipAt) {
  f.setReportFilter(
    withSide(f.reportFilter.value, at.side, (s) => {
      if (at.kind === 'only') return { ...s, only: removeAt(s.only, at.index) }
      if (at.kind === 'rule') return { ...s, filterOut: removeAt(s.filterOut, at.index) }
      return at.kind === 'picked' ? { ...s, picked: [] } : { ...s, keep: [] }
    }),
  )
}

// The summary covers the whole period, whatever the filters; its categories filter the list.
const summaryTitle = computed(() => (periodSpan.value ? `${periodSpan.value} summary` : 'All-time summary'))
// A category in the summary: in or out of the ones filtered by.
function filterByCategory(id: number | 'none') {
  const now = f.categoryIds.value
  f.categoryIds.value = now.includes(id) ? now.filter((c) => c !== id) : [...now, id]
}
function filterByLabel(id: number | 'none') {
  f.setQuery({ labelId: f.labelId.value === id ? undefined : String(id) })
}
</script>

<template>
  <!-- Phone calendar: the page fills the screen above the bottom bar (3.125rem tall) and doesn't scroll. The day's list scrolls in what the header and the calendar leave. -->
  <div :data-fills-screen="calendar || undefined" :class="calendar && 'flex h-[calc(100dvh-3.125rem-env(safe-area-inset-bottom))] flex-col'">
    <!-- Phone, the search screen: a screen of its own, so its header has the way back and no menu. -->
    <header
      v-if="searching"
      class="sticky top-0 z-20 flex min-h-14 items-center gap-2 border-b bg-background/95 px-3 pt-safe backdrop-blur supports-[backdrop-filter]:bg-background/80"
    >
      <Button variant="ghost" size="icon-sm" class="-ml-2" aria-label="Close search" @click="closeSearch"><X /></Button>
      <div class="min-w-0">
        <h1 class="truncate text-base font-semibold">Search</h1>
        <p v-if="dates" class="truncate text-xs text-muted-foreground">{{ periodLabel }}</p>
      </div>
      <div class="ml-auto flex items-center gap-1">
        <Button variant="ghost" size="sm" @click="selecting = !selecting">{{ selecting ? 'Cancel' : 'Select' }}</Button>
        <Button variant="ghost" size="icon-sm" class="relative" :aria-label="filterCount ? `Filter, ${filterCount} on` : 'Filter'" @click="filterOpen = true">
          <ListFilter />
          <span v-if="filterCount" class="absolute top-0.5 right-0.5 size-2 rounded-full bg-primary" aria-hidden="true" />
        </Button>
      </div>
    </header>
    <PageHeader v-else title="Transactions" :subtitle="calendar ? undefined : periodLabel">
      <!-- Phone calendar: the picked date is the title, and opens the date picker. -->
      <template v-if="calendar" #title>
        <h1 class="min-w-0">
          <button
            type="button"
            class="flex max-w-full items-center gap-1 rounded-md py-1 text-base font-semibold tabular focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
            :aria-label="`${withYear(day)}. Choose a date`"
            @click="dateOpen = true"
          >
            <span class="truncate">{{ withYear(day) }}</span><ChevronDown class="size-4 shrink-0 text-muted-foreground" />
          </button>
        </h1>
      </template>
      <template #actions>
        <MonthSwitcher v-if="isDesktop && !dates && !allTime" />
        <template v-if="!isDesktop">
          <Button variant="ghost" size="icon-sm" aria-label="Search" @click="openSearch"><Search /></Button>
          <Button variant="ghost" size="icon-sm" class="relative" :aria-label="filterCount ? `Filter, ${filterCount} on` : 'Filter'" :aria-expanded="filterOpen" @click="filterOpen = !filterOpen">
            <ListFilter />
            <span v-if="filterCount" class="absolute top-0.5 right-0.5 size-2 rounded-full bg-primary" aria-hidden="true" />
          </Button>
        </template>
        <Button variant="ghost" size="sm" class="hidden md:inline-flex" @click="togglePeriod">{{ dates || allTime ? 'By month' : 'All time' }}</Button>
        <Button class="ml-1 hidden md:inline-flex" @click="ui.openAdd({ accountId: f.accountId.value ?? undefined })"><Plus />Add</Button>
      </template>
    </PageHeader>

    <!-- Its own scrolling is for a screen too short for the filters, the calendar and a few rows together. -->
    <main :class="cn('flex flex-col gap-3 p-3 md:gap-4 md:p-6', calendar && 'min-h-0 flex-1 overflow-y-auto pb-0')">
      <RouterLink v-if="back" v-slot="{ href, navigate }" :to="back.to" custom>
        <a
          :href="href"
          class="-my-1 -ml-1 inline-flex max-w-full min-h-9 items-center gap-1 self-start rounded-md px-1 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          @click="goBack($event, navigate)"
        >
          <ChevronLeft v-if="fromReport !== null" class="size-4 shrink-0" /><ChartColumn v-else class="size-4 shrink-0" />
          <span class="truncate">{{ back.label }}</span>
        </a>
      </RouterLink>

      <Alert v-if="f.filteredOut.value">
        <EyeOff />
        <AlertTitle class="line-clamp-none">{{ bannerText }}</AlertTitle>
        <AlertDescription>
          <Button variant="link" size="sm" class="h-8 px-0" @click="f.setQuery({ filteredOut: undefined })">Show what’s counted</Button>
        </AlertDescription>
      </Alert>

      <!-- The search screen's field. It can stay empty: the list is then everything the filters let through. -->
      <div v-if="searching" class="relative">
        <Search class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref="searchField"
          v-model="f.search.value"
          type="search"
          enterkeyhint="search"
          placeholder="Search payee, notes or amount"
          class="pl-8"
          aria-label="Search"
          @focus="searchFocused = true"
          @blur="searchFocused = false"
          @change="setRecent(addRecent(recent, f.search.value))"
          @keydown.enter="searchField?.$el.blur()"
        />
      </div>
      <!-- While the empty field has the focus: the recent searches, in place of the results. -->
      <!-- mousedown.prevent: a tap here leaves the focus in the field, so the list is still there for the click. -->
      <Card v-if="showRecent" class="gap-0 py-1" @mousedown.prevent>
        <div class="flex items-center justify-between py-1 pr-2 pl-4">
          <h2 class="text-xs font-medium text-muted-foreground">Recent searches</h2>
          <Button variant="ghost" size="sm" @click="setRecent([])">Clear all</Button>
        </div>
        <ul>
          <li v-for="r in recent" :key="r" class="flex items-center border-t">
            <button type="button" class="min-h-11 min-w-0 flex-1 truncate px-4 text-left text-sm focus-visible:bg-muted/50 focus-visible:outline-none" @click="runRecent(r)">{{ r }}</button>
            <Button variant="ghost" size="icon-sm" class="mr-2 text-muted-foreground" :aria-label="`Remove ${r}`" @click="setRecent(recent.filter((x) => x !== r))"><X /></Button>
          </li>
        </ul>
      </Card>
      <TransactionFilterBar v-if="isDesktop || (calendar && filterOpen)" :filters="f" show-account :keep="keep" :no-search="!isDesktop" />

      <!-- The report's filter as chips, to edit in the filter panel, and saving it all as a report. On a phone, with the filters or when there are some. -->
      <div v-if="isDesktop || (calendar && filterOpen) || sideLabel || f.reportFilter.value || !isEmptyFilter(toSave.filter)" class="flex flex-wrap items-center gap-2">
        <!-- Styled like FilterChips' chips. -->
        <span v-if="sideLabel" class="inline-flex h-8 items-center gap-1 rounded-full border border-foreground/25 bg-background pl-3 text-sm">
          {{ sideLabel }}
          <button
            type="button"
            class="relative mr-0.5 grid size-7 shrink-0 place-items-center rounded-full text-muted-foreground after:absolute after:-inset-2 hover:bg-foreground/10 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:after:inset-0"
            :aria-label="`Remove ${sideLabel}`"
            @click="f.setQuery({ side: undefined })"
          >
            <X class="size-3.5" />
          </button>
        </span>
        <!-- The tip and Save as report follow the last chip, instead of wrapping onto a line of their own. -->
        <FilterChips :filter="filter" :names="names" @open="openPanel" @remove="removeChip">
          <InfoTip v-if="f.reportFilter.value || sideLabel" :text="rowsTip" />
          <Button
            v-if="!isEmptyFilter(toSave.filter)"
            variant="ghost"
            size="sm"
            class="relative after:absolute after:inset-x-0 after:-inset-y-1.5 md:after:inset-y-0"
            @click="saveOpen = true"
          >
            <Save />Save as report
          </Button>
        </FilterChips>
      </div>

      <!-- Phone: the month, or the picked day's week when folded by the handle under it. -->
      <Card v-if="calendar" class="shrink-0 gap-0 px-2 pt-3 pb-0">
        <CalendarGrid :month="month" :picked="day" :today="today" :first="weekStart" :week="folded" :dots="dots" :max="current" @pick="pickDay" @swipe="swipe" />
        <!-- touch-none: a swipe on the handle folds the calendar instead of scrolling. Its tap target reaches past it, into the gap under the card. -->
        <!-- -mt-2: it sits in the empty foot of the last row, so the bar is as far from that row's dots as from the box's edge. -->
        <button
          ref="handle"
          type="button"
          class="relative -mt-2 flex h-4 w-full touch-none items-center justify-center rounded-b-xl after:absolute after:inset-x-0 after:top-0 after:-bottom-3 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          :aria-label="folded ? 'Show the month' : 'Show one week'"
          :aria-expanded="!folded"
          @click="folded = !folded"
        >
          <span class="h-0.5 w-8 rounded-full bg-muted-foreground/40" />
        </button>
      </Card>

      <TransactionTotals
        v-if="isDesktop"
        :items="items"
        :more="list.hasNextPage.value"
        :single-account="f.accountId.value !== null"
        :category-ids="f.categoryIds.value"
        :label-id="f.labelId.value"
        :whole="byCategory(f.reportFilter.value, 'spending') || byCategory(f.reportFilter.value, 'income')"
      />

      <div v-show="!showRecent" :class="cn('grid grid-cols-1 items-start gap-3 md:gap-4 xl:grid-cols-[minmax(0,1fr)_17rem]', calendar && 'flex min-h-48 flex-1 flex-col items-stretch')">
        <!-- Phone calendar: the day's box takes what height is left and no more, and its rows scroll inside it (TransactionTable, with `day`). -->
        <div :class="cn('flex min-w-0 flex-col gap-3 md:gap-4', calendar && 'min-h-0 flex-1')">
          <!-- A narrower computer screen: the summary sits above the list, folded. -->
          <PeriodSummary
            v-if="isDesktop"
            class="xl:hidden"
            collapsible
            :title="summaryTitle"
            v-bind="period"
            :active-categories="f.categoryIds.value"
            :active-label="f.labelId.value"
            @filter="filterByCategory"
            @label="filterByLabel"
          />
          <TransactionTable :list="list" :day="calendar ? day : undefined" :selecting="searching && selecting" :empty-title="calendar ? 'Nothing on this day' : emptyTitle">
            <template #empty>
              <Button v-if="filtered" variant="outline" size="sm" @click="f.clear(keep)">Clear filters</Button>
              <Button v-else size="sm" @click="ui.openAdd()"><Plus />Add transaction</Button>
            </template>
            <!-- The search screen's bar, where the bottom bar is on other screens: every match, or the selected ones. -->
            <template v-if="searching" #footer="{ selected }">
              <div class="fixed inset-x-0 bottom-0 z-40 flex min-h-13 items-center justify-between gap-3 border-t bg-background px-4 pb-safe text-sm">
                <template v-if="selecting">
                  <span class="font-medium">{{ selected.length }} selected</span>
                  <MoneyText :amount="sumOf(selected)" class="font-medium" />
                </template>
                <template v-else-if="days.data.value">
                  <span class="flex items-center gap-1.5 text-muted-foreground">
                    {{ matches.count }} {{ matches.count === 1 ? 'entry' : 'entries' }}
                    <InfoTip :text="entriesTip" :icon="CircleQuestionMark" />
                  </span>
                  <MoneyText :amount="matches.total" class="font-medium" />
                </template>
              </div>
            </template>
          </TransactionTable>
        </div>

        <PeriodSummary
          class="sticky top-20 hidden max-h-[calc(100svh-6rem)] overflow-y-auto xl:flex"
          :title="summaryTitle"
          v-bind="period"
          :active-categories="f.categoryIds.value"
          :active-label="f.labelId.value"
          @filter="filterByCategory"
          @label="filterByLabel"
        />
      </div>
    </main>
  </div>

  <FilterPanel
    v-model:open="panelOpen"
    :filter="filter"
    :names="names"
    :filtered-out="panelSummary.data.value?.filteredOut ?? null"
    :at="panelAt"
    :range="panelRange"
    :api-filter="apiFilter"
    :counted="{ spendingMinor: panelSummary.data.value?.spentMinor ?? 0, incomeMinor: panelSummary.data.value?.incomeMinor ?? 0 }"
    @change="(next: ReportFilter) => f.setReportFilter(next)"
  />
  <!-- The search screen's filter: its dates, then the filters the calendar has. -->
  <Drawer v-if="searching" v-model:open="filterOpen">
    <DrawerContent class="max-h-[92svh]">
      <DrawerHeader class="pb-3 text-left">
        <DrawerTitle>Filter</DrawerTitle>
        <DrawerDescription class="sr-only">The dates, account, category and label to search in</DrawerDescription>
      </DrawerHeader>
      <div class="flex flex-col gap-4 overflow-y-auto px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]">
        <div class="flex flex-wrap gap-2">
          <Button
            v-for="r in ranges"
            :key="r.label"
            :variant="r.from === dates?.from && r.to === dates?.to ? 'secondary' : 'outline'"
            size="sm"
            class="rounded-full"
            :aria-pressed="r.from === dates?.from && r.to === dates?.to"
            @click="setDates(r.from, r.to)"
          >
            {{ r.label }}
          </Button>
        </div>
        <div class="grid grid-cols-2 gap-2">
          <div class="grid gap-1.5">
            <Label for="search-from">From</Label>
            <Input id="search-from" type="date" :model-value="dates?.from ?? ''" :max="dates?.to" @update:model-value="(v) => setDates(String(v), dates?.to)" />
          </div>
          <div class="grid gap-1.5">
            <Label for="search-to">To</Label>
            <Input id="search-to" type="date" :model-value="dates?.to ?? ''" :min="dates?.from" @update:model-value="(v) => setDates(dates?.from, String(v))" />
          </div>
        </div>
        <TransactionFilterBar :filters="f" show-account :keep="[...keep, 'q']" no-search />
        <div class="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" @click="moreFilters"><Plus />More filters</Button>
          <Button size="sm" class="ml-auto" @click="filterOpen = false">Done</Button>
        </div>
      </div>
    </DrawerContent>
  </Drawer>
  <DatePickerDialog v-if="calendar" v-model:open="dateOpen" :day="day" :today="today" :first="weekStart" :max="current" @pick="pickDay" />
  <SaveFilterAsReportDialog v-model:open="saveOpen" :filter="toSave.filter" :names="names" :range="saveRange" :left-out="toSave.leftOut" />
</template>
