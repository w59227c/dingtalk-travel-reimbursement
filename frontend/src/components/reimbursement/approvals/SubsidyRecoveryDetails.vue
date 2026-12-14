<script setup lang="ts">
import type { TripInput } from '@/types/expenses'
import type { SubsidyTripGroup } from '@/utils/subsidyTripGroups'
import { tripPeriodFromTime as period } from '@/utils/tripPeriod'

defineProps<{
  pendingGroups: readonly SubsidyTripGroup[]
  legacyTrip: TripInput
}>()

function periodLabel(time: string | undefined): string {
  const value = period(time)
  if (!value) return ''
  return value === 'morning' ? '上午' : '下午'
}
</script>

<template>
  <template v-if="pendingGroups.length">
    <details
      v-for="group in pendingGroups"
      :key="group.key"
    >
      <summary>
        原行程 {{ group.startDate }} {{ periodLabel(group.startTime) }}
        至 {{ group.endDate }} {{ periodLabel(group.endTime) }}
      </summary>
      <p
        v-for="(item, index) in group.excludedPeriods"
        :key="index"
      >
        <template v-if="item.type === 'late_departure'">
          延后出发 {{ item.endDate }} {{ item.endTime }}
        </template>
        <template v-else-if="item.type === 'early_end'">
          提前结束 {{ item.startDate }} {{ item.startTime }}
        </template>
        <template v-else>
          中途离开 {{ item.startDate }} {{ item.startTime }} 至 {{ item.endDate }} {{ item.endTime }}
        </template>
      </p>
    </details>
  </template>
  <template v-else>
    <p>
      原行程为 {{ legacyTrip.startDate || '—' }} {{ periodLabel(legacyTrip.startTime) }}
      至 {{ legacyTrip.endDate || '—' }} {{ periodLabel(legacyTrip.endTime) }}
    </p>
    <details>
      <summary>查看原出勤日期和非补助时段</summary>
      <p>{{ legacyTrip.attendanceDates?.join('、') ?? '尚未填写出勤日期' }}</p>
      <p v-if="legacyTrip.attendanceDates?.length === 0">
        未选择任何出勤日
      </p>
      <p
        v-for="(absence, index) in legacyTrip.excludedPeriods"
        :key="index"
      >
        {{ absence.startDate }} {{ absence.startTime }} 至 {{ absence.endDate }} {{ absence.endTime }}
      </p>
    </details>
  </template>
  <slot />
</template>
