<script setup lang="ts">
import { ref } from 'vue'
import { toast } from 'vue-sonner'
import { Plus, X } from '@lucide/vue'
import type { ReviewRule } from '@chipmunk/shared'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { useReviewRuleMutations, useReviewRules } from '@/composables/queries'
import { errorMessage } from '@/lib/api'

/** Texts that leave a bank or file record uncategorized, for you to file. */
const rules = useReviewRules()
const m = useReviewRuleMutations()
const pattern = ref('')

async function add() {
  const text = pattern.value.trim()
  if (!text) return
  try {
    await m.create.mutateAsync({ pattern: text })
    pattern.value = ''
  } catch (err) {
    toast.error(errorMessage(err))
  }
}
async function remove(r: ReviewRule) {
  try {
    await m.remove.mutateAsync(r.id)
    toast.success(`Removed “${r.pattern}”`)
  } catch (err) {
    toast.error(errorMessage(err))
  }
}
</script>

<template>
  <Card class="gap-0 py-0">
    <CardHeader class="px-4 py-4 md:px-6">
      <CardTitle>Review rules</CardTitle>
      <CardDescription>
        Bank records whose text contains one of these are left uncategorized for you to file. They get no suggestion and are never
        linked by themselves. Like “e-transfer”.
      </CardDescription>
    </CardHeader>
    <form class="flex gap-2 border-t px-4 py-3 md:px-6" @submit.prevent="add">
      <Input v-model="pattern" placeholder="Text to look for" aria-label="Text to look for" autocomplete="off" maxlength="100" class="h-8 min-w-0 flex-1" />
      <Button type="submit" size="sm" variant="outline" :disabled="!pattern.trim() || m.create.isPending.value"><Plus />Add</Button>
    </form>
    <ul v-if="rules.data.value?.length" class="divide-y border-t">
      <li v-for="r in rules.data.value" :key="r.id" class="flex items-center gap-3 px-4 py-2 md:px-6">
        <span class="min-w-0 flex-1 truncate text-sm">{{ r.pattern }}</span>
        <Button
          variant="ghost"
          size="icon-sm"
          class="text-muted-foreground/60 hover:text-foreground"
          :aria-label="`Remove ${r.pattern}`"
          title="Remove"
          :disabled="m.remove.isPending.value"
          @click="remove(r)"
        >
          <X />
        </Button>
      </li>
    </ul>
  </Card>
</template>
