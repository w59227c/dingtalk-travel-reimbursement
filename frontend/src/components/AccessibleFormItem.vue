<script setup lang="ts">
import { computed, useId } from 'vue'

const props = defineProps<{ error?: string }>()
const errorId = useId()
const inputAttrs = computed(() => ({
  'aria-invalid': props.error ? true : undefined,
  'aria-describedby': props.error ? errorId : undefined,
}))
</script>

<template>
  <el-form-item
    :error="error"
    :show-message="false"
  >
    <slot :input-attrs="inputAttrs" />
    <div
      v-if="error"
      :id="errorId"
      class="el-form-item__error"
    >
      {{ error }}
    </div>
  </el-form-item>
</template>
