<script setup lang="ts">
defineProps<{
  current: string
  confirmed: string | null
  ready: boolean
}>()
</script>

<template>
  <span v-if="ready && current === confirmed">模板指纹：<code>{{ current }}</code></span>
  <template v-else>
    <span>当前指纹：<code>{{ current }}</code></span>
    <span>已确认指纹：<code>{{ confirmed || '尚未确认' }}</code></span>
  </template>
</template>
