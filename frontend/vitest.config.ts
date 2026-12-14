import { relative, sep } from 'node:path'
import { fileURLToPath, URL } from 'node:url'

import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'
import { BaseSequencer, type TestSpecification } from 'vitest/node'

import ciDurations from './vitest-ci-durations.json' with { type: 'json' }

const durations: Readonly<Record<string, number>> = ciDurations

class DurationSequencer extends BaseSequencer {
  async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config
    if (shard?.count !== 2) return super.shard(files)

    const weighted = files.map(file => {
      const path = relative(root, file.moduleId).split(sep).join('/')
      return { file, path, duration: durations[path] ?? 1000 }
    }).sort((left, right) => right.duration - left.duration
      || left.path.localeCompare(right.path, 'en'))

    const groups: TestSpecification[][] = [[], []]
    const totals = [0, 0]
    // Assign the longest remaining file to the group with the lower total.
    for (const { file, duration } of weighted) {
      const index = totals[0] <= totals[1] ? 0 : 1
      groups[index].push(file)
      totals[index] += duration
    }
    return groups[shard.index - 1]
  }
}

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    environmentOptions: {
      jsdom: {
        url: 'http://localhost/',
      },
    },
    include: ['src/**/*.spec.ts'],
    sequence: { sequencer: DurationSequencer },
  },
})
