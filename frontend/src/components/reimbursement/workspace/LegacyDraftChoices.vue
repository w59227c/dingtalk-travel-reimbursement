<script setup lang="ts">
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import type { ReimbursementDraftSummary } from '@/types/reimbursements'
import { formatRecordTime } from '../formatRecordTime'

defineProps<{ drafts: ReimbursementDraftSummary[]; busy: boolean; error: string }>()
const emit = defineEmits<{ select: [draft: ReimbursementDraftSummary]; reload: [] }>()
</script>

<template>
  <el-card
    data-testid="legacy-drafts"
    class="content-card"
  >
    <p>发现同一种报销有多笔跨部门旧稿。请先核对并选择保留哪一笔，选择前不会删除内容。</p>
    <p
      v-if="error"
      role="alert"
    >
      <RequestErrorMessage
        :message="error"
        inline
      />
    </p>
    <div
      v-for="draft in drafts"
      :key="draft.id"
      class="legacy-draft-choice"
    >
      <p>{{ draft.department?.name }} · {{ draft.status === 'LOCKED' ? '已进入提交处理' : draft.status === 'EXPIRED' ? '已过期' : '未提交' }} · {{ formatRecordTime(draft.updatedAt) }}</p>
      <p>{{ draft.itemCount ?? 0 }} 笔费用 · {{ draft.fileCount ?? 0 }} 份材料 · {{ draft.relatedApprovalCount }} 张关联审批</p>
      <p v-if="draft.itemDescriptions?.length">
        {{ draft.itemDescriptions.join('、') }}
      </p>
      <el-button
        :disabled="busy"
        @click="emit('select', draft)"
      >
        保留这笔
      </el-button>
    </div>
    <el-button
      :disabled="busy"
      @click="emit('reload')"
    >
      重新加载核对
    </el-button>
  </el-card>
</template>
