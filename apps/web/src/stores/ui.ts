import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { Transaction } from '@chipmunk/shared'
import { useIsDesktop } from '@/composables/useBreakpoint'

export interface QuickAddDefaults {
  accountId?: number
  categoryId?: number | null
  date?: string
  payee?: string
  amountMinor?: number
  /** An existing record that looks like a transfer opens on Transfer, to link it to an account. */
  transfer?: boolean
}

/** A transaction whose category you just set, to ask what happens to its payee from now on. */
export interface PayeePrompt {
  payeeKey: string
  payee: string
  categoryId: number
  /** Accepted with its ✓: asked in a small popover by it (see PayeeChoicePopover). */
  txId?: number
}

/** Waiting for you to say what happens to unsaved changes: another transaction, a new one, or closing. */
export type EditorPending = { kind: 'edit'; tx: Transaction; view?: boolean } | { kind: 'add'; defaults: QuickAddDefaults } | { kind: 'close' }

export const useUiStore = defineStore('ui', () => {
  const editorOpen = ref(false)
  const editing = ref<Transaction | null>(null)
  /** On a phone the Drawer shows the transaction's overview, not the form (TransactionOverview). */
  const viewing = ref(false)
  const isDesktop = useIsDesktop()
  const defaults = ref<QuickAddDefaults>({})
  /** The editor has changes you haven't saved (set by the form). */
  const editorDirty = ref(false)
  const pending = ref<EditorPending | null>(null)

  /**
   * On a computer the editor is a panel beside the page, so another transaction can be opened while
   * it's open: with unsaved changes, it asks first (`pending`).
   */
  function openAdd(d: QuickAddDefaults = {}) {
    if (editorOpen.value && editorDirty.value) return void (pending.value = { kind: 'add', defaults: d })
    editing.value = null
    viewing.value = false
    defaults.value = d
    editorOpen.value = true
  }

  function show(tx: Transaction, view: boolean) {
    // The one that's open: a newer copy of it, and what you've typed stays.
    if (editorOpen.value && editing.value?.id === tx.id) {
      if (!view) viewing.value = false
      return void (editing.value = tx)
    }
    if (editorOpen.value && editorDirty.value) return void (pending.value = { kind: 'edit', tx, view })
    editing.value = tx
    viewing.value = view
    defaults.value = {}
    editorOpen.value = true
  }

  /** `transfer`: "Link to an account" on a record that looks like a transfer, so the form opens on Transfer. */
  function openEdit(tx: Transaction, transfer = false) {
    show(tx, false)
    if (transfer && editing.value?.id === tx.id) defaults.value = { transfer }
  }
  /** From a list: on a phone its overview first, on a computer the form as ever. */
  const openView = (tx: Transaction) => show(tx, !isDesktop.value)

  /** Closing it yourself (✕, Escape): asks first when there are unsaved changes. */
  function requestClose() {
    // Asked already (a dialog over the Drawer counts as a press outside it): what waits keeps waiting.
    if (editorDirty.value) pending.value ??= { kind: 'close' }
    else close()
  }

  /** Closes it as it is: after saving, or once you discard. */
  function close() {
    editorOpen.value = false
    editorDirty.value = false
    pending.value = null
  }

  /** What was waiting goes ahead, once the changes are saved or discarded. */
  function resume(p: EditorPending | null) {
    if (!p || p.kind === 'close') close()
    else if (p.kind === 'edit') show(p.tx, !!p.view)
    else openAdd(p.defaults)
  }

  /** Unsaved changes discarded: what was waiting goes ahead. */
  function discard() {
    const p = pending.value
    editorDirty.value = false
    pending.value = null
    resume(p)
  }

  const payeePrompt = ref<PayeePrompt | null>(null)
  /** The small popover by a ✓ is up (otherwise the panel at the bottom asks). */
  const payeePopoverShown = ref(false)
  /**
   * After you set or accept a transaction's category: not for transfers, refunds or none. `byCheck`:
   * accepted with its ✓, so asked right there.
   */
  function askAboutPayee(tx: Transaction, categoryId = tx.categoryId, byCheck = false) {
    if (!categoryId || tx.transferPairId || tx.categorySource === 'linked' || !tx.payeeKey) return
    payeePrompt.value = { payeeKey: tx.payeeKey, payee: tx.payeeName, categoryId, ...(byCheck ? { txId: tx.id } : {}) }
  }

  return { editorOpen, editing, viewing, defaults, editorDirty, pending, openAdd, openEdit, openView, requestClose, close, resume, discard, payeePrompt, payeePopoverShown, askAboutPayee }
})
