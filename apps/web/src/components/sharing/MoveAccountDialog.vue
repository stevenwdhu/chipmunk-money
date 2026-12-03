<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { toast } from 'vue-sonner'
import { Loader2 } from '@lucide/vue'
import type { Account, AccountSharingSet } from '@chipmunk/shared'
import LedgerMark from '@/components/ledger/LedgerMark.vue'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { useAccountSharingPreview, useLedgers, useSetAccountSharing } from '@/composables/queries'
import { errorMessage } from '@/lib/api'
import { currentLedger } from '@/lib/ledger'
import { accountMoveLines } from '@/lib/sharing'
import { cn } from '@/lib/utils'

/**
 * Moves a whole account, of any type, to another ledger: its transactions, recurring items and
 * balances go there, and a synced one stays linked to its bank. Opened in the only ledger that has
 * the account. What the move does is the server's dry run of it, shown before Move.
 */
const props = defineProps<{ account: Account }>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ moved: [] }>()

const ledgers = useLedgers()
const m = useSetAccountSharing()
/** An archived ledger takes no account. */
const targets = computed(() => ledgers.all.value.filter((l) => !l.archived && l.slug !== currentLedger.value))
const to = ref('')
const error = ref('')

watch(open, (v) => {
  if (!v) return
  error.value = ''
  to.value = targets.value.length === 1 ? targets.value[0]!.slug : ''
})

const target = computed(() => targets.value.find((l) => l.slug === to.value))
const fromName = computed(() => ledgers.current.value?.name ?? 'this ledger')
/** A move: the other ledger is the only one that has it, and its home, and this one's transactions go there. */
const input = computed<AccountSharingSet | null>(() => (target.value ? { ledgers: [to.value], home: to.value, rows: { [currentLedger.value]: 'home' } } : null))
// Asked only while the dialog shows it.
const preview = useAccountSharingPreview(() => props.account.id, () => (open.value ? input.value : null))
const lines = computed(() => {
  const left = preview.data.value?.removed.find((l) => l.ledger.slug === currentLedger.value)
  return left && target.value ? accountMoveLines(left, fromName.value, target.value.name) : []
})

async function move() {
  if (!input.value || !target.value) return
  error.value = ''
  const { name } = target.value
  try {
    await m.mutateAsync({ id: props.account.id, ...input.value })
    toast.success(`Moved ${props.account.name} to ${name}`)
    open.value = false
    emit('moved')
  } catch (err) {
    error.value = errorMessage(err)
  }
}
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="max-h-[90svh] overflow-y-auto sm:max-w-md">
      <DialogHeader>
        <DialogTitle>Move {{ account.name }} to another ledger</DialogTitle>
        <DialogDescription>
          The account leaves {{ fromName }} with its transactions and balances.<template v-if="account.bank"> It stays linked to your bank, and new transactions go to its new ledger.</template>
        </DialogDescription>
      </DialogHeader>

      <form class="grid min-w-0 gap-4" @submit.prevent="move">
        <div class="grid gap-2" role="radiogroup" aria-label="Move to">
          <button
            v-for="l in targets"
            :key="l.id"
            type="button"
            role="radio"
            :aria-checked="to === l.slug"
            :class="cn('flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors', to === l.slug ? 'border-primary bg-muted' : 'hover:bg-muted/50')"
            @click="to = l.slug"
          >
            <LedgerMark :ledger="l" size="sm" />
            <span class="min-w-0 flex-1 truncate font-medium">{{ l.name }}</span>
          </button>
        </div>

        <template v-if="input">
          <p v-if="preview.error.value" class="text-sm text-destructive">{{ errorMessage(preview.error.value) }}</p>
          <ul v-else-if="preview.data.value" class="grid gap-1.5 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
            <li v-for="line in lines" :key="line">{{ line }}</li>
            <li v-for="(notice, i) in preview.data.value.notices" :key="i">{{ notice }}</li>
          </ul>
          <Skeleton v-else class="h-16" />
        </template>

        <p v-if="error" class="text-sm text-destructive">{{ error }}</p>
        <DialogFooter>
          <Button type="button" variant="outline" @click="open = false">Cancel</Button>
          <Button type="submit" :disabled="!input || !preview.data.value || !!preview.error.value || preview.isFetching.value || m.isPending.value">
            <Loader2 v-if="m.isPending.value || (!!input && preview.isFetching.value)" class="animate-spin" />Move
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
</template>
