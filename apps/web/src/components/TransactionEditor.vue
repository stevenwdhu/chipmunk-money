<script setup lang="ts">
import { computed, useTemplateRef } from 'vue'
import { Drawer, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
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
const title = computed(() => (viewing.value ? 'Transaction' : ui.editing ? 'Edit transaction' : 'Add transaction'))
const description = computed(() => editorDescription(ui.editing))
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
        </DrawerHeader>
        <div class="overflow-x-hidden overflow-y-auto px-4 pb-[calc(1rem+env(safe-area-inset-bottom))]">
          <!-- A transaction opened from a list is looked at first: Edit brings the form. -->
          <TransactionOverview v-if="viewing" :transaction="ui.editing!" @done="ui.close()" />
          <TransactionForm v-else ref="form" :transaction="ui.editing" :defaults="ui.defaults" @done="ui.close()" />
        </div>
      </DrawerContent>
    </Drawer>
    <UnsavedChangesDialog :save="() => form?.save()" />
  </template>
</template>
