<script setup lang="ts">
import { computed } from 'vue'
import type { Account, Ledger } from '@chipmunk/shared'
import LedgerMark from '@/components/ledger/LedgerMark.vue'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useAccounts, useGroupedAccounts } from '@/composables/queries'
import { OUTSIDE } from '@/lib/transfer'

const props = withDefaults(
  defineProps<{ id?: string; exclude?: number | null; placeholder?: string; allowAll?: boolean; allLabel?: string; class?: string; managed?: boolean; disabled?: boolean; outside?: boolean; others?: Array<{ ledger: Pick<Ledger, 'slug' | 'name' | 'color'>; accounts: Account[] }> }>(),
  { placeholder: 'Pick an account', allLabel: 'All accounts' },
)
const model = defineModel<number | null>({ default: null })
const { active, managed } = useAccounts()
/** `others`: accounts of other ledgers to offer after this ledger's, under each ledger's name (a transfer's other side). */
/** `outside`: one more choice after the accounts, an account not in Chipmunk (OUTSIDE). */
/** `managed`: only the accounts this ledger looks after, without the ones shared with it (a CSV goes into an account's home). */
const options = computed(() => (props.managed ? managed.value : active.value).filter((a) => a.id !== props.exclude))
const groups = useGroupedAccounts(options)
const value = computed({
  get: () => (model.value === null ? (props.allowAll ? 'all' : undefined) : String(model.value)),
  set: (v) => (model.value = v && v !== 'all' ? Number(v) : null),
})
</script>

<template>
  <Select v-model="value" :disabled="disabled">
    <SelectTrigger :id="id" :class="['w-full min-w-0', props.class]">
      <SelectValue :placeholder="placeholder" class="block! min-w-0 truncate" />
    </SelectTrigger>
    <SelectContent>
      <SelectItem v-if="allowAll" value="all">{{ allLabel }}</SelectItem>
      <SelectGroup v-for="g in groups" :key="g.id">
        <SelectLabel v-if="groups.length > 1 || others?.length">{{ g.name }}</SelectLabel>
        <SelectItem v-for="a in g.accounts" :key="a.id" :value="String(a.id)">{{ a.name }}</SelectItem>
      </SelectGroup>
      <SelectGroup v-for="o in others" :key="o.ledger.slug">
        <SelectLabel class="flex items-center gap-1.5"><LedgerMark :ledger="o.ledger" size="sm" />{{ o.ledger.name }}</SelectLabel>
        <SelectItem v-for="a in o.accounts" :key="a.id" :value="String(a.id)">{{ a.name }}</SelectItem>
      </SelectGroup>
      <SelectItem v-if="outside" :value="String(OUTSIDE)">An account not in Chipmunk</SelectItem>
    </SelectContent>
  </Select>
</template>
