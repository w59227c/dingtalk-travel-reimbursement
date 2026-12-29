<script setup lang="ts">
import { RECEIPT_EXTENSIONS, exceedsReceiptSize, oversizedUploadReason, receiptFileKind } from '@/utils/receiptFiles'
import { attachmentKindLabels } from '@/utils/materialKinds'
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue'

import CopyableReference from '@/components/CopyableReference.vue'
import ActionableAlert from '@/components/ActionableAlert.vue'
import { apiErrorMessage } from '@/api/errors'
import { diagnoseReceipt, type ReceiptDiagnostic } from '@/api/receiptDiagnostics'
import { useAuthStore } from '@/stores/auth'
import { useExpenseStore } from '@/stores/expense'
import { expenseReviewHintForWarning } from '@/utils/expenseReview'

withDefaults(defineProps<{ mobile?: boolean }>(), { mobile: false })
const auth = useAuthStore()
const expense = useExpenseStore()
const file = ref<File | null>(null)
const input = ref<HTMLInputElement | null>(null)
const loading = ref(false)
const report = ref<ReceiptDiagnostic | null>(null)
const error = ref('')
const preview = ref('')
const openEvidence = ref<string[]>([])
let controller: AbortController | null = null
let generation = 0
const trace = computed(() => report.value?.recognition.diagnostic)
const sourceNames: Record<string, string> = { pdf_text: 'PDF 原生文字', paddle: '图片 OCR' }
const parserNames: Record<string, string> = {
  TrainTicketParser: '铁路票据专用规则',
  PhysicalTaxiReceiptParser: '纸质出租车票专用规则',
  GenericInvoiceParser: '通用发票规则',
  FallbackParser: '保守兜底规则',
}
const policies: Record<string, string> = {
  specialized_parser: '专用票据规则确定类别，普通关键词不覆盖该分类。',
  keyword_match: '通用发票匹配到一个费用类别，按命中的关键词分类。',
  keyword_fallback: '原解析结果为“其他”，唯一类别关键词触发分类兜底。',
  keyword_conflict: '命中了多个费用类别，无法唯一判断，保留为“其他”。',
  passenger_guard: '旅客运输票据缺少可靠的交通类型依据，未用普通关键词强行分类。',
  no_keyword_match: '没有命中可用的分类关键词，保留为“其他”，需要人工确认。',
}
const transportNames: Record<string, string> = { ride_hailing: '网约车', taxi: '出租车', rail: '铁路', hotel: '住宿', other: '其他／未明确' }
const diagnosticWarningMessages = new Map([
  ['MISSING_AMOUNT', '未可靠识别金额，请核对原件'],
  ['MISSING_DATE', '未可靠识别日期，请核对原件'],
  ['AMBIGUOUS_RECEIPT_DATE', '无法确定票面日期，请核对日期格式和日期字段'],
])

function diagnosticWarningMessage(code: string): string {
  return diagnosticWarningMessages.get(code) ?? expenseReviewHintForWarning(code)?.[1] ?? '识别结果需核对，请对照原件'
}
const materialNames: Record<string, string> = {
  expense: '费用票据',
  itinerary: attachmentKindLabels.itinerary,
  payment_proof: attachmentKindLabels.payment_proof,
  hotel_bill: attachmentKindLabels.hotel_bill,
  unknown: '用途待确认',
}

const fileError = ref('')
const fileErrorId = useId()

function invalidate(): void {
  generation += 1
  controller?.abort()
  controller = null
  loading.value = false
  report.value = null
  openEvidence.value = []
  error.value = ''
  fileError.value = ''
}
function clear(): void {
  invalidate()
  file.value = null
  if (preview.value) URL.revokeObjectURL(preview.value)
  preview.value = ''
  if (input.value) input.value.value = ''
}
function choose(event: Event): void {
  const selected = (event.target as HTMLInputElement).files?.[0]
  clear()
  if (!selected) return
  const kind = receiptFileKind(selected.name)
  if (!kind) {
    fileError.value = '请选择 JPG、PNG 或单页 PDF'
    return
  }
  if (exceedsReceiptSize(selected, expense.receiptUploadLimits)) {
    fileError.value = oversizedUploadReason(expense.receiptUploadLimits)
    return
  }
  file.value = selected
  if (kind === 'image') preview.value = URL.createObjectURL(selected)
}
watch([() => auth.session?.user.userId, () => auth.isAdmin], clear, { flush: 'sync' })
onBeforeUnmount(clear)

