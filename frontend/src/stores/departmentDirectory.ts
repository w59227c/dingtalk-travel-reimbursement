import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'

import type { DepartmentDirectoryStatus } from '@/api/settings'
import { useAuthStore } from '@/stores/auth'

export const useDepartmentDirectoryStore = defineStore('department-directory', () => {
  const auth = useAuthStore()
  const generation = ref(0)
  const snapshot = shallowRef<Pick<DepartmentDirectoryStatus, 'items' | 'version'>>()
  const names = computed(() => new Map(snapshot.value?.items?.map(item => [item.id, item.name])))

  watch([
    () => auth.session?.operator?.userId ?? auth.session?.user.userId,
    () => auth.session?.csrfToken,
    () => auth.isAdmin,
  ], () => {
    generation.value++
    snapshot.value = undefined
  }, { flush: 'sync' })

  function updateSnapshot(status: DepartmentDirectoryStatus): void {
    if (snapshot.value?.version !== status.version) {
      snapshot.value = { items: status.items, version: status.version }
    }
  }

  return { generation, snapshot, names, updateSnapshot }
})
