<script setup lang="ts">
import { computed } from 'vue'
import { splitRequestError, withoutRetryHint } from '@/api/errors'
import CopyableReference from './CopyableReference.vue'

const props = withDefaults(defineProps<{
  message?: string
  requestId?: string
  omitRetryHint?: boolean
  inline?: boolean
}>(), { message: '', requestId: '' })

const reference = computed(() => {
  const { reason, requestId } = splitRequestError(props.message)
  const explicit = props.requestId && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u.test(props.requestId)
    ? props.requestId : ''
  return {
    id: explicit || requestId,
    reason: props.omitRetryHint ? withoutRetryHint(reason) : reason,
  }
})
</script>

<template>
  <span>
    <span v-if="reference.reason">{{ reference.reason }}</span>
    <template v-if="inline && reference.id">（<span class="reference-number">请求编号 {{ reference.id }}</span>）</template>
    <CopyableReference
      v-else-if="reference.id"
      label="请求编号"
      :value="reference.id"
    />
  </span>
</template>
