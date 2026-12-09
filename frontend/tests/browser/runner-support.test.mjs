import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { localRoute, ownedProcess } from './runner-support.mjs'

test('page routes cannot fetch or mock a matching path at another origin', async () => {
  const origin = 'http://127.0.0.1:43210'
  for (const destination of [
    'http://127.0.0.1:43211', 'http://localhost:43210', 'https://127.0.0.1:43210',
  ]) for (const path of ['/api/reimbursements/drafts/synthetic', '/files/synthetic/preview/pages/1']) {
    let guarded = false
    let fetched = false
    const route = { request: () => ({ url: () => destination + path }), fallback: () => { guarded = true } }
    await localRoute(origin, () => { fetched = true })(route)
    assert(guarded)
    assert.equal(fetched, false)
  }
  const route = { request: () => ({ url: () => origin + '/api/reimbursements/drafts/synthetic' }),
    fallback: () => { throw new Error('Local fixture was incorrectly rejected') } }
  assert.equal(await localRoute(origin, () => 'local response')(route), 'local response')
})

test('forced shutdown closes descendants that ignore TERM and inherit pipes', { timeout: 10_000 }, async () => {
  const descendant = `
    const http = require('node:http');
    process.on('SIGTERM', () => {});
    const server = http.createServer((_request, response) => response.end('synthetic'));
    server.listen(0, '127.0.0.1', () => process.stdout.write(JSON.stringify({ port: server.address().port }) + '\\n'));
  `
  const wrapper = `
    const { spawn } = require('node:child_process');
    process.on('SIGTERM', () => {});
    spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: ['ignore', process.stdout, process.stderr] });
  `
  const owned = ownedProcess(process.execPath, ['-e', wrapper], { stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    const [line] = await Promise.race([
      once(owned.child.stdout, 'data'),
      delay(2000, undefined, { ref: false }).then(() => {
        throw new Error('Synthetic descendant did not start')
      }),
    ])
    const { port } = JSON.parse(line.toString())
    assert((await fetch(`http://127.0.0.1:${port}`)).ok)
    await owned.stop(100)
    await assert.rejects(fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(500) }))
  } finally { await owned.stop(100) }
})

async function startSmokeRunner(testContext, workerSource) {
  const directory = await mkdtemp(join(tmpdir(), 'expense-smoke-runner-test-'))
  testContext.after(() => rm(directory, { recursive: true, force: true }))
  const runner = join(directory, 'run-smoke.mjs')
  await copyFile(new URL('./run-smoke.mjs', import.meta.url), runner)
  await writeFile(join(directory, 'smoke.mjs'), workerSource)
  const child = spawn(process.execPath, [runner], { stdio: ['ignore', 'pipe', 'pipe'] })
  const finished = once(child, 'close')
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.resume()
  testContext.after(async () => {
    child.kill('SIGTERM')
    await finished
  })
  return { child, finished, output: () => stdout }
}

test('a failing smoke worker fails the command and waits for the other worker', { timeout: 10_000 }, async t => {
  const run = await startSmokeRunner(t, `
    import { setTimeout as delay } from 'node:timers/promises'
    if (process.argv[2] === 'desktop') process.exitCode = 1
    else {
      await delay(100)
      console.log('mobile finished')
    }
  `)
  assert.deepEqual(await run.finished, [1, null])
  assert.match(run.output(), /mobile finished/)
  assert.doesNotMatch(run.output(), /PASS/)
})

test('terminating browser smoke forwards the signal to both workers', { timeout: 10_000 }, async t => {
  const run = await startSmokeRunner(t, `
    const mode = process.argv[2]
    const deadline = setTimeout(() => process.exit(2), 5000)
    process.on('SIGTERM', () => {
      console.log('stopped ' + mode)
      clearTimeout(deadline)
    })
    console.log('started ' + mode)
  `)
  for (let attempt = 0; attempt < 100; attempt++) {
    if (run.output().includes('started desktop') && run.output().includes('started mobile')) break
    await delay(20)
  }
  assert.match(run.output(), /started desktop/)
  assert.match(run.output(), /started mobile/)
  run.child.kill('SIGTERM')
  assert.deepEqual(await run.finished, [143, null])
  assert.match(run.output(), /stopped desktop/)
  assert.match(run.output(), /stopped mobile/)
})
