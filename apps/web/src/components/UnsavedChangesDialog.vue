<script setup lang="ts">
import { computed } from 'vue'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useUiStore } from '@/stores/ui'
import { titleOf } from '@/lib/payee'

/**
 * Asked when the editor has unsaved changes and you close it or open something else: the computer's
 * panel and the phone's Drawer share it. `save`: the form's, true when it saved.
 */
const props = defineProps<{ save: () => Promise<boolean> | undefined }>()

const ui = useUiStore()
const asking = computed({ get: () => !!ui.pending, set: (v) => !v && (ui.pending = null) })
/** Saves, then goes on to what was waiting (another transaction, a new one, or closing). */
async function saveAndGo() {
  const p = ui.pending
  ui.pending = null
  if (await props.save()) ui.resume(p)
}
</script>

<template>
  <Dialog v-model:open="asking">
    <DialogContent class="sm:max-w-sm">
      <DialogHeader>
        <DialogTitle>Save your changes?</DialogTitle>
        <DialogDescription>
          {{ ui.editing ? `You changed ${titleOf(ui.editing)} and haven’t saved it.` : 'You started a transaction and haven’t saved it.' }}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="ghost" @click="ui.pending = null">Keep editing</Button>
        <Button type="button" variant="outline" @click="ui.discard()">Discard</Button>
        <Button type="button" @click="saveAndGo">Save</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
