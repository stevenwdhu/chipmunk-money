import { toast } from 'vue-sonner'
import type { PendingCheck } from '@chipmunk/shared'
import { useCheckPendingMutation, useTransactionMutations } from '@/composables/queries'
import { errorMessage } from '@/lib/api'

/** "Check with the bank" on a pending transaction: asks, and says what the bank answered. Undefined when it couldn't be asked. */
export function useCheckPending() {
  const m = useCheckPendingMutation()
  const { restore } = useTransactionMutations()

  async function check(id: number): Promise<PendingCheck | undefined> {
    try {
      const found = await m.mutateAsync(id)
      if (found.outcome === 'removed') toast(found.message, { action: { label: 'Undo', onClick: () => restore.mutate(id) } })
      else if (found.outcome === 'posted') toast.success(found.message)
      else toast.info(found.message)
      return found
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }
  return { check, checking: m.isPending }
}
