<script setup lang="ts">
import { ref } from 'vue'
import { RECEIPT_ACCEPT } from '@/utils/receiptFiles'
import type { ProofKind } from '@/utils/materialKinds'

const props = defineProps<{ mobile: boolean; disabled: boolean; kind?: ProofKind }>()
const emit = defineEmits<{ change: [event: Event] }>()
const input = ref<HTMLInputElement>()
defineExpose({ open: () => input.value?.click(), get kind() { return props.kind } })
</script>

<template>
  <input
    ref="input"
    hidden
    type="file"
    :accept="mobile ? undefined : RECEIPT_ACCEPT"
    multiple
    :disabled="disabled"
    @change="emit('change', $event)"
  >
</template>
