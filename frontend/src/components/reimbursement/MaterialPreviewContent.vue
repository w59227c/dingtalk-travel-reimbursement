<script setup lang="ts">
import { computed } from 'vue'
import ClientPdfPreview from './ClientPdfPreview.vue'
import type { useMaterialPreview } from './useMaterialPreview'

const props = defineProps<{ controller: ReturnType<typeof useMaterialPreview>; mobile: boolean }>()
const materialPreview = props.controller
const preview = materialPreview.state
const previewLoading = computed(() => preview.loading)
</script>

<template>
  <div
    v-loading="previewLoading"
    class="receipt-preview-surface"
  >
    <el-alert
      v-if="preview.error"
      :title="preview.error"
      type="error"
      :closable="false"
    >
      <el-button
        :loading="previewLoading"
        @click="materialPreview.retry"
      >
        重试预览
      </el-button>
    </el-alert>
    <img
      v-if="(preview.kind === 'image' && preview.url)
        || (preview.mode === 'compatible' && preview.url)"
      data-testid="receipt-preview-page"
      :src="preview.url"
      :alt="`${preview.name} 预览`"
    >
    <iframe
      v-else-if="preview.kind === 'pdf'
        && preview.mode === 'direct'
        && !props.mobile
        && preview.url"
      :src="preview.url"
      :title="`${preview.name} 快速预览`"
      @error="materialPreview.setMode('compatible')"
    />
    <ClientPdfPreview
      v-else-if="preview.kind === 'pdf'
        && preview.mode === 'direct'
        && props.mobile
        && preview.blob"
      :source="preview.blob"
      @failed="materialPreview.setMode('compatible')"
    />
  </div>
  <nav
    v-if="preview.kind === 'pdf' && preview.mode === 'compatible'"
    class="receipt-preview-pagination"
    aria-label="PDF 预览翻页"
  >
    <el-button
      aria-label="上一页"
      :disabled="previewLoading || preview.page <= 1"
      @click="materialPreview.goToPage(preview.page - 1)"
    >
      上一页
    </el-button>
    <span data-testid="pdf-preview-page-status">
      第 {{ preview.page }} / {{ preview.pageCount }} 页
    </span>
    <el-button
      aria-label="下一页"
      :disabled="previewLoading || preview.page >= preview.pageCount"
      @click="materialPreview.goToPage(preview.page + 1)"
    >
      下一页
    </el-button>
  </nav>
  <p class="field-help receipt-preview-help">
    <span>预览本次报销的原始材料，请核对金额、日期和票面内容。</span>
    <el-button
      v-if="preview.kind === 'pdf' && preview.mode === 'direct'"
      data-testid="use-compatible-pdf-preview"
      type="primary"
      plain
      size="small"
      @click="materialPreview.setMode('compatible')"
    >
      无法显示？使用兼容预览
    </el-button>
    <el-button
      v-else-if="preview.kind === 'pdf'"
      type="primary"
      plain
      size="small"
      @click="materialPreview.setMode('direct')"
    >
      返回快速预览
    </el-button>
  </p>
</template>
