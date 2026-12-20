<script setup lang="ts">
import { computed, onBeforeUnmount, useTemplateRef, watch } from 'vue'
import { useEventListener } from '@vueuse/core'
import { X } from '@lucide/vue'
import LedgerMark from '@/components/ledger/LedgerMark.vue'
import LedgerScope from '@/components/ledger/LedgerScope.vue'
import { Button } from '@/components/ui/button'
import { useLedgers } from '@/composables/queries'
import { useUiStore } from '@/stores/ui'
import { editorDescription } from '@/lib/transfer'
import TransactionForm from './TransactionForm.vue'
import UnsavedChangesDialog from './UnsavedChangesDialog.vue'

/**
 * The transaction editor on a computer: a panel over the right side of the page, not a dialog. The
 * page stays where it is under a faint veil, and clicking it closes the panel. What the editor opens
 * (a payback, what the bank sent) is then the only dialog on screen. With unsaved changes, closing
 * asks first. While it's open only the panel scrolls: the page is held still.
 */
const ui = useUiStore()
const form = useTemplateRef<InstanceType<typeof TransactionForm>>('form')
const title = computed(() => (ui.editing?.adjustment ? 'Balance adjustment' : ui.editing ? 'Edit transaction' : 'Add transaction'))
const description = computed(() => editorDescription(ui.editing))
/** The ledger that holds it, when it isn't the one on screen (a row of a shared account's All ledgers list). */
const { all: ledgers } = useLedgers()
const heldIn = computed(() => (ui.editingLedger ? ledgers.value.find((l) => l.slug === ui.editingLedger) : undefined))

// The page is held still on the root element: dialogs lock the body (and turn its pointer events off,
// which this panel can't have), so neither undoes the other. The scrollbar's room stays, so nothing shifts.
function holdPage(hold: boolean) {
  const root = document.documentElement.style
  root.overflow = hold ? 'hidden' : ''
  root.scrollbarGutter = hold ? 'stable' : ''
}
watch(() => ui.editorOpen, holdPage, { immediate: true })
onBeforeUnmount(() => holdPage(false))

// Escape closes it, unless a dialog, popover or menu over it takes the key (looked at before they
// handle it and close, hence the capture).
useEventListener(
  document,
  'keydown',
  (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !ui.editorOpen || document.querySelector('[role="dialog"][data-state="open"], [role="menu"], [role="listbox"]')) return
    ui.requestClose()
  },
  { capture: true },
)
</script>

<template>
  <!-- A faint veil over the rest: clicking it closes the panel. -->
  <div
    aria-hidden="true"
    :class="[
      'fixed inset-0 z-35 bg-background/40 transition-opacity duration-200 ease-out',
      ui.editorOpen ? 'opacity-100' : 'pointer-events-none opacity-0',
    ]"
    @click="ui.requestClose()"
  />
  <aside
    :aria-label="title"
    :inert="!ui.editorOpen"
    :class="[
      'fixed inset-y-0 right-0 z-36 flex w-[26rem] flex-col border-l bg-background shadow-xl transition-transform duration-200 ease-out',
      ui.editorOpen ? 'translate-x-0' : 'translate-x-full',
    ]"
  >
    <header class="flex items-start gap-3 border-b px-5 py-4">
      <div class="min-w-0 flex-1">
        <h2 class="text-lg leading-none font-semibold">{{ title }}</h2>
        <p class="mt-1.5 text-sm text-muted-foreground">{{ description }}</p>
        <p v-if="heldIn" class="mt-1.5 flex items-center gap-1.5 text-sm"><LedgerMark :ledger="heldIn" size="sm" />In {{ heldIn.name }}</p>
      </div>
      <Button variant="ghost" size="icon-sm" class="-mt-1 -mr-2" aria-label="Close" @click="ui.requestClose()"><X /></Button>
    </header>
    <!-- Scrolling stops at its ends instead of going on to the page. -->
    <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
      <!-- Keyed by its ledger, so an Undo from an earlier row's toast still goes to that row's ledger. -->
      <LedgerScope :key="ui.editingLedger ?? ''" :slug="ui.editingLedger ?? undefined">
        <TransactionForm v-if="ui.editorOpen" ref="form" :transaction="ui.editing" :defaults="ui.defaults" @done="ui.close()" />
      </LedgerScope>
    </div>
  </aside>

  <UnsavedChangesDialog :save="() => form?.save()" />
</template>
