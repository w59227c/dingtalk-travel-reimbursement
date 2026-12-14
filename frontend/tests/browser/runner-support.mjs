import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const previewErrorCodes = new Set([
  'DOCUMENT_PREVIEW_BUSY', 'DOCUMENT_PREVIEW_TIMEOUT', 'DOCUMENT_PREVIEW_UNAVAILABLE',
  'REIMBURSEMENT_STAGING_UNAVAILABLE', 'REIMBURSEMENT_STORAGE_FULL', 'TEMP_STORAGE_FULL',
  'REIMBURSEMENT_BUNDLE_RESOURCE_LIMIT', 'REIMBURSEMENT_BUNDLE_SOURCE_INVALID', 'REIMBURSEMENT_BUNDLE_TOO_LARGE',
  'REIMBURSEMENT_DRAFT_REVISION_CONFLICT', 'REIMBURSEMENT_TRAVEL_DATE_MISMATCH',
  'WORKBOOK_PREVIEW_TIMEOUT', 'WORKBOOK_PREVIEW_UNAVAILABLE', 'WORKER_LIMIT_SETUP_FAILED', 'INTERNAL_ERROR',
])

export async function assertPdfPreview(response, label) {
  const status = response.status()
  if (status !== 200) {
    // Keep request identifiers, filenames and response bodies out of CI output.
    const body = await response.json().catch(() => null)
    const code = body?.error?.code
    const detail = previewErrorCodes.has(code) ? ` (${code})` : ''
    assert.fail(`${label}: HTTP ${status}${detail}`)
  }
  assert.match(response.headers()['content-type'] ?? '', /^application\/pdf\b/)
}

export function localRoute(origin, handler) {
  return route => new URL(route.request().url()).origin === origin
    ? handler(route) : route.fallback()
}

export function ownedProcess(command, args, options) {
  if (process.platform === 'win32') throw new Error('Browser smoke requires macOS or Linux')
  const child = spawn(command, args, { ...options, detached: true })
  const exited = new Promise(resolve => child.once('close', resolve))
  function signalGroup(signal) {
    if (!child.pid) return
    try { process.kill(-child.pid, signal) }
    catch (error) { if (error.code !== 'ESRCH') throw error }
  }
  async function stop(graceMs = 5000) {
    signalGroup('SIGTERM')
    const stopped = await Promise.race([
      exited.then(() => true), delay(graceMs, undefined, { ref: false }).then(() => false),
    ])
    if (!stopped) signalGroup('SIGKILL')
    await Promise.race([
      exited,
      delay(5000, undefined, { ref: false }).then(() => {
        throw new Error('Synthetic server process group did not stop')
      }),
    ])
  }
  return { child, stop }
}
