<script setup lang="ts">
import { provideLedger } from '@/lib/ledger'

/** What's inside reads and saves in `slug`'s ledger. Without one, in the ledger of the scope above (or the app's). */
defineOptions({ inheritAttrs: false })
const props = defineProps<{ slug?: string }>()
provideLedger(() => props.slug)
</script>

<template>
  <slot />
</template>
