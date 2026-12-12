import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { build, resolveConfig } from 'vite'

test('Vite publishes the project icon without local exports', async t => {
  const root = await mkdtemp(join(tmpdir(), 'expense-public-files-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'public'))
  await writeFile(join(root, 'index.html'), '<title>synthetic</title>')
  await writeFile(join(root, 'public/project-icon.png'), 'synthetic-icon')
  for (const name of ['test.private.json', 'production-oa-test.json', '.env.local']) {
    await writeFile(join(root, 'public', name), '{}')
  }
  const config = { root, configFile: resolve('vite.config.ts'), logLevel: 'error', envDir: false }
  await build(config)
  assert.deepEqual((await readdir(join(root, 'dist'))).sort(), ['index.html', 'project-icon.png'])
  assert.equal(await readFile(join(root, 'dist/project-icon.png'), 'utf8'), 'synthetic-icon')

  const dev = await resolveConfig(config, 'serve')
  assert.equal(dev.publicDir, '')
  const defaults = await resolveConfig({ root, configFile: false, envDir: false }, 'serve')
  for (const denied of [...defaults.server.fs.deny, '*.private.json', 'production-oa-*.json']) {
    assert(dev.server.fs.deny.includes(denied), `Missing file exclusion: ${denied}`)
  }
})
