<script setup lang="ts">
defineProps<{ mobile?: boolean }>()
</script>

<template>
  <main
    class="not-found"
    aria-labelledby="not-found-title"
  >
    <el-card shadow="never">
      <h1 id="not-found-title">
        页面不存在
      </h1>
      <p class="muted-copy">
        请检查链接，或返回报销工作台。
      </p>
      <RouterLink
        :to="{ name: mobile ? 'mobile-reimburse' : 'reimburse' }"
        class="el-button el-button--primary"
        replace
      >
        返回报销
      </RouterLink>
    </el-card>
  </main>
</template>

<style scoped>
.not-found {
  max-inline-size: 440px;
  margin-inline: auto;
  padding: clamp(32px, 10vh, 96px) 16px 24px;
  text-align: center;
}
.not-found h1 { margin: 0; font-size: 22px; }
.not-found p { margin: 8px 0 20px; }
</style>
