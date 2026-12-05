<script setup lang="ts">
import { useId } from 'vue'
import type { MaterialField } from '@/utils/materialDetails'

defineProps<{ fields: readonly MaterialField[]; errors?: Record<string, string> }>()
const values = defineModel<Record<string, string>>({ required: true })
const fieldId = useId()
const errorId = (key: string) => `${fieldId}-${key}`
</script>

<template>
  <div class="material-fields">
    <el-form-item
      v-for="field in fields"
      :key="field.key"
      :label="field.label"
      :error="errors?.[field.key]"
      :show-message="false"
    >
      <el-input
        v-model="values[field.key]"
        :aria-label="field.label"
        :aria-invalid="Boolean(errors?.[field.key])"
        :aria-describedby="errors?.[field.key] ? errorId(field.key) : undefined"
        :inputmode="field.type === 'amount' ? 'decimal' : field.type === 'integer' ? 'numeric' : undefined"
        :placeholder="field.type === 'date' ? 'YYYY-MM-DD' : field.type === 'time' ? 'HH:mm 或 HH:mm:ss' : field.type === 'numbers' ? '多个号码用逗号分隔' : undefined"
        clearable
      />
      <div class="material-field-feedback">
        <span
          v-if="errors?.[field.key]"
          :id="errorId(field.key)"
          role="alert"
        >
          {{ errors[field.key] }}
        </span>
      </div>
    </el-form-item>
  </div>
</template>

<style scoped>
.material-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 12px; }
.material-fields :deep(.el-form-item) { margin-bottom: 0; }
.material-fields :deep(.el-form-item__content) { align-content: flex-start; }
.material-fields :deep(.el-input__wrapper) { min-width: 0; }
.material-field-feedback {
  flex-basis: 100%;
  min-height: 18px;
  padding: 2px 0 4px;
  color: var(--expense-error-text-color);
  font-size: var(--expense-font-size-meta);
  line-height: 1;
  overflow-wrap: anywhere;
}
@container material-edit (width < 290px) {
  .material-fields { grid-template-columns: minmax(0, 1fr); }
}
</style>