async function run(): Promise<void> {
  if (loading.value) return
  invalidate()
  const selected = file.value
  if (!selected) {
    fileError.value = '请先选择一张票据'
    return
  }
  const active = new AbortController()
  controller = active
  const version = generation
  loading.value = true
  try {
    const data = await diagnoseReceipt(selected, active.signal)
    if (version === generation && !active.signal.aborted) report.value = data
  } catch (failure) {
    if (version === generation && !active.signal.aborted) {
      error.value = apiErrorMessage(failure, '票据诊断失败，请重试')
    }
  } finally {
    if (version === generation) {
      loading.value = false
      controller = null
    }
  }
}
</script>

<template>
  <el-card
    id="receipt-diagnostics"
    shadow="never"
    class="content-card settings-config-card receipt-diagnostics-card"
    data-testid="receipt-diagnostics-card"
    role="region"
    aria-labelledby="receipt-diagnostics-heading"
    tabindex="-1"
  >
    <template #header>
      <div class="settings-card-heading">
        <h2 id="receipt-diagnostics-heading">
          票据识别诊断
        </h2>
      </div>
    </template>
    <p class="field-help settings-card-intro">
      按当前规则识别。原文仅在本页临时显示，不写入报销单或日志。处理结束后清理文件。
    </p>
    <form @submit.prevent="run">
      <div
        class="receipt-diagnostic-upload"
        :class="{ 'receipt-diagnostic-upload--mobile': mobile }"
      >
        <input
          ref="input"
          type="file"
          :accept="RECEIPT_EXTENSIONS"
          aria-label="诊断票据文件"
          hidden
          @change="choose"
        >
        <el-button
          type="primary"
          plain
          native-type="button"
          aria-label="选择诊断票据"
          :aria-describedby="fileError ? fileErrorId : undefined"
          @click="input?.click()"
        >
          {{ file ? '更换票据' : '选择票据' }}
        </el-button>
        <span
          class="receipt-diagnostic-file-status"
          :class="file ? 'receipt-diagnostic-filename' : 'receipt-diagnostic-upload-help'"
          role="status"
        >{{ file?.name || '支持 JPG、PNG 或单页 PDF，每次一张。' }}</span>
      </div>
      <p
        v-if="fileError"
        :id="fileErrorId"
        class="field-error"
        role="alert"
      >
        {{ fileError }}
      </p>
      <img
        v-if="preview"
        :src="preview"
        alt="本次诊断票据预览"
        class="receipt-diagnostic-preview"
      >
      <div class="settings-card-actions">
        <el-button
          native-type="button"
          @click="clear"
        >
          {{ loading ? '取消并清空' : '清空' }}
        </el-button>
        <el-button
          type="primary"
          native-type="submit"
          :loading="loading"
        >
          开始诊断
        </el-button>
      </div>
    </form>
    <p
      v-if="loading"
      role="status"
    >
      正在排队或识别票据，请稍候；尚未得出诊断结论。
    </p>
    <ActionableAlert
      v-if="error"
      :message="error"
      omit-retry-hint
    />
    <div
      v-if="report && trace"
      aria-label="票据诊断结果"
    >
      <p><strong>识别用途：{{ materialNames[report.recognition._materialClassification.kind] ?? '待确认' }}<span v-if="report.recognition.categoryName"> · 分类：{{ report.recognition.categoryName }}</span></strong></p>
      <p v-if="report.recognition._materialClassification.reason">
        {{ report.recognition._materialClassification.reason }}
      </p>
      <p>提取来源：{{ trace.sources.map((source) => sourceNames[source] ?? source).join('、') || '未取得文字' }}；当前关键词 {{ report.keywordRuleCount }} 条。</p>
      <el-alert
        v-if="!trace.complete || trace.recognizedTextTruncated || trace.classificationTextTruncated || trace.derivedFieldsTruncated"
        type="warning"
        :closable="false"
        title="识别未完整或展示文本已截断，请结合原件核对；分类使用本次流程取得的完整可用文字。"
      />
      <p v-if="trace.parser">
        选中解析器：{{ parserNames[trace.parser] ?? trace.parser }}
      </p>
      <p v-if="trace.policy">
        {{ policies[trace.policy] ?? trace.policy }}
      </p>
      <p v-if="report.recognition.amount !== undefined">
        金额：{{ report.recognition.amount ?? '未识别' }}；日期：{{ report.recognition.date ?? '未识别' }}；置信度：{{ report.recognition.confidence ?? '—' }}
      </p>
      <p v-if="report.recognition.description">
        说明：{{ report.recognition.description }}
      </p>
      <p v-if="report.recognition.transportType">
        识别细分类型：{{ transportNames[report.recognition.transportType] ?? report.recognition.transportType }}<span v-if="report.recognition.requiresItinerary">；需关联行程单</span>
      </p>
      <p
        v-for="warning in report.recognition.warnings ?? []"
        :key="warning"
      >
        识别警告：{{ diagnosticWarningMessage(warning) }}（{{ warning }}）
      </p>
      <strong>命中的分类关键词</strong>
      <p v-if="!trace.parser">
        该材料未进入费用票据分类，未执行费用分类关键词规则。
      </p><p v-else-if="!trace.matchedRules?.length">
        没有命中费用分类关键词。
      </p>
      <p
        v-for="(rule, index) in trace.matchedRules ?? []"
        :key="index"
      >
        “{{ rule.keyword }}” → {{ rule.categoryName }}<span v-if="rule.transportType">（{{ rule.transportType === 'ride_hailing' ? '网约车' : rule.transportType === 'taxi' ? '出租车' : rule.transportType }}）</span>
      </p>
      <el-collapse
        v-model="openEvidence"
        class="diagnostic-evidence"
        aria-label="诊断详情"
      >
        <el-collapse-item
          v-if="trace.parserScores"
          title="解析器匹配得分"
          name="scores"
        >
          <p
            v-for="score in trace.parserScores"
            :key="score.parser"
          >
            {{ parserNames[score.parser] ?? score.parser }}：{{ score.score }}<span v-if="trace.selectionThreshold !== undefined">（选择阈值 {{ trace.selectionThreshold }}）</span>
          </p>
        </el-collapse-item>
        <el-collapse-item
          title="识别原文"
          name="raw"
        >
          <section aria-label="诊断识别原文">
            <template v-if="trace.extractions?.length">
              <div
                v-for="(extraction, index) in trace.extractions"
                :key="index"
              >
                <p>第 {{ extraction.page }} 页 · {{ sourceNames[extraction.source] }}<span v-if="!extraction.usedForParsing">（未用于本次解析）</span></p>
                <pre>{{ extraction.text || (extraction.truncated ? '文字展示已达上限' : '未取得可用文字') }}</pre>
              </div>
            </template>
            <pre v-else>{{ trace.recognizedText || '未取得可用文字' }}</pre>
          </section>
        </el-collapse-item>
        <el-collapse-item
          v-if="trace.derivedFields?.length"
          title="版面推导字段"
          name="derived"
        >
          <p class="field-help">
            以下字段由版面或规则补充，属于解析依据，不是 OCR 原始输出。
          </p>
          <pre
            v-for="(field, index) in trace.derivedFields"
            :key="index"
          >第 {{ field.page }} 页：{{ field.text || '字段展示已达上限' }}</pre>
        </el-collapse-item>
        <el-collapse-item
          v-if="trace.classificationText !== undefined"
          title="参与关键词分类的文字"
          name="classification"
        >
          <p class="field-help">
            已排除买方等无关字段；可能包含从版面补充的交通字段。可与识别原文对照。
          </p><pre aria-label="诊断分类输入文字">{{ trace.classificationText }}</pre>
        </el-collapse-item>
      </el-collapse>
      <p class="field-help">
        原文有误时检查图片或 OCR。文字正确但关键词未命中或冲突时，检查「票据分类关键词」。
      </p>
      <CopyableReference
        v-if="report.requestId"
        label="请求编号"
        :value="report.requestId"
      />
    </div>
  </el-card>
</template>

<style scoped>
.receipt-diagnostics-card { overflow-wrap: anywhere; }
.receipt-diagnostic-upload { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 12px; margin-top: 12px; }
.receipt-diagnostic-upload :deep(.el-button) { margin: 0; }
.receipt-diagnostic-upload--mobile :deep(.el-button) { min-height: 44px; }
.receipt-diagnostic-file-status { min-width: 0; font-size: var(--expense-font-size-supporting); line-height: 1.5; }
.receipt-diagnostic-filename { color: var(--el-text-color-regular); }
.receipt-diagnostic-upload-help { color: var(--el-text-color-secondary); }
.receipt-diagnostic-preview { display: block; max-width: 100%; max-height: 240px; object-fit: contain; margin: 12px 0; }
.receipt-diagnostics-card :deep(.el-alert) { margin-top: 12px; }
.diagnostic-evidence { margin: 12px 0; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 360px; overflow: auto; background: var(--el-fill-color-light); padding: 12px; }
</style>
