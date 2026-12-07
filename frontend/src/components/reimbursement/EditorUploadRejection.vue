<script setup lang="ts">
import ActionableAlert from '@/components/ActionableAlert.vue'

defineProps<{ label: string; files: { name: string; reason: string }[] }>()
defineEmits<{ dismiss: [event: MouseEvent] }>()
</script>

<template>
  <ActionableAlert
    class="editor-upload-rejection"
    :message="files.length === 1 ? `${files[0]?.name} · ${files[0]?.reason}` : ''"
    compact
  >
    <details v-if="files.length > 1">
      <summary class="editor-upload-rejection__summary">
        {{ files.length }} 份{{ label }}未上传 <span>详情</span>
      </summary>
      <ul class="editor-upload-rejection__files">
        <li
          v-for="(file, index) in files"
          :key="index"
        >
          <strong>{{ file.name }}</strong> · {{ file.reason }}
        </li>
      </ul>
    </details>
    <template #actions>
      <el-button
        type="primary"
        link
        aria-label="关闭上传提示"
        @click="$emit('dismiss', $event)"
      >
        关闭
      </el-button>
    </template>
  </ActionableAlert>
</template>

<style scoped>
.editor-upload-rejection { width: 100%; }
.editor-upload-rejection__summary { cursor: pointer; }
.editor-upload-rejection__summary span { color: var(--expense-action-color); }
.editor-upload-rejection__files {
  margin: 6px 0 0;
  padding: 0;
  list-style: none;
  max-block-size: min(30vh, 160px);
  overflow: auto;
  overscroll-behavior: contain;
}
.editor-upload-rejection__files li + li { margin-block-start: 4px; }
</style>
