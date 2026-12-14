import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./smoke.mjs', import.meta.url))
const allModes = ['desktop', 'mobile', 'narrow']
const requestedModes = process.argv.slice(2)
if (requestedModes.some(mode => !allModes.includes(mode))
    || new Set(requestedModes).size !== requestedModes.length) {
  throw new Error('Select distinct browser smoke modes: desktop, mobile, narrow')
}
const modes = requestedModes.length ? requestedModes : allModes
const workers = modes.map(mode => {
  // Forward terminal signals once so each worker can close its own server and browser.
  const child = spawn(process.execPath, [script, mode], {
    detached: true,
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  const finished = new Promise(resolve => {
    child.on('error', error => console.error(`Browser smoke (${mode}): ${error.message}`))
    child.once('close', (code, signal) => {
      if (code !== 0) console.error(`Browser smoke (${mode}) exited with ${signal ?? code}`)
      resolve(code === 0)
    })
  })
  return { child, finished }
})

function interrupt(signal) {
  if (process.exitCode) return
  process.exitCode = signal === 'SIGINT' ? 130 : 143
  for (const { child } of workers) child.kill(signal)
}

process.on('SIGINT', interrupt)
process.on('SIGTERM', interrupt)
const results = await Promise.all(workers.map(worker => worker.finished))
if (!process.exitCode) {
  if (results.every(Boolean)) console.log(`PASS browser smoke suite (${modes.join(', ')})`)
  else process.exitCode = 1
}
