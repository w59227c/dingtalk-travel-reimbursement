<script setup lang="ts">
import { computed } from 'vue'
import RequestErrorMessage from '@/components/RequestErrorMessage.vue'
import { useAuthStore } from '@/stores/auth'

const auth = useAuthStore()
const loginFailureMessage = computed(() => auth.errorMessage
  .replace(/^读取会话超时(?:，请重新尝试)?(?=（|$)/u, '读取登录状态超时')
  || '请从公司钉钉工作台重新进入本应用')
</script>

<template>
  <el-card
    shadow="never"
    class="content-card"
  >
    <el-skeleton
      v-if="auth.status === 'loading' || auth.status === 'idle'"
      :rows="4"
      animated
    />
    <el-result
      v-else-if="auth.status === 'mock_required'"
      icon="info"
      title="开发免登已启用"
      sub-title="此入口只在开发或测试环境出现。"
    >
      <template #extra>
        <el-button
          type="primary"
          @click="auth.useDevelopmentMock"
        >
          使用固定测试身份
        </el-button>
      </template>
    </el-result>
    <el-result
      v-else
      icon="error"
      title="无法进入报销工具"
      class="login-failure-result"
    >
      <template #sub-title>
        <RequestErrorMessage
          :message="loginFailureMessage"
          omit-retry-hint
        />
      </template>
      <template #extra>
        <el-button
          type="primary"
          @click="auth.bootstrap(true)"
        >
          重试登录
        </el-button>
      </template>
    </el-result>
  </el-card>
</template>

<style scoped>
.login-failure-result { --el-result-extra-margin-top: 16px; }
</style>
