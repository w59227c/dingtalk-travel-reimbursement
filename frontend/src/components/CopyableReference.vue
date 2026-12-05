<script setup lang="ts">
import { Check, CopyDocument } from '@element-plus/icons-vue'
import { ref, watch } from 'vue'

const props = defineProps<{ label: string; value: string }>()

const numberText = ref<HTMLElement>()
const copied = ref(false)
const selectManually = ref(false)
watch(() => props.value, () => {
  copied.value = false
  selectManually.value = false
})
watch(copied, (value, _, onCleanup) => {
  if (!value) return
  const timer = window.setTimeout(() => { copied.value = false }, 1600)
  onCleanup(() => window.clearTimeout(timer))
})

async function copyNumber(): Promise<void> {
  const id = props.value
  if (!id) return
  try {
    await navigator.clipboard.writeText(id)
    if (props.value === id) copied.value = true
  } catch {
    const selection = window.getSelection()
    if (!numberText.value || !selection || props.value !== id) return
    const range = document.createRange()
    range.selectNodeContents(numberText.value)
    selection.removeAllRanges()
    selection.addRange(range)
    selectManually.value = true
  }
}
</script>

<template>
  <span
    class="request-reference reference-number"
  >
    <span class="request-reference__text"><span>{{ label }}</span> <span ref="numberText">{{ value }}</span></span>
    <el-button
      link
      size="small"
      :icon="copied ? Check : CopyDocument"
      :aria-label="`复制${label}`"
      :title="`${copied ? '已复制' : '复制'}${label}`"
      @click="copyNumber"
    />
    <span
      v-if="selectManually"
      class="request-reference__hint"
    >请手动复制所选编号</span>
    <span
      class="visually-hidden"
      role="status"
    >{{ copied ? `已复制${label}` : '' }}</span>
  </span>
</template>

<style scoped>
.request-reference {
  display: grid;
  grid-template-columns: minmax(0, max-content) auto;
  justify-content: start;
  align-items: center;
  gap: 2px 4px;
  margin-top: 2px;
  font-size: var(--expense-font-size-meta);
  font-weight: 400;
  line-height: 1.5;
}
.request-reference__text {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.request-reference__text > span:last-child { min-width: 0; word-break: break-all; }
.request-reference__hint { grid-column: 1 / -1; color: var(--el-text-color-regular); }
.request-reference :deep(.el-button) {
  --el-button-text-color: var(--el-text-color-regular);
  width: 32px;
  height: 32px;
  margin: 0;
  padding: 0;
  font-size: 14px;
}
.request-reference :deep(.el-button:focus-visible) { outline: 2px solid currentColor; outline-offset: 2px; }
</style>
