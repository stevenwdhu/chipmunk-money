<script setup lang="ts">
import { computed, useTemplateRef } from 'vue'
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
import LedgerMark from '@/components/ledger/LedgerMark.vue'
import LedgerScope from '@/components/ledger/LedgerScope.vue'
import { useLedgers } from '@/composables/queries'
import { useIsDesktop } from '@/composables/useBreakpoint'
import { useUiStore } from '@/stores/ui'
import { editorDescription } from '@/lib/transfer'
import TransactionForm from './TransactionForm.vue'
import TransactionOverview from './TransactionOverview.vue'
import UnsavedChangesDialog from './UnsavedChangesDialog.vue'

const ui = useUiStore()
const isDesktop = useIsDesktop()
const form = useTemplateRef<InstanceType<typeof TransactionForm>>('form')
const viewing = computed(() => ui.viewing && !!ui.editing)
const title = computed(() => (ui.editing?.adjustment ? 'Balance adjustment' : viewing.value ? 'Transaction' : ui.editing ? 'Edit transaction' : 'Add transaction'))
const description = computed(() => editorDescription(ui.editing))
/** The ledger that holds it, when it isn't the one on screen (a row of a shared account's All ledgers list). */
const { all: ledgers } = useLedgers()
const heldIn = computed(() => (ui.editingLedger ? ledgers.value.find((l) => l.slug === ui.editingLedger) : undefined))
// Swiped or tapped closed: with unsaved changes it stays open and asks first.
const open = computed({ get: () => ui.editorOpen, set: (v) => !v && ui.requestClose() })
</script>

<template>
  <!-- On a computer it's a panel beside the page instead (TransactionPanel, in the app shell). -->
  <template v-if="!isDesktop">
    <Drawer v-model:open="open">
      <DrawerContent class="max-h-[92svh]">
        <DrawerHeader class="pb-1 text-left">
          <DrawerTitle>{{ title }}</DrawerTitle>
          <!-- The form's hints are about editing: the overview has none to show, only one for screen readers. -->
          <DrawerDescription :class="viewing && 'sr-only'">{{ viewing ? 'Its details. Edit opens the form.' : description }}</DrawerDescription>
          <p v-if="heldIn" class="flex items-center gap-1.5 text-sm"><LedgerMark :ledger="heldIn" size="sm" />In {{ heldIn.name }}</p>
        </DrawerHeader>
        <div class="overflow-x-hidden overflow-y-auto px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]">
          <!-- A transaction opened from a list is looked at first: Edit brings the form. -->
          <!-- Keyed by its ledger, so an Undo from an earlier row's toast still goes to that row's ledger. -->
          <LedgerScope :key="ui.editingLedger ?? ''" :slug="ui.editingLedger ?? undefined">
            <TransactionOverview v-if="viewing" :transaction="ui.editing!" @done="ui.close()" />
            <TransactionForm v-else ref="form" :transaction="ui.editing" :defaults="ui.defaults" @done="ui.close()" />
          </LedgerScope>
        </div>
      </DrawerContent>
    </Drawer>
    <UnsavedChangesDialog :save="() => form?.save()" />
  </template>
</template>
