import assert from 'node:assert/strict'
import { createWriteStream } from 'node:fs'
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { chromium } from 'playwright'
import { assertPdfPreview, localRoute, ownedProcess } from './runner-support.mjs'

const worker = process.argv[2] ?? ''
const settingsOnly = worker.endsWith('-settings')
const mode = worker.replace(/-settings$/, '')
const profiles = {
  desktop: { viewport: { width: 1440, height: 1100 }, kind: 'travel' },
  mobile: { viewport: { width: 390, height: 844 }, kind: 'general' },
  narrow: { viewport: { width: 320, height: 568 }, kind: 'travel' },
}
if (!Object.hasOwn(profiles, mode) || (settingsOnly && mode === 'narrow')) throw new Error('Invalid smoke worker')
const { viewport: initialViewport, kind: previewKind } = profiles[mode]
const mobile = mode !== 'desktop'

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const backend = join(repository, 'backend')
const root = await mkdtemp(join(tmpdir(), 'expense-browser-smoke-'))
await chmod(root, 0o700)
const log = createWriteStream(join(root, 'server.private.log'), { mode: 0o600 })
const ownedServer = ownedProcess('uv', [
  'run', '--frozen', '--extra', 'dev', '--extra', 'ocr',
  'python', '-m', 'tests.browser_smoke_server', '--root', root,
], {
  cwd: backend,
  env: { ...process.env, PYTHONPATH: backend },
  stdio: ['ignore', 'pipe', 'pipe'],
})
const server = ownedServer.child
server.stdout.pipe(log, { end: false })
server.stderr.pipe(log, { end: false })
let startupError
server.on('error', error => { startupError = error })
let launchingBrowser
let succeeded = false
let deadline
let currentCase = 'startup'
const actionBlue = 'rgb(64, 158, 255)'
const actionHoverBlue = 'rgb(51, 142, 240)'
const actionDisabledBlue = 'rgb(153, 201, 250)'
const supportingTextColor = 'rgb(102, 112, 133)'
const secondaryTextColor = 'rgb(144, 147, 153)'
const dangerTextColor = 'rgb(245, 108, 108)'

async function assertColor(control, property = 'color', expected = actionBlue) {
  assert.equal(await control.evaluate(async (element, name) => {
    const transitions = element.getAnimations().filter(animation => animation instanceof CSSTransition)
    await Promise.allSettled(transitions.map(transition => transition.finished))
    return getComputedStyle(element).getPropertyValue(name)
  }, property), expected)
}

async function originWhenReady(signal) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (startupError) throw startupError
    if (server.exitCode !== null) throw new Error('Synthetic server exited before becoming ready')
    try {
      const { port } = JSON.parse(await readFile(join(root, 'server.private.json'), 'utf8'))
      assert(Number.isInteger(port) && port > 0 && port <= 65535)
      const origin = `http://127.0.0.1:${port}`
      const response = await fetch(`${origin}/__browser_smoke__`, { signal: AbortSignal.timeout(500) })
      if (response.ok) {
        const fixture = await response.json()
        assert.equal(fixture.fixture, 'isolated-browser-smoke')
        return { origin, date: fixture.date }
      }
    } catch { /* Startup includes migrations and fixture configuration. */ }
    await delay(150, undefined, { signal })
  }
  throw new Error('Synthetic server did not become ready within 30 seconds')
}

async function data(response) {
  assert(response.ok(), `Local API failed with HTTP ${response.status()}`)
  return (await response.json()).data
}

function failure(status, code, message, requestId) {
  return { status, json: { error: { code, message }, requestId } }
}

async function sessionWithDelegation(route) {
  const response = await route.fetch()
  const body = await response.json()
  await route.fulfill({ response, json: { ...body, data: { ...body.data, canDelegateReimbursements: true } } })
}

function elementTop(locator) {
  return locator.evaluate(element => element.getBoundingClientRect().top)
}

function waitForDialogAnimation(dialog) {
  return dialog.evaluate(async element => {
    const animations = (element.closest('.el-overlay') ?? element).getAnimations({ subtree: true })
    await Promise.allSettled(animations.filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
      .map(animation => animation.finished))
  })
}

function assertStablePosition(actual, expected, label) {
  assert(Math.abs(actual - expected) <= 1, `${label} shifted from ${expected} to ${actual}`)
}

async function assertVerticallyAligned(pair, label) {
  const centers = await pair.evaluateAll(elements => elements.map(element => {
    const box = element.getBoundingClientRect()
    return box.y + box.height / 2
  }))
  assert.equal(centers.length, 2, label)
  assertStablePosition(centers[0], centers[1], label)
}

async function scrollListToEnd(list) {
  return list.evaluate(element => {
    element.scrollTop = element.scrollHeight
    return element.scrollTop
  })
}

async function seed(context, date) {
  const session = await data(await context.request.post('/api/auth/mock'))
  const headers = { 'X-CSRF-Token': session.csrfToken }
  const pdf = await readFile(join(root, 'synthetic.pdf'))
  const png = await readFile(join(root, 'synthetic.png'))
  const proof = await readFile(join(root, 'synthetic-proof.png'))
  const source = await readFile(join(root, 'synthetic-source.png'))
  const drafts = {}
  for (const kind of ['travel', 'general']) {
    const options = await data(await context.request.get(`/api/oa/reimbursements/options?kind=${kind}`))
    let draft = await data(await context.request.post('/api/reimbursements/drafts', {
      headers, data: { kind, expectedRevision: 0, input: { items: [] } },
    }))
    const path = `/api/reimbursements/drafts/${encodeURIComponent(draft.id)}`
    if (kind === 'travel') {
      const query = await data(await context.request.get('/api/oa/travel-approvals'))
      const approval = query.items[0]
      assert(approval)
      draft = await data(await context.request.put(`${path}/related-approvals`, {
        headers,
        data: { expectedRevision: draft.revision, selections: [{
          processInstanceId: approval.processInstanceId,
          profileKey: approval.profileKey,
          queryWindow: { from: query.queryWindow.from, to: query.queryWindow.to },
        }] },
      }))
    }
    const files = []
    let proofId
    for (const [name, mimeType, buffer, attachmentKind] of [
      ['合成票据.pdf', 'application/pdf', pdf, 'other'], ['合成凭据.png', 'image/png', png, 'other'],
      ['合成付款凭证.png', 'image/png', proof, 'payment_proof'],
    ]) {
      const uploaded = await data(await context.request.post(`${path}/files`, {
        headers,
        params: { expectedRevision: draft.revision, role: 'ATTACHMENT_ONLY', attachmentKind },
        multipart: { 'files[]': { name, mimeType, buffer } },
      }))
      draft.revision = uploaded.revision
      if (attachmentKind === 'payment_proof') proofId = uploaded.file.id
      else files.push(uploaded.file.id)
    }
    const sourceUpload = await data(await context.request.post(`${path}/files`, {
      headers,
      params: { expectedRevision: draft.revision, role: 'EXPENSE_SOURCE', attachmentKind: 'other' },
      multipart: { 'files[]': { name: '合成原票.png', mimeType: 'image/png', buffer: source } },
    }))
    draft.revision = sourceUpload.revision
    draft = await data(await context.request.put(path, {
      headers,
      data: { expectedRevision: draft.revision, input: {
        ...draft.input,
        ...(kind === 'general' ? {
          companyValue: options.companyOptions[0].value,
          budgetCodeValue: options.budgetCodeOptions[0].value,
        } : {}),
        items: [{ category: 'office', date, displayDate: date, amount: '586.50', receiptCount: 1,
          description: '合成打印耗材', receiptAttachmentFileIds: files,
          ...(kind === 'general' ? { subjectValue: options.subjectOptions[0].value } : {}),
        }, {
          category: 'office', date, displayDate: date, amount: '36.00', receiptCount: 1,
          description: '合成原票费用', sourceFileId: sourceUpload.file.id,
          ...(kind === 'general' ? { subjectValue: options.subjectOptions[0].value } : {}),
        }],
      } },
    }))
    assert(proofId)
    drafts[kind] = { path, id: draft.id, proofId }
  }
  return { drafts, png }
}

async function expandGeneralApprovals(section) {
  const toggle = section.locator('button[aria-controls="general-approval-content"]')
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
  assert.equal(await toggle.getAttribute('aria-label'), '收起关联审批单')
}

async function openKind(page, kind, mobile) {
  await page.locator(`label:has([data-testid="switch-${kind}"]) input:not(:disabled)`).waitFor({ state: 'attached' })
  await page.getByTestId(`switch-${kind}`).click()
  await page.getByRole('radio', { name: kind === 'general' ? '普通费用报销' : '差旅报销', exact: true, checked: true })
    .waitFor({ state: 'attached' })
  await page.getByTestId('autosave-status').getByText('已保存', { exact: true }).waitFor()
  if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /费用材料/ }).click()
}

async function inlineReimbursementFeedback(page, mobile, png) {
  currentCase = `inline-reimbursement-feedback-${page.viewportSize().width}`
  const origin = new URL(page.url()).origin
  const drafts = '**/api/reimbursements/drafts'
  const uploads = '**/api/reimbursements/drafts/*/files?*'
  const workspace = '**/api/reimbursements/workspace*'
  const retryResult = Promise.withResolvers()
  let attempts = 0
  await page.route(drafts, localRoute(origin, async route => {
    if (route.request().method() !== 'POST') return route.fallback()
    attempts += 1
    if (attempts === 2) await retryResult.promise
    return route.fulfill(failure(503, 'SYNTHETIC_TIMEOUT', `新开报销暂时失败 ${attempts}`))
  }))
  await page.route(uploads, localRoute(origin, route => route.request().method() === 'POST'
    ? route.fulfill(failure(409, 'REIMBURSEMENT_FILE_DUPLICATE', '合成文件已在本次报销中上传'))
    : route.fallback()))
  try {
    await page.goto(mobile ? '/m' : '/')
    await openKind(page, 'travel', mobile)
    const row = page.locator('.expense-table-row:visible, .expense-mobile-card:visible').filter({ hasText: '合成原票.png' })
    await row.getByTestId('edit-expense-item').click()
    const editor = page.getByRole('dialog', { name: '编辑费用明细', exact: true })
    if (mobile) {
      await waitForDialogAnimation(editor)
      await assertVerticallyAligned(editor.locator('.el-dialog__title, .el-dialog__close'), 'Expense editor close icon')
    }
    const amount = editor.getByLabel('金额（元）', { exact: true })
    const error = editor.locator('.el-form-item').filter({
      has: page.getByLabel('金额（元）', { exact: true }),
    }).locator('.el-form-item__error')
    await amount.fill('123456789012.345')
    assert.equal(await amount.inputValue(), '123456789012.345')
    await editor.getByRole('button', { name: '保存', exact: true }).click()
    await error.waitFor()
    assert.equal(await error.innerText(), '金额必须为非负数，且最多两位小数')
    assert(await error.evaluate(element => {
      const field = element.closest('.el-form-item')
      const input = field.querySelector('input')
      return element.getBoundingClientRect().top >= input.getBoundingClientRect().bottom
        && element.getBoundingClientRect().right <= field.getBoundingClientRect().right + 1
    }))
    assert(await amount.evaluate(element => element === document.activeElement))
    assert.equal(await page.locator('.el-message:visible').count(), 0)
    await amount.fill('36.00')
    await error.waitFor({ state: 'hidden' })
    await editor.getByRole('button', { name: '取消', exact: true }).click()
    await editor.waitFor({ state: 'hidden' })

    const upload = page.getByRole('button', { name: '上传报销材料', exact: true })
    const chooser = page.waitForEvent('filechooser')
    await upload.click()
    await (await chooser).setFiles(['合成重复甲.png', '合成重复乙.png'].map(name => ({
      name, mimeType: 'image/png', buffer: png,
    })))
    const batch = page.getByTestId('batch-progress')
    await batch.getByText(/已跳过 2 份重复文件/).waitFor()
    assert.equal(await batch.getByTestId('batch-file').count(), 0)
    assert.equal(await page.locator('.el-message:visible').count(), 0)

    const confirm = page.locator('.el-message-box:visible').getByRole('button', { name: '确认新开', exact: true })
    const feedback = page.locator('[data-attention-target="workspace"]')
    await page.getByRole('button', { name: '新开一笔', exact: true }).click()
    await confirm.click()
    await feedback.getByText('新开报销暂时失败 1', { exact: true }).waitFor()
    const retry = feedback.getByRole('button', { name: '重试新开', exact: true })
    await retry.click()
    const retryTop = await elementTop(retry)
    const retryWidth = (await retry.boundingBox()).width
    await confirm.click()
    await retry.and(page.locator('[aria-busy="true"]')).waitFor()
    assertStablePosition(await elementTop(retry), retryTop, 'New reimbursement retry while pending')
    assert.equal((await retry.boundingBox()).width, retryWidth)
    retryResult.resolve()
    await feedback.getByText('新开报销暂时失败 2', { exact: true }).waitFor()
    assertStablePosition(await elementTop(retry), retryTop, 'New reimbursement retry after another failure')
    assert(await retry.isEnabled())

    await page.route(workspace, localRoute(origin, route => route.fulfill(failure(
      503, 'SYNTHETIC_TIMEOUT', '暂时无法读取当前报销',
    ))), { times: 1 })
    await retry.click()
    await confirm.click()
    await feedback.getByText('无法确认新开结果，请先核对当前报销', { exact: true }).waitFor()
    const confirmCurrent = feedback.getByRole('button', { name: '核对当前报销', exact: true })
    await confirmCurrent.click()
    await feedback.waitFor({ state: 'hidden' })
    assert.equal(attempts, 3)
    assert.equal(await page.locator('.el-message:visible').count(), 0)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  } finally {
    retryResult.resolve()
    await page.unroute(drafts)
    await page.unroute(uploads)
    await page.unroute(workspace)
  }
  console.log(`PASS ${currentCase}`)
}

// Vue can clear a dialog's accessible name before its overlay releases focus.
// Wait through the transition without Playwright backing off between clicks.
async function waitForDialogClosed(dialog) {
  await dialog.page().waitForFunction(() => !document.querySelector('.el-overlay[class*="-leave-active"]'))
  await dialog.waitFor({ state: 'hidden' })
}

async function clickExpenseOption(page, name) {
  const option = page.getByRole('option', { name, exact: true })
  await option.waitFor()
  await page.waitForFunction(() => !document.querySelector('.el-popper[class*="-enter-active"]'))
  await option.click()
}

async function railwayPaymentProof(page, mobile) {
  for (const kind of ['travel', 'general']) {
    currentCase = `railway-payment-proof-${kind}-${page.viewportSize().width}`
    await openKind(page, kind, mobile)
    const row = page.locator('.expense-table-row:visible, .expense-mobile-card:visible')
      .filter({ hasText: '合成原票.png' })
    await row.locator('[aria-label="来源票据"]').getByRole('button', { name: '编辑', exact: true }).waitFor()
    await row.getByTestId('edit-expense-item').click()
    const dialog = page.getByRole('dialog', { name: '编辑费用明细', exact: true })
    const required = dialog.getByText('单张票据超过 500 元须附付款凭证。', { exact: true })
    await dialog.getByLabel('金额（元）', { exact: true }).fill('680.00')
    await required.waitFor()
    await waitForDialogAnimation(dialog)
    await dialog.locator('.expense-editor-basics .el-select__wrapper').click()
    await clickExpenseOption(page, kind === 'travel' ? '火车票' : '交通费')
    if (kind === 'general') {
      await dialog.locator('.el-select__wrapper').filter({
        has: page.getByRole('combobox', { name: '打车类型', exact: true }),
      }).click()
      await clickExpenseOption(page, '铁路')
    }
    await required.waitFor({ state: 'hidden' })
    assert.equal(await dialog.getByText('铁路票种', { exact: true }).count(), 0)
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await waitForDialogClosed(dialog)
    console.log(`PASS ${currentCase}`)
  }
}

async function reviewSourceReceipt(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-review-source-receipt`
  await openKind(page, 'travel', mobile)

  const viewport = page.viewportSize()
  for (const width of mobile ? [viewport.width, 320] : [viewport.width]) {
    await page.setViewportSize({ ...viewport, width, height: width === 320 ? 568 : viewport.height })
    const guidance = page.locator('.upload-guidance:visible')
    await assertColor(guidance, 'background-color', 'rgb(244, 244, 245)')
    await assertColor(guidance.locator('.el-alert__description'), 'color', supportingTextColor)
    const historyPath = '**/api/reimbursements/submission-history'
    const repeatFailure = Promise.withResolvers()
    const finish = Promise.withResolvers()
    let reads = 0
    await page.route(historyPath, localRoute(new URL(page.url()).origin, async route => {
      if (++reads < 3) {
        if (reads === 2) await repeatFailure.promise
        return route.fulfill(failure(503, 'SYNTHETIC_TIMEOUT', '合成报销记录暂不可读'))
      }
      await finish.promise
      return route.continue()
    }))
    try {
      await page.getByRole('button', { name: '报销记录', exact: true }).click()
      const history = page.getByRole('dialog', { name: '报销记录', exact: true })
      const retry = history.getByRole('button', { name: '重新加载记录', exact: true })
      await retry.waitFor()
      await waitForDialogAnimation(history)
      if (mobile) {
        const layout = await history.evaluate(async drawer => {
          const deadline = performance.now() + 2500
          let matchedFrames = 0
          let sample
          do {
            await new Promise(resolve => requestAnimationFrame(resolve))
            const { bottom, height } = drawer.getBoundingClientRect()
            const position = getComputedStyle(drawer).position
            sample = { bottom, height, position, viewport: [innerWidth, innerHeight] }
            matchedFrames = position === 'absolute' && Math.abs(bottom - innerHeight) <= 1
              ? matchedFrames + 1 : 0
          } while (matchedFrames < 3 && performance.now() < deadline)
          return { ...sample, matchedFrames, animations: drawer.getAnimations().length }
        })
        assert.equal(layout.matchedFrames, 3, `Mobile history drawer layout: ${JSON.stringify(layout)}`)
      }
      const top = await elementTop(retry)
      const bodyHeight = (await history.boundingBox()).height
      const pending = retry.and(history.locator('[aria-busy="true"]'))
      await retry.focus()
      await page.keyboard.press('Enter')
      await pending.waitFor()
      assert(await retry.evaluate(button => button === document.activeElement))
      repeatFailure.resolve()
      await pending.waitFor({ state: 'hidden' })
      assert(await retry.evaluate(button => button === document.activeElement))
      assertStablePosition(await elementTop(retry), top, 'History retry after a second failure')
      await page.keyboard.press('Enter')
      await pending.waitFor()
      assertStablePosition(await elementTop(retry), top, 'History retry while loading')
      await history.getByText('合成报销记录暂不可读', { exact: true }).waitFor()
      finish.resolve()
      await retry.waitFor({ state: 'hidden' })
      assert(await history.locator('.history-body').evaluate(body => body === document.activeElement))
      assertStablePosition((await history.boundingBox()).height, bodyHeight, 'History popup height after retry success')
      await history.locator('.el-dialog__headerbtn,.el-drawer__close-btn').click()
      await waitForDialogClosed(history)
    } finally {
      repeatFailure.resolve()
      finish.resolve()
      await page.unroute(historyPath)
    }
  }
  await page.setViewportSize(viewport)

  if (mobile) assert.equal(await page.locator('.expense-table').count(), 0)
  const tableRows = page.locator('.expense-table .expense-table-row:visible')
  const cards = page.locator('.expense-mobile-card:visible')
  const rows = mobile ? cards : tableRows
  await rows.filter({ hasText: '合成原票.png' }).waitFor()
  const count = await rows.count()
  const editAction = page.getByTestId('edit-expense-item')
  await rows.filter({ hasText: '合成原票.png' }).getByTestId('edit-expense-item').focus()
  for (const width of [690, 850, 320, viewport.width]) {
    await page.setViewportSize({ width, height: viewport.height })
    const cardsOnly = mobile || width <= 690
    const sourceRow = (cardsOnly ? cards : tableRows).filter({ hasText: '合成原票.png' })
    await sourceRow.locator(':focus').and(editAction).waitFor()
    assert.equal(await tableRows.count(), cardsOnly ? 0 : count)
    assert.equal(await cards.count(), cardsOnly ? count : 0)
    assert.equal(await page.locator('.expense-category-select').count(), count)
    if (cardsOnly) {
      const materials = sourceRow.getByRole('region', { name: '报销材料', exact: true })
      assert.equal(await materials.getByText('报销材料', { exact: true }).count(), 0)
      const titleFontSize = await materials.getByText('来源票据', { exact: true })
        .evaluate(title => getComputedStyle(title).fontSize)
      assert.equal(titleFontSize, '13px')
      await assertColor(sourceRow.locator('.mobile-expense-meta'), 'color', supportingTextColor)
    } else {
      const table = await page.locator('table.expense-table').evaluate(element => ({
        layout: getComputedStyle(element).tableLayout,
        overflow: element.scrollWidth - element.clientWidth,
        widths: [...element.tHead.rows[0].cells].map(cell => cell.getBoundingClientRect().width),
        actions: getComputedStyle(element.tBodies[0].rows[0].cells[4]).position,
        amountAlignment: getComputedStyle(element.tHead.rows[0].cells[3]).textAlign,
      }))
      assert.equal(table.layout, 'fixed')
      assert(table.overflow <= 1)
      const [category, date, description, amount, actions] = table.widths
      assert.deepEqual([category, date, amount, actions], [144, 120, 120, 145])
      assert(description >= 200)
      assert.equal(table.actions, 'sticky')
      assert.equal(table.amountAlignment, 'right')
      await assertColor(sourceRow.locator('.expense-summary-cell > span'), 'color', supportingTextColor)
    }
    const buttons = sourceRow.locator('.expense-desktop-actions button, .expense-item-card__actions button')
    assert.deepEqual((await buttons.allTextContents()).map(text => text.trim()), ['编辑', '删除', '重试识别'])
    const [edit, remove, retry] = await buttons.evaluateAll(elements => elements.map(button => {
      const { left, right, top } = button.getBoundingClientRect()
      return { left, right, top }
    }))
    assert.equal(edit.top, remove.top)
    assert(retry.top > edit.top)
    assert.equal(retry.left, edit.left)
    assert.equal(retry.right, remove.right)
  }

  const materialEdit = rows.filter({ hasText: '合成原票.png' })
    .locator('.expense-material-file').filter({ hasText: '合成原票.png' })
    .getByRole('button', { name: '编辑', exact: true })
  const materialDialog = page.getByTestId('material-edit-dialog')
  const contents = '**/files/*/content'
  const original = Promise.withResolvers()
  const reloadOriginal = Promise.withResolvers()
  let originalReads = 0
  const originalRoute = localRoute(new URL(page.url()).origin, async route => {
    if (++originalReads === 1) {
      await original.promise
      return route.fulfill({ status: 503, json: {
        error: { code: 'SYNTHETIC_TIMEOUT', message: '合成原件读取超时' },
      } })
    }
    await reloadOriginal.promise
    return route.continue()
  })
  await page.route(contents, originalRoute)
  try {
    await materialEdit.press('Enter')
    await materialDialog.waitFor()
    await waitForDialogAnimation(materialDialog)
    const save = materialDialog.getByRole('button', { name: '保存', exact: true })
    const wideTop = await elementTop(save)
    if (mobile) await materialDialog.getByRole('tab', { name: '原件', exact: true }).click()
    await page.setViewportSize({ width: 320, height: viewport.height })
    await materialDialog.getByRole('tab', { name: '原件', exact: true }).click()
    const loading = materialDialog.getByText('正在加载预览…', { exact: true })
    await loading.waitFor()
    const narrowTop = await elementTop(save)
    original.resolve()
    const retry = materialDialog.getByRole('button', { name: '重试预览', exact: true })
    await retry.waitFor()
    assertStablePosition(await elementTop(save), narrowTop, 'Material save after a preview failure')
    await retry.click()
    await materialDialog.locator('.receipt-preview-error button[aria-busy="true"]').waitFor()
    await materialDialog.getByText('合成原件读取超时', { exact: true }).waitFor()
    assertStablePosition(await elementTop(save), narrowTop, 'Material save while retrying the preview')
    reloadOriginal.resolve()
    await materialDialog.getByTestId('receipt-preview-page').waitFor()
    assertStablePosition(await elementTop(save), narrowTop, 'Material save after preview recovery at 320 px')
    await page.setViewportSize(viewport)
    assertStablePosition(await elementTop(save), wideTop, 'Material save before and after preview recovery')
    await page.setViewportSize({ width: 320, height: viewport.height })
  } finally {
    original.resolve()
    reloadOriginal.resolve()
    await page.unroute(contents, originalRoute)
  }
  await page.keyboard.press('Escape')
  await waitForDialogClosed(materialDialog)
  await page.waitForFunction(() => {
    const row = document.activeElement?.closest('.expense-mobile-card')
    return row?.textContent.includes('合成原票.png') && row.getBoundingClientRect().width > 0
  })
  await page.setViewportSize(viewport)

  await rows.filter({ hasText: '合成原票.png' }).getByTestId('edit-expense-item').click()
  const dialog = page.getByRole('dialog', { name: '编辑费用明细', exact: true })
  const image = dialog.getByTestId('receipt-preview-page')
  if (mobile) {
    assert.equal(await dialog.getByRole('tab', { name: '费用明细', exact: true }).getAttribute('aria-selected'), 'true')
    await dialog.getByRole('tab', { name: '原票', exact: true }).click()
  }
  await image.waitFor()
  assert(await image.evaluate(async element => {
    await element.decode()
    return element.naturalWidth > 0
  }))
  if (mobile) await dialog.getByRole('tab', { name: '费用明细' }).click()
  else {
    const receiptPane = dialog.getByRole('region', { name: '原票', exact: true })
    await receiptPane.waitFor()
    assert.equal(await receiptPane.getByRole('heading').count(), 0)
  }
  const amount = dialog.getByLabel('金额（元）', { exact: true })
  assert.equal(await amount.inputValue(), '36.00')
  await amount.fill('42.50')
  if (mobile) {
    await dialog.getByRole('tab', { name: '原票', exact: true }).click()
    await image.waitFor()
    await dialog.getByRole('tab', { name: '费用明细' }).click()
    assert.equal(await amount.inputValue(), '42.50')
  }
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await waitForDialogClosed(dialog)
  await rows.filter({ hasNotText: '合成原票.png' }).getByTestId('edit-expense-item').click()
  assert.equal(await dialog.getByTestId('receipt-preview-page').count(), 0)
  assert.equal(await dialog.getByLabel('金额（元）', { exact: true }).inputValue(), '586.50')
  const basics = dialog.locator('.expense-editor-basics')
  const [category, date] = await basics.evaluate(element =>
    ['.el-select', '.el-date-editor'].map(selector =>
      element.querySelector(selector)?.getBoundingClientRect().toJSON()))
  assert(category && date)
  assert(Math.abs(date.width - category.width) <= 1)
  if (mobile) {
    assert(date.y > category.y)
    assert(Math.abs(date.x - category.x) <= 1)
  } else {
    assert(Math.abs(date.y - category.y) <= 1)
    assert(date.x > category.x + category.width)
  }
  const materialPicker = dialog.getByRole('button', { name: '票据材料', exact: true })
  const [uploadBox, materials, receiptLabel] = await dialog.locator('.expense-material-field')
    .filter({ has: page.getByRole('button', { name: '票据材料', exact: true }) }).evaluate(element =>
      ['[data-testid="manual-receipt-upload"]', '.expense-file-select__trigger', '.el-form-item__label']
        .map(selector => element.querySelector(selector)?.getBoundingClientRect().toJSON()))
  assert(uploadBox && materials && receiptLabel)
  assert(Math.abs(uploadBox.y + uploadBox.height / 2 - receiptLabel.y - receiptLabel.height / 2) <= 2)
  assert(uploadBox.y + uploadBox.height < materials.y)
  if (mobile) assert(uploadBox.height >= 44)
  const pickerViewport = page.viewportSize()
  try {
    if (mobile) await page.setViewportSize({ width: 320, height: pickerViewport.height })
    const search = dialog.getByRole('textbox', { name: '搜索票据材料', exact: true })
    for (const key of ['Space', 'Enter']) {
      await materialPicker.press(key)
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '搜索票据材料')
      await search.press('Escape')
      await search.waitFor({ state: 'hidden' })
      assert.equal(await materialPicker.getAttribute('aria-expanded'), 'false')
      assert(await materialPicker.evaluate(el => document.activeElement === el))
    }
    await materialPicker.click()
    await search.fill('合成凭据')
    const selectedReceipt = dialog.getByRole('checkbox', { name: '合成凭据.png', exact: true })
    assert(await selectedReceipt.isChecked())
    const openReceipt = dialog.getByRole('button', { name: '预览 合成凭据.png', exact: true })
    if (mobile) assert((await openReceipt.boundingBox()).height >= 44)
    await openReceipt.click()
    const preview = page.getByRole('dialog', { name: '票据预览：合成凭据.png', exact: true })
    await preview.getByTestId('receipt-preview-page').waitFor()
    await preview.locator('.el-dialog__headerbtn').click()
    await waitForDialogClosed(preview)
    assert.equal(await materialPicker.getAttribute('aria-expanded'), 'true')
    assert.equal(await search.inputValue(), '合成凭据')
    assert(await selectedReceipt.isChecked())
    if (mobile) {
      const checkboxLabel = name => dialog.locator('.expense-file-select__list label').filter({ hasText: name })
      await dialog.getByRole('button', { name: '清空', exact: true }).click()
      const emptyHeight = (await materialPicker.boundingBox()).height
      await checkboxLabel('合成凭据.png').click()
      assert(await selectedReceipt.isChecked())
      assert((await materialPicker.boundingBox()).height > emptyHeight)
      await page.waitForFunction(trigger => {
        const anchor = trigger.parentElement.getBoundingClientRect()
        const panel = document.getElementById(trigger.getAttribute('aria-controls'))
        const popup = panel?.closest('[data-popper-placement]')?.getBoundingClientRect()
        return popup && (popup.top >= anchor.bottom - 1 || popup.bottom <= anchor.top + 1)
      }, await materialPicker.elementHandle())
      await search.fill('')
      await checkboxLabel('合成票据.pdf').click()
    }
    await search.press('Escape')
    await search.waitFor({ state: 'hidden' })
  } finally {
    await page.setViewportSize(pickerViewport)
  }
  await basics.locator('.el-select__wrapper').click()
  await clickExpenseOption(page, '市内交通费')
  const transport = dialog.locator('.el-select__wrapper').filter({
    has: page.getByRole('combobox', { name: '打车类型', exact: true }),
  })
  await transport.click()
  await clickExpenseOption(page, '网约车')
  const itineraryUpload = dialog.getByRole('button', { name: '上传行程单', exact: true })
  await itineraryUpload.waitFor()
  assert.match(await itineraryUpload.getAttribute('class'), /\bis-plain\b/)
  if (mobile) assert((await itineraryUpload.boundingBox()).height >= 44)
  const expectedLabels = [
    '费用类别', '发生日期', '市内交通类型', '说明', '票据照片/文件', '对应行程单（必填）',
  ]
  const labels = await dialog.locator('.el-form-item__label').allTextContents()
  assert.deepEqual(labels.map(label => label.trim()).filter(label => expectedLabels.includes(label)), expectedLabels)
  const originalViewport = page.viewportSize()
  if (mobile) await page.setViewportSize({ width: 320, height: originalViewport.height })
  const match = dialog.getByRole('button', { name: '自动匹配行程单', exact: true })
  await match.click()
  const matchNotice = page.locator('.short-notice:visible')
  await matchNotice.getByText('本笔费用缺少可用于匹配的来源票据', { exact: true }).waitFor()
  const firstMessageId = await matchNotice.getAttribute('id')
  const firstMessageTop = await matchNotice.evaluate(node => getComputedStyle(node).top)
  await match.click()
  await page.waitForFunction(id => {
    const notice = document.querySelector('.short-notice:not(.el-message-fade-leave-active)[style]:not([style*="display: none"])')
    return notice?.id && notice.id !== id
  }, firstMessageId)
  assert.equal(await matchNotice.count(), 1)
  assert.equal(await matchNotice.evaluate(node => getComputedStyle(node).top), firstMessageTop)
  assert.equal(await matchNotice.locator('.el-message__badge:visible').count(), 0)
  const uploadPattern = '**/api/reimbursements/drafts/*/files?*'
  const firstRequestId = 'upload-77a09b03f487c52ac91dfa496b2de53ab12cd987fe0034a1ef6a0a003'
  const retryRequestId = 'upload-77a09b03f487c52ac91dfa496b2de53ab12cd987fe0034a1ef6a0a004'
  const finishFirstUpload = Promise.withResolvers()
  let uploadAttempts = 0
  await page.route(uploadPattern, localRoute(new URL(page.url()).origin, async route => {
    if (route.request().method() !== 'POST') return route.fallback()
    uploadAttempts += 1
    const requestId = uploadAttempts === 1 ? firstRequestId : retryRequestId
    if (uploadAttempts === 1) await finishFirstUpload.promise
    return route.fulfill({ status: 504, json: {
      error: { code: 'FILE_UPLOAD_TIMEOUT', message: '文件检查超时，请重试' }, requestId,
    } })
  }))
  try {
    await itineraryUpload.scrollIntoViewIfNeeded()
    const [beforeUpload, beforeMatch] = await Promise.all([itineraryUpload.boundingBox(), match.boundingBox()])
    await itineraryUpload.focus()
    const chooser = page.waitForEvent('filechooser')
    await itineraryUpload.click()
    await (await chooser).setFiles({ name: '合成行程单.png', mimeType: 'image/png', buffer: await readFile(join(root, 'synthetic.png')) })
    await dialog.locator('[data-testid="editor-itinerary-upload"][aria-busy="true"]:focus').waitFor()
    const [uploading, matching] = await Promise.all([itineraryUpload.boundingBox(), match.boundingBox()])
    assertStablePosition(uploading.width, beforeUpload.width, 'Itinerary upload button width during upload')
    assertStablePosition(matching.x, beforeMatch.x, 'Auto match position during itinerary upload')
    finishFirstUpload.resolve()
    const failure = dialog.locator('.expense-upload-batch__file, .itinerary-upload-error')
    await failure.getByText('合成行程单.png', { exact: true }).waitFor()
    await failure.getByText(firstRequestId, { exact: true }).waitFor()
    await dialog.locator('.itinerary-upload-trigger:focus').waitFor()
    await failure.getByRole('button', { name: '复制请求编号' }).click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), firstRequestId)
    const retry = failure.getByRole('button', { name: '重试上传', exact: true })
    const remove = failure.getByRole('button', { name: '移除', exact: true })
    const a = await retry.boundingBox(), b = await remove.boundingBox()
    assert(a && b && Math.abs(a.y - b.y) <= 1)
    assert.equal(a.width, b.width)
    assert.equal(a.height, b.height)
    assert(Math.abs(b.x - (a.x + a.width) - 8) <= 1)
    if (mobile) {
      const reference = await failure.locator('.request-reference').boundingBox()
      assert(reference && a.y >= reference.y + reference.height - 1)
    }
    await retry.click()
    // The first error stays visible during retry. Wait for the second response to render.
    await failure.getByText(retryRequestId, { exact: true }).waitFor()
    assert.equal(uploadAttempts, 2, 'Expected one itinerary upload and one retry')
    await remove.click()
    await failure.waitFor({ state: 'hidden' })
  } finally {
    finishFirstUpload.resolve()
    await page.unroute(uploadPattern)
    await page.setViewportSize(originalViewport)
  }
  await transport.click()
  await clickExpenseOption(page, '出租车')
  await itineraryUpload.waitFor({ state: 'hidden' })
  await basics.locator('.el-select__wrapper').click()
  await clickExpenseOption(page, '福利费')
  const welfare = dialog.getByRole('radiogroup', { name: '福利费细分', exact: true })
  await welfare.getByText('其他', { exact: true }).click()
  await page.keyboard.press('Tab')
  const selectedWelfare = welfare.locator('input:checked')
  await selectedWelfare.focus()
  assert(await selectedWelfare.evaluate(input => input.matches(':focus-visible')))
  await assertColor(welfare.locator('input:checked + .el-radio-button__inner'), 'outline-color', 'rgb(23, 104, 205)')
  assert.deepEqual(await welfare.locator('.el-radio-button__inner').evaluateAll(segments => [
    getComputedStyle(segments[0]).borderLeftWidth,
    getComputedStyle(segments.at(-1)).borderRightWidth,
  ]), ['1px', '1px'])
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await waitForDialogClosed(dialog)
  console.log(`PASS ${currentCase}`)
}

async function resizeItineraryEditor(page, context, mobile, draft, csrfToken, png) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-resize-itinerary-editor`
  const route = mobile ? '/m' : '/'
  const viewport = page.viewportSize()
  const name = '合成响应式行程单.png'
  const headers = { 'X-CSRF-Token': csrfToken }
  const before = await data(await context.request.get(draft.path))
  const { file } = await data(await context.request.post(`${draft.path}/files`, {
    headers, params: { attachmentKind: 'itinerary', role: 'ATTACHMENT_ONLY', expectedRevision: before.revision },
    multipart: { 'files[]': { name, mimeType: 'image/png', buffer: Buffer.concat([png, Buffer.from(name)]) } },
  }))
  const files = new URL(`${draft.path}/files`, page.url()).href
  const itineraryAliases = localRoute(new URL(page.url()).origin, async route => {
    if (route.request().method() !== 'GET') return route.continue()
    const response = await route.fetch()
    const body = await response.json()
    const candidate = body.data.items.find(item => item.id === file.id)
    assert(candidate)
    candidate.materialEdits = {
      kind: 'itinerary', amount: '199.00', startDate: '2026-11-13', endDate: '2026-11-14',
      trips: [
        {
          date: '2026-11-13', amount: '61.60',
          origin: '示例东区火车站社会停车库地下一层网约车上客区临时车辆停靠点北侧出入口',
          destination: '示例机场商务酒店二号楼会议中心东侧门访客临时停车区东南角出入口',
        },
        { date: '2026-11-14', amount: '137.40', origin: '示例商务酒店', destination: '示例西站' },
      ],
    }
    body.data.items.push(...Array.from({ length: 12 }, (_, index) => ({
      ...file, id: `synthetic-itinerary-layout-${index}`, name: `合成额外行程单 ${index + 1}.png`,
    })))
    await route.fulfill({ response, json: body })
  })
  await page.route(files, itineraryAliases)
  try {
    await page.goto(route)
    await openKind(page, 'travel', mobile)
    const edit = page.locator(mobile ? '.expense-mobile-card:visible' : '.expense-table .expense-table-row:visible')
      .filter({ hasText: '合成原票.png' }).getByTestId('edit-expense-item')
    const dialog = page.getByRole('dialog', { name: '编辑费用明细', exact: true })
    const showItineraries = async () => {
      await edit.click()
      await waitForDialogAnimation(dialog)
      await dialog.locator('.expense-editor-basics .el-select__wrapper').click()
      await clickExpenseOption(page, '市内交通费')
      await dialog.locator('.el-select__wrapper').filter({
        has: page.getByRole('combobox', { name: '打车类型', exact: true }),
      }).click()
      await clickExpenseOption(page, '网约车')
    }
    const search = dialog.getByRole('textbox', { name: '搜索行程单', exact: true })
    const checkbox = dialog.getByRole('checkbox', { name, exact: true })
    await showItineraries()
    if (!mobile) await page.setViewportSize({ width: 690, height: viewport.height })
    await dialog.getByTestId('proof-material-list').getByText('合成额外行程单 1.png', { exact: true }).waitFor()
    await waitForDialogAnimation(dialog)
    const save = dialog.getByRole('button', { name: '保存', exact: true })
    const searchTop = await elementTop(search)
    const saveTop = await elementTop(save)
    await search.fill('没有匹配的行程单')
    await dialog.getByText('未找到匹配的行程单', { exact: true }).waitFor()
    assertStablePosition(await elementTop(search), searchTop, 'Inline itinerary search with no results')
    assertStablePosition(await elementTop(save), saveTop, 'Expense save action with no itineraries matched')
    await search.fill('')
    await dialog.getByText(name, { exact: true }).waitFor()
    assertStablePosition(await elementTop(save), saveTop, 'Expense save action after clearing itinerary search')
    await search.fill('合成响应式')
    await dialog.getByTestId('proof-material-list').locator('label').filter({ hasText: name }).click()
    const candidate = dialog.locator('.proof-list-entry').filter({ hasText: name })
    const shownRoute = candidate.locator('.proof-list-route-text')
    await candidate.getByText(/2 段行程/).waitFor()
    assert.match(await shownRoute.textContent(), /示例东区火车站/)
    let checkedClippedRoute = false
    for (const width of [690, 320, viewport.width]) {
      await page.setViewportSize({ ...viewport, width })
      const tabbed = mobile || width <= 690
      if (tabbed) await dialog.getByRole('tab', { name: '费用明细', exact: true }).waitFor()
      else await dialog.getByRole('region', { name: '费用明细', exact: true }).waitFor()
      assert.equal(await search.inputValue(), '合成响应式')
      assert(await checkbox.isChecked())
      assert(await candidate.evaluate((row, mobile) => {
        const name = row.querySelector('.proof-list-name')
        const preview = row.querySelector('.material-selection-row__preview')
        const previewText = preview.querySelector('span').getBoundingClientRect()
        const titleTop = name.getBoundingClientRect().top
        const titleHeight = parseFloat(getComputedStyle(name).lineHeight)
        return Math.abs(titleTop - row.getBoundingClientRect().top - 6) <= 1
          && Math.abs(titleTop + titleHeight / 2 - (previewText.top + previewText.height / 2)) <= 1
          && preview.offsetHeight >= (mobile ? 44 : 32)
      }, mobile), `File name and preview align at ${width}px with the same row padding`)
      assert(await shownRoute.evaluate(element => {
        const height = element.getBoundingClientRect().height
        const destination = element.querySelector('.proof-list-route-destination')
        return height <= 2 * parseFloat(getComputedStyle(element).lineHeight) + 1
          && (destination?.getBoundingClientRect().width ?? 0) > 0
      }), `Itinerary route shows both endpoints within two lines at ${width}px`)
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const gaps = await shownRoute.evaluate(element => {
        const origin = element.querySelector('.proof-list-route-origin')
        const end = element.querySelector('.proof-list-route-end')
        const from = origin.getBoundingClientRect()
        const arrow = end.firstElementChild.getBoundingClientRect()
        const destination = end.lastElementChild.getBoundingClientRect()
        const wraps = Math.abs(arrow.top - from.top) > 1
        const clipped = origin.scrollWidth > origin.clientWidth
        const characterWidth = parseFloat(getComputedStyle(origin).fontSize)
        const occupied = clipped ? Math.floor((from.width + 0.01) / characterWidth) * characterWidth : from.width
        return { wraps, clipped, left: arrow.left - from.left - occupied, right: destination.left - arrow.right,
          offset: parseFloat(getComputedStyle(end).insetInlineStart) }
      })
      if (gaps.wraps) assertStablePosition(gaps.offset, 0, 'Arrow in a wrapped route')
      else {
        assertStablePosition(gaps.left, gaps.right, 'Spacing around inline itinerary arrow')
        checkedClippedRoute ||= gaps.clipped
      }
    }
    assert(checkedClippedRoute, 'A long itinerary stays inline and truncates at the wider test size')
    await search.fill('示例西站')
    await shownRoute.filter({ hasText: /示例商务酒店\s*→\s*示例西站/ }).waitFor()
    assert(await checkbox.isChecked())
    assert.equal(await candidate.getByText(/另有 \d+ 段/).count(), 0)
    await page.setViewportSize({ ...viewport, width: 320 })
    await dialog.getByRole('tab', { name: '费用明细', exact: true }).waitFor()
    assert(await shownRoute.evaluate(element =>
      element.getBoundingClientRect().height <= parseFloat(getComputedStyle(element).lineHeight) + 1,
    ), 'A short matched route stays on one line at 320px')
    await page.setViewportSize(viewport)
    // The resize observer replaces the tabbed editor with a split view on desktop.
    // Target the new control, and verify the query survived the transition.
    await dialog.getByRole(mobile ? 'tab' : 'region', { name: '费用明细', exact: true }).waitFor()
    assert.equal(await search.inputValue(), '示例西站')
    await search.clear()
    assert.equal(await search.inputValue(), '')
    await shownRoute.filter({ hasText: /示例东区火车站/ }).waitFor()
    assert(await checkbox.isChecked())
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await waitForDialogClosed(dialog)
    await showItineraries()
    assert.equal(await search.inputValue(), '')
    assert.equal(await checkbox.isChecked(), false)
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await waitForDialogClosed(dialog)

    const draftUrl = new URL(draft.path, page.url()).href
    const linkedItinerary = localRoute(new URL(page.url()).origin, async request => {
      if (request.request().method() !== 'GET') return request.fallback()
      const response = await request.fetch()
      const envelope = await response.json()
      const item = envelope.data.input.items.find(item => item.sourceFileId)
      assert(item)
      Object.assign(item, {
        category: 'local_transport', transportType: 'ride_hailing', requiresItinerary: true,
        itineraryFileIds: [file.id], itineraryAutoMatchDisabled: true,
      })
      await request.fulfill({ response, json: envelope })
    })
    await page.route(draftUrl, linkedItinerary)
    try {
      await page.goto(route)
      await openKind(page, 'travel', mobile)
      const group = page.locator('.expense-material-group:visible').filter({
        has: page.getByRole('button', { name: '关联行程单', exact: true }),
      })
      for (const width of mobile ? [viewport.width, 320] : [viewport.width]) {
        await page.setViewportSize({ ...viewport, width })
        const buttons = ['关联行程单', '编辑', '重新识别'].map(name => group.getByRole('button', { name, exact: true }))
        await buttons[0].waitFor()
        const boxes = await Promise.all(buttons.map(button => button.boundingBox()))
        assert(boxes.every(Boolean))
        for (const box of boxes) assertStablePosition(box.height, boxes[0].height, `Material action height at ${width}px`)
        assertStablePosition(boxes[0].width, mobile ? 112 : 96, `Itinerary association width at ${width}px`)
        if (mobile) {
          assertStablePosition(boxes[0].height, 40, `Linked material action height at ${width}px`)
          const pending = page.locator('[data-material-file-id="synthetic-itinerary-layout-0"].receipt-row--association:visible')
          const pendingActions = pending.locator('.receipt-actions')
          const pendingHeights = await pendingActions.getByRole('button').evaluateAll(buttons =>
            buttons.map(button => button.getBoundingClientRect().height),
          )
          assert(pendingHeights.length >= 3)
          for (const height of pendingHeights) assertStablePosition(height, 44, `Pending material action height at ${width}px`)
          const expenseActions = group.locator('xpath=ancestor::article[1]').locator('.expense-item-card__actions')
          for (const actions of [pendingActions, expenseActions]) {
            const [strip, edit, remove] = await Promise.all([
              actions.boundingBox(),
              actions.getByRole('button', { name: '编辑', exact: true }).boundingBox(),
              actions.getByRole('button', { name: '删除', exact: true }).boundingBox(),
            ])
            assert(strip && edit && remove)
            for (const action of [edit, remove]) {
              assertStablePosition(action.width, 64, `Card action width at ${width}px`)
              assertStablePosition(action.height, 44, `Card action height at ${width}px`)
            }
            assertStablePosition(edit.y, remove.y, `Edit and delete share a row at ${width}px`)
            assertStablePosition(remove.x - edit.x - edit.width, 8, `Card action gap at ${width}px`)
            assertStablePosition(remove.x + remove.width, strip.x + strip.width, `Card actions align right at ${width}px`)
          }
        }
      }
      if (mobile) {
        await page.setViewportSize({ width: 320, height: 568 })
        await group.getByRole('button', { name: '关联行程单', exact: true }).click()
        const dialog = page.getByTestId('proof-association-dialog')
        await waitForDialogAnimation(dialog)
        await dialog.getByRole('button', { name: '自动匹配行程单', exact: true }).click()
        const notice = page.locator('.short-notice:visible')
        await notice.getByText(/未匹配到行程单|缺少可用于匹配/).waitFor()
        const header = await dialog.locator('.el-dialog__header').boundingBox()
        assert(header && (await elementTop(notice)) >= header.y + header.height,
          'The notice stays below the short-screen dialog header')
        await dialog.getByRole('button', { name: '取消', exact: true }).click()
        await waitForDialogClosed(dialog)
      }
      await page.setViewportSize({ width: 320, height: 568 })
      const file = group.locator('.expense-material-file').filter({ hasText: name })
      const filename = await file.locator('.material-preview').boundingBox()
      const actions = await file.locator('.material-actions').boundingBox()
      assert(filename && actions && actions.y >= filename.y + filename.height,
        'The material filename and actions stay on separate lines at 320px in either route')
    } finally {
      await page.unroute(draftUrl, linkedItinerary)
    }
  } catch (error) {
    // Capture the editor before fixture cleanup navigates away.
    await page.screenshot({ path: join(root, `${currentCase}-editor.private.png`), animations: 'disabled' }).catch(() => {})
    throw error
  } finally {
    await page.unroute(files, itineraryAliases)
    const latest = await data(await context.request.get(draft.path))
    await data(await context.request.delete(`${draft.path}/files/${file.id}?expectedRevision=${latest.revision}`, { headers }))
    await page.setViewportSize(viewport)
    await page.goto(route)
  }
  console.log(`PASS ${currentCase}`)
}

async function assertPreviewToolbar(dialog, right) {
  const toolbar = dialog.locator('.material-preview-toolbar')
  const status = toolbar.getByTestId('pdf-preview-page-status')
  const shrink = toolbar.getByRole('button', { name: '缩小预览', exact: true })
  const zoom = toolbar.getByRole('button', { name: '放大预览', exact: true })
  assert.equal(await toolbar.getByRole('button', { name: /恢复\s*100%/ }).count(), 0)
  const [bar, first, left, page, action] = await Promise.all([toolbar, shrink, zoom, status, right].map(element => element.boundingBox()))
  assert(first && left && bar && action)
  assert.equal(left.height, action.height)
  assertStablePosition(left.y, action.y, 'Preview toolbar button row')
  assertStablePosition(first.y, action.y, 'Preview toolbar shrink button row')
  assert(first.x >= bar.x && first.x + first.width <= left.x)
  assert(action.x + action.width <= bar.x + bar.width)
  if (page && bar.width >= 536) {
    assertStablePosition(page.x + page.width / 2, bar.x + bar.width / 2, 'Centered page counter')
  }
  if (page) {
    assert(page.x >= left.x + left.width && page.x + page.width <= action.x)
  }
}

async function previewMaterials(page, mobile, kind, png) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-${kind}-preview`
  await openKind(page, kind, mobile)
  const viewport = page.viewportSize()
  await page.evaluate(() => {
    const active = new Set()
    const create = URL.createObjectURL.bind(URL)
    const revoke = URL.revokeObjectURL.bind(URL)
    window.smokePreviewUrls = active
    URL.createObjectURL = blob => { const url = create(blob); active.add(url); return url }
    URL.revokeObjectURL = url => { active.delete(url); revoke(url) }
  })
  const retryPage = Promise.withResolvers()
  const routePattern = '**/files/*/preview/pages/*'
  const contents = '**/files/*/content'
  const content = Promise.withResolvers()
  const holdContent = localRoute(new URL(page.url()).origin, async route => {
    await content.promise
    await route.continue()
  })
  const pageRequests = []
  let targetAttempts = 0
  const targetFailures = mobile && kind === 'general' ? 2 : 1
  await page.route(contents, holdContent, { times: 1 })
  await page.route(routePattern, localRoute(new URL(page.url()).origin, async route => {
    const pageNumber = Number(new URL(route.request().url()).pathname.split('/').at(-1))
    pageRequests.push(pageNumber)
    if (pageNumber === 12 && ++targetAttempts <= targetFailures) {
      return route.fulfill(failure(503, 'SYNTHETIC_PAGE_UNAVAILABLE', '合成页面暂时无法读取',
        `synthetic-page-${targetAttempts}`))
    }
    if (pageNumber === 12) await retryPage.promise
    await route.fulfill({ status: 200, contentType: 'image/png', body: png,
      headers: { 'x-pdf-page-number': String(pageNumber), 'x-pdf-page-count': '18' } })
  }))
  try {
    if (mobile && kind === 'general') await page.setViewportSize({ width: 320, height: 568 })
    const source = page.locator('.material-preview:visible').filter({ hasText: '合成票据.pdf' }).first()
    await source.click()
    const dialog = page.getByRole('dialog', { name: '票据预览：合成票据.pdf' })
    await dialog.getByText('正在加载预览…', { exact: true }).waitFor()
    const frame = dialog.locator('.document-preview-surface')
    const mode = dialog.locator('.receipt-preview-mode')
    await waitForDialogAnimation(dialog)
    const initialFrame = await frame.boundingBox()
    const initialButton = await mode.boundingBox()
    content.resolve()
    const client = dialog.getByTestId('client-pdf-preview')
    const first = client.locator('[data-preview-page="1"]')
    const target = client.locator('[data-preview-page="12"]')
    const status = dialog.getByTestId('pdf-preview-page-status')
    const firstCanvas = first.locator('canvas')
    await firstCanvas.waitFor()
    // The synthetic amount uses UniGB-UCS2-H and occupies its own band above the page label.
    assert(await firstCanvas.evaluate(canvas => {
      const left = Math.floor(canvas.width * 0.035)
      const top = Math.floor(canvas.height * 0.17)
      const width = Math.ceil(canvas.width * 0.18)
      const height = Math.ceil(canvas.height * 0.14)
      const pixels = canvas.getContext('2d').getImageData(left, top, width, height).data
      return pixels.some((channel, index) => index % 4 === 0 && channel < 128 && pixels[index + 3] > 128)
    }), 'Synthetic invoice amount is missing from the rendered PDF')
    assert.equal(await target.locator('canvas').count(), 0)
    assert.equal(await client.locator('[data-preview-page]').count(), 18)
    assert.equal(await dialog.getByRole('button', { name: '下一页', exact: true }).count(), 0)
    assert.equal((await mode.innerText()).trim(), mobile ? '图片预览' : '切换为图片预览')
    await assertPreviewToolbar(dialog, mode)
    assertStablePosition(await elementTop(frame), initialFrame.y, 'PDF surface after loading')
    assertStablePosition((await mode.boundingBox()).x, initialButton.x, 'PDF mode control after loading')
    await client.evaluate(element => {
      element.scrollTop = element.querySelector('[data-preview-page="12"]').offsetTop + 8
    })
    await target.locator('canvas').waitFor()
    assert.match(await status.textContent(), /12 \/ 18/)
    const initialPdfWidth = (await target.boundingBox()).width
    await dialog.getByRole('button', { name: '放大预览', exact: true }).press('Enter')
    await dialog.getByText('125%', { exact: true }).waitFor()
    await target.locator('canvas').waitFor()
    assert(Math.abs((await target.boundingBox()).width - initialPdfWidth * 1.25) < 2)
    assert.match(await status.textContent(), /12 \/ 18/)
    const readingPosition = () => client.evaluate(element => ({ top: element.scrollTop, height: element.scrollHeight }))
    const beforeSwitch = await readingPosition()
    await mode.press('Enter')
    const retry = target.getByRole('button', { name: '重试第 12 页', exact: true })
    await retry.waitFor()
    assert.equal((await mode.innerText()).trim(), mobile ? 'PDF 预览' : '切换为 PDF 预览')
    assert.deepEqual(await readingPosition(), beforeSwitch)
    assert(!pageRequests.includes(1) && !pageRequests.includes(18))
    assert(await mode.evaluate(element => element === document.activeElement))
    await assertPreviewToolbar(dialog, mode)
    const pageError = target.locator('.preview-page-error')
    await pageError.getByText('合成页面暂时无法读取', { exact: true }).waitFor()
    await pageError.getByRole('button', { name: '复制请求编号' }).waitFor()
    if (page.viewportSize().width === 320) {
      await retry.focus()
      const newTop = await client.evaluate(element => {
        element.scrollTop = element.querySelector('[data-preview-page="16"]').offsetTop + 8
        return element.scrollTop
      })
      await retry.waitFor({ state: 'detached' })
      await client.and(dialog.locator(':focus')).waitFor()
      assertStablePosition((await readingPosition()).top, newTop, 'Focus when the retry page scrolls out')
      await client.evaluate((element, top) => { element.scrollTop = top }, beforeSwitch.top)
      await retry.waitFor()
      assert.match(await pageError.innerText(), /synthetic-page-2/)
      assert.deepEqual(await readingPosition(), beforeSwitch)
    }
    const retryTop = await elementTop(retry)
    await retry.press('Enter')
    await retry.and(client.locator('[aria-busy="true"]')).waitFor()
    assertStablePosition(await elementTop(retry), retryTop, 'Page retry while loading')
    retryPage.resolve()
    await target.locator('img').waitFor()
    await client.and(dialog.locator(':focus')).waitFor()
    assert.deepEqual(await readingPosition(), beforeSwitch)
    await mode.press('Enter')
    await target.locator('canvas').waitFor()
    assert.deepEqual(await readingPosition(), beforeSwitch)
    await dialog.getByRole('button', { name: '缩小预览', exact: true }).press('Enter')
    await dialog.getByText('100%', { exact: true }).waitFor()
    await target.locator('canvas').waitFor()
    assert.match(await status.textContent(), /12 \/ 18/)
    assert.equal(await dialog.locator('iframe').count(), 0)
    await dialog.locator('.el-dialog__headerbtn').click()
    await waitForDialogClosed(dialog)
    if (page.viewportSize().width === 320) {
      const layout = '**/files/*/preview/layout'
      const releaseLayoutRetry = Promise.withResolvers()
      let layoutCalls = 0
      await page.route(layout, localRoute(new URL(page.url()).origin, async route => {
        layoutCalls += 1
        if (layoutCalls === 2) await releaseLayoutRetry.promise
        if (layoutCalls > 2) return route.continue()
        return route.fulfill(failure(503, 'SYNTHETIC_LAYOUT_UNAVAILABLE', '暂时无法读取票据页尺寸'))
      }))
      try {
        await page.route(contents, localRoute(new URL(page.url()).origin, route => route.fulfill(
          failure(503, 'SYNTHETIC_PDF_UNAVAILABLE', '暂时无法读取 PDF 原件'),
        )), { times: 1 })
        await source.click()
        await dialog.getByText('暂时无法读取 PDF 原件', { exact: true }).waitFor()
        await mode.press('Enter')
        const retryLayout = dialog.getByRole('button', { name: '重试预览', exact: true })
        await retryLayout.waitFor()
        await waitForDialogAnimation(dialog)
        const retryTop = await elementTop(retryLayout)
        const surfaceTop = await elementTop(frame)
        await retryLayout.press('Enter')
        await retryLayout.and(dialog.locator('[aria-busy="true"]:focus')).waitFor()
        assertStablePosition(await elementTop(retryLayout), retryTop, 'PDF layout retry while loading')
        releaseLayoutRetry.resolve()
        await retryLayout.and(dialog.locator(':focus:not([aria-busy="true"])')).waitFor()
        assertStablePosition(await elementTop(retryLayout), retryTop, 'PDF layout retry failed again')
        await retryLayout.press('Enter')
        await dialog.locator('[data-preview-page="1"] img').waitFor()
        await client.and(dialog.locator(':focus')).waitFor()
        await assertPreviewToolbar(dialog, mode)
        assertStablePosition(await elementTop(frame), surfaceTop, 'PDF layout retry recovered')
        await dialog.locator('.el-dialog__headerbtn').click()
        await waitForDialogClosed(dialog)
      } finally {
        releaseLayoutRetry.resolve()
        await page.unroute(layout)
      }

      const firstRead = Promise.withResolvers()
      const firstReadStarted = Promise.withResolvers()
      const failedRead = Promise.withResolvers()
      let switchReads = 0
      const slowOriginal = localRoute(new URL(page.url()).origin, async route => {
        switchReads += 1
        if (switchReads === 1) {
          firstReadStarted.resolve()
          await firstRead.promise
          return route.abort().catch(() => {})
        }
        if (switchReads === 2) {
          await failedRead.promise
          return route.fulfill(failure(503, 'SYNTHETIC_PDF_UNAVAILABLE', '切换时暂时无法读取 PDF'))
        }
        return route.continue()
      })
      await page.route(contents, slowOriginal)
      try {
        await source.click()
        await dialog.getByText('正在加载预览…', { exact: true }).waitFor()
        await firstReadStarted.promise
        await mode.press('Enter')
        await target.waitFor({ state: 'attached' })
        await client.evaluate(element => {
          element.scrollTop = element.querySelector('[data-preview-page="12"]').offsetTop + 8
        })
        await target.locator('img').evaluate(image => image.decode())
        const scroll = (await readingPosition()).top
        const readerTop = await elementTop(client)
        await mode.press('Enter')
        await mode.and(dialog.locator('[aria-busy="true"]')).waitFor()
        await target.locator('img').waitFor()
        assertStablePosition(await elementTop(client), readerTop, 'Reading position while switching to a slow PDF')
        failedRead.resolve()
        await dialog.getByText('切换时暂时无法读取 PDF', { exact: true }).waitFor()
        await target.locator('img').waitFor()
        assertStablePosition(await elementTop(client), readerTop, 'Reading position after switch failure')
        const retrySwitch = dialog.getByRole('button', { name: '重试预览', exact: true })
        await retrySwitch.press('Enter')
        await target.locator('canvas').waitFor()
        assertStablePosition((await readingPosition()).top, scroll, 'Reading scroll after retrying the mode switch')
        await client.and(dialog.locator(':focus')).waitFor()
        await dialog.locator('.el-dialog__headerbtn').click()
        await waitForDialogClosed(dialog)
      } finally {
        firstRead.resolve()
        failedRead.resolve()
        await page.unroute(contents, slowOriginal)
      }
    }
    const portrait = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 400
      canvas.height = 2500
      const context = canvas.getContext('2d')
      context.fillText('Synthetic receipt', 20, 20)
      return canvas.toDataURL('image/png').split(',')[1]
    })
    await page.route(contents, localRoute(new URL(page.url()).origin, route => route.fulfill({
      status: 200, contentType: 'image/png', body: Buffer.from(portrait, 'base64'),
    })), { times: 1 })
    await page.route(contents, localRoute(new URL(page.url()).origin, route => route.fulfill({
      status: 503, json: { requestId: 'synthetic-preview-smoke', error: { message: '票据读取超时，请重试' } },
    })), { times: 1 })
    const imageTrigger = page.locator('.material-preview:visible').filter({ hasText: '合成凭据.png' }).first()
    await imageTrigger.scrollIntoViewIfNeeded()
    const readingTop = await elementTop(imageTrigger)
    await imageTrigger.press('Enter')
    const imageDialog = page.getByRole('dialog', { name: '票据预览：合成凭据.png' })
    const previewError = imageDialog.locator('.receipt-preview-error')
    await previewError.getByText('票据读取超时', { exact: true }).waitFor()
    await previewError.getByRole('button', { name: '复制请求编号' }).waitFor()
    assert.match(await previewError.locator('.request-reference').innerText(), /synthetic-preview-smoke/)
    await waitForDialogAnimation(imageDialog)
    const imageSurface = imageDialog.locator('.document-preview-surface')
    const zoomIn = imageDialog.getByRole('button', { name: '放大预览', exact: true })
    const surfaceTop = await elementTop(imageSurface)
    const zoomTop = await elementTop(zoomIn)
    assert(await zoomIn.isDisabled())
    await previewError.getByRole('button', { name: '重试预览' }).press('Enter')
    const image = imageDialog.getByTestId('receipt-preview-page')
    await image.waitFor()
    await imageDialog.getByRole('region', { name: '票面预览', exact: true }).and(imageDialog.locator(':focus')).waitFor()
    assertStablePosition(await elementTop(imageSurface), surfaceTop, 'Image surface after recovery')
    assertStablePosition(await elementTop(zoomIn), zoomTop, 'Image zoom after recovery')
    assert.equal(await previewError.count(), 0)
    await image.evaluate(element => element.decode())
    const initialWidth = (await image.boundingBox()).width
    for (const [action, percentage] of [['缩小预览', 75], ['放大预览', 100], ['放大预览', 125]]) {
      await imageDialog.getByRole('button', { name: action, exact: true }).click()
      await imageDialog.getByText(`${percentage}%`, { exact: true }).waitFor()
      const width = (await image.boundingBox()).width
      assert(Math.abs(width - initialWidth * percentage / 100) < 2, `${percentage}% rendered at ${width}px from ${initialWidth}px`)
    }
    await imageDialog.locator('.el-dialog__headerbtn').click()
    await waitForDialogClosed(imageDialog)
    await imageTrigger.and(page.locator(':focus')).waitFor()
    assertStablePosition(await elementTop(imageTrigger), readingTop, 'Material list after closing the image preview')
    await page.waitForFunction(() => window.smokePreviewUrls.size === 0)
  } finally {
    content.resolve()
    retryPage.resolve()
    await page.unroute(contents, holdContent)
    await page.unroute(routePattern)
    await page.setViewportSize(viewport)
  }
  console.log(`PASS ${currentCase}`)
}

function workbookReadingPosition(trigger) {
  return trigger.evaluate(element => ({
    top: element.getBoundingClientRect().top, scroll: window.scrollY,
  }))
}

function emulateDingTalk(page, isMobile) {
  return page.evaluate(isMobile => Object.defineProperty(navigator, 'userAgent', {
    configurable: true, value: `${navigator.userAgent} ${isMobile ? 'Android' : 'Macintosh'} DingTalk/9.0.10`,
  }), isMobile)
}

function isWorkbookDownload(request) {
  return /\/api\/reimbursements\/drafts\/[^/]+\/excel-preview(?:-ticket)?$/.test(new URL(request.url()).pathname)
}

async function retryWorkbookPreviewInDingTalk(page) {
  currentCase = 'dingtalk-workbook-retry-320'
  const origin = new URL(page.url()).origin
  const workbookDownloads = '**/api/reimbursements/drafts/*/excel-preview{,-ticket}'
  const originalDownload = '**/api/reimbursements/drafts/*/excel-preview'
  const printPreview = '**/api/reimbursements/drafts/*/attachment-preview/excel'
  let downloadRequests = 0
  await page.route(workbookDownloads, localRoute(origin, route => {
    downloadRequests++
    return route.abort()
  }))
  const retryResponse = Promise.withResolvers()
  const releaseDownload = Promise.withResolvers()
  let requests = 0
  await page.route(printPreview, localRoute(origin, async route => {
    if (++requests === 1) {
      return route.fulfill(failure(503, 'SYNTHETIC_WORKBOOK_UNAVAILABLE', '合成报销单预览暂不可用'))
    }
    await retryResponse.promise
    return route.continue()
  }))
  const workbook = page.getByTestId('submission-attachments').getByRole('button', { name: '报销单.xlsx', exact: true })
  const dialog = page.getByRole('dialog', { name: '报销单.xlsx', exact: true })
  const reader = dialog.getByTestId('client-pdf-preview')
  try {
    await emulateDingTalk(page, true)
    await workbook.scrollIntoViewIfNeeded()
    const before = await workbookReadingPosition(workbook)
    await workbook.press('Enter')
    const download = dialog.getByRole('button', { name: '下载', exact: true })
    await dialog.getByText('合成报销单预览暂不可用', { exact: true }).waitFor()
    await waitForDialogAnimation(dialog)
    const retry = dialog.getByRole('button', { name: '重试预览', exact: true })
    const retryTop = await elementTop(retry)
    const downloadTop = await elementTop(download)
    const downloadStarted = Promise.withResolvers()
    await page.route(originalDownload, localRoute(origin, async route => {
      downloadStarted.resolve()
      await releaseDownload.promise
      return route.continue()
    }), { times: 1 })
    const downloadComplete = page.waitForEvent('download')
    await download.press('Enter')
    await downloadStarted.promise
    assert(await retry.isDisabled())
    assertStablePosition(await elementTop(retry), retryTop, 'Workbook retry during original download')
    releaseDownload.resolve()
    const downloaded = await downloadComplete
    assert(downloaded.suggestedFilename().endsWith('.xlsx'))
    await retry.and(dialog.locator(':enabled')).waitFor()
    await retry.press('Enter')
    await retry.and(dialog.locator(':focus[aria-busy="true"]')).waitFor()
    assertStablePosition(await elementTop(retry), retryTop, 'Workbook retry while loading')
    assertStablePosition(await elementTop(download), downloadTop, 'Workbook download during retry')
    retryResponse.resolve()
    await reader.and(dialog.locator(':focus')).waitFor()
    assertStablePosition(await elementTop(download), downloadTop, 'Workbook download after recovery')
    await reader.locator('[data-preview-page="1"] canvas').waitFor()
    await assertPreviewToolbar(dialog, download)
    assert.equal(downloadRequests, 0)
    await dialog.locator('.el-dialog__headerbtn').click()
    await dialog.waitFor({ state: 'hidden' })
    await workbook.and(page.locator(':focus')).waitFor()
    const after = await workbookReadingPosition(workbook)
    assertStablePosition(after.top, before.top, 'Workbook entrance after closing the preview')
    assertStablePosition(after.scroll, before.scroll, 'Review scroll after closing the workbook preview')
    console.log(`PASS ${currentCase}`)
  } finally {
    retryResponse.resolve()
    releaseDownload.resolve()
    await page.unroute(originalDownload)
    await page.unroute(workbookDownloads)
    await page.unroute(printPreview)
    await page.evaluate(() => { delete navigator.userAgent })
  }
}

async function prepareGeneratedAttachments(context, fixture, headers, kind) {
  const { path, proofId } = fixture.drafts[kind]
  const saved = await data(await context.request.get(path))
  const files = await data(await context.request.get(`${path}/files`))
  const input = structuredClone(saved.input)
  let revision = saved.revision
  const sourceId = input.items.find(item => item.sourceFileId)?.sourceFileId
  if (files.items.find(file => file.id === sourceId)?.ocrStatus === 'NOT_REQUESTED') {
    const recognized = await data(await context.request.post(`${path}/files/${sourceId}/ocr`, {
      headers, data: { expectedRevision: revision },
    }))
    revision = recognized.revision
  }
  input.items[0].paymentProofFileIds = [proofId]
  if (kind === 'travel') {
    const [approval] = saved.relatedApprovals
    assert(approval?.startDate && approval.endDate)
    // The synthetic approval and today's expense date can be in different months.
    const after = new Date(approval.endDate)
    after.setUTCDate(after.getUTCDate() + 1)
    const outside = after.toISOString().slice(0, 10)
    const dated = date => input.items.map(item => ({ ...item, date, displayDate: date }))
    const mismatch = await data(await context.request.put(path, {
      headers, data: { expectedRevision: revision, input: { ...input, items: dated(outside) } },
    }))
    revision = mismatch.revision
    const rejected = await context.request.post(`${path}/attachment-preview/bundle`, {
      headers, data: { expectedRevision: revision },
    })
    assert.equal(rejected.status(), 409)
    assert.equal((await rejected.json()).error.code, 'REIMBURSEMENT_TRAVEL_DATE_MISMATCH')
    input.items = dated(approval.startDate)
  }
  const { category, date, subjectValue } = input.items[0]
  input.items.push(...Array.from({ length: 66 }, (_, index) => ({
    category, date, displayDate: date, description: `合成费用明细 ${index + 1}`, amount: '1.00', receiptCount: 1,
    ...(subjectValue ? { subjectValue } : {}),
  })))
  await data(await context.request.put(path, { headers, data: { expectedRevision: revision, input } }))
}

async function previewGeneratedAttachments(context, fixture, csrfToken) {
  const headers = { 'X-CSRF-Token': csrfToken }
  await prepareGeneratedAttachments(context, fixture, headers, previewKind)
  const { width } = initialViewport
  const page = await context.newPage()
  try {
    currentCase = `generated-attachments-${width}`
    await page.goto(mobile ? '/m' : '/')
    await openKind(page, previewKind, mobile)
    if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /核对提交/ }).click()
    const attachments = page.getByTestId('submission-attachments')
    for (const [name, targetPage] of [['票据汇总.pdf', 12], ['报销单.xlsx', 2]]) {
      const failPageInfo = width === 320 && targetPage === 12
      if (failPageInfo) {
        await page.evaluate(number => {
          const postMessage = Worker.prototype.postMessage
          Worker.prototype.postMessage = function (message, ...args) {
            if (message?.action === 'GetPage' && message.data.pageIndex === number - 1) {
              Worker.prototype.postMessage = postMessage
              message = { ...message, data: { ...message.data, pageIndex: -1 } }
            }
            return postMessage.call(this, message, ...args)
          }
        }, targetPage)
      }
      const trigger = attachments.getByRole('button', { name, exact: true })
      const workbook = name.endsWith('.xlsx')
      const checkDingTalk = workbook && width !== 320
      let workbookPosition
      let automaticDownloads = 0
      const recordDownload = request => { if (isWorkbookDownload(request)) automaticDownloads++ }
      if (workbook) page.on('request', recordDownload)
      if (checkDingTalk) {
        await emulateDingTalk(page, mobile)
        await trigger.scrollIntoViewIfNeeded()
        workbookPosition = await workbookReadingPosition(trigger)
      }
      // A totals recalculation must not intercept the click. Check delivery before rendering.
      const path = fixture.drafts[previewKind].path + '/attachment-preview/' + (workbook ? 'excel' : 'bundle')
      const [preview] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === 'POST'),
        checkDingTalk ? trigger.press('Enter') : trigger.click(),
      ])
      await assertPdfPreview(preview, `Generate ${name} preview at ${width}px`)
      const dialog = page.getByRole('dialog', { name, exact: true })
      await dialog.waitFor()
      const reader = dialog.getByTestId('client-pdf-preview')
      await reader.waitFor()
      await reader.locator('[data-preview-page="1"] canvas').waitFor()
      const target = reader.locator(`[data-preview-page="${targetPage}"]`)
      await target.waitFor({ state: 'attached' })
      if (targetPage === 12) assert.equal(await target.locator('canvas').count(), 0)
      const download = dialog.getByRole('button', { name: '下载', exact: true })
      await assertPreviewToolbar(dialog, download)
      const before = await reader.evaluate((element, number) => {
        element.scrollTop = element.querySelector(`[data-preview-page="${number}"]`).offsetTop + 8
        return element.scrollTop
      }, targetPage)
      if (failPageInfo) {
        const retry = target.getByRole('button', { name: `重试第 ${targetPage} 页`, exact: true })
        await retry.press('Enter')
        await retry.waitFor({ state: 'detached' })
        await reader.and(dialog.locator(':focus')).waitFor()
      }
      await target.locator('canvas').waitFor()
      assert(before > 0)
      assertStablePosition(await reader.evaluate(element => element.scrollTop), before, 'Document scroll during rendering')
      if (width === 320) {
        await page.evaluate(number => {
          const getContext = HTMLCanvasElement.prototype.getContext
          HTMLCanvasElement.prototype.getContext = function (...args) {
            if (this.getAttribute('aria-label') === `PDF 第 ${number} 页`) {
              HTMLCanvasElement.prototype.getContext = getContext
              return null
            }
            return getContext.apply(this, args)
          }
        }, targetPage)
        await dialog.getByRole('button', { name: '放大预览', exact: true }).press('Enter')
        const retry = target.getByRole('button', { name: `重试第 ${targetPage} 页`, exact: true })
        await retry.waitFor()
        const cursor = await reader.evaluate(element => element.scrollTop)
        await assertPreviewToolbar(dialog, download)
        await retry.press('Enter')
        await retry.waitFor({ state: 'detached' })
        await reader.and(dialog.locator(':focus')).waitFor()
        assert.equal(await dialog.getByText('125%', { exact: true }).count(), 1)
        assertStablePosition(await reader.evaluate(element => element.scrollTop), cursor, 'Document scroll after retry')
      }
      if (workbook) {
        page.off('request', recordDownload)
        assert.equal(automaticDownloads, 0, 'Opening the workbook preview must not request the original file')
      }
      const [file] = await Promise.all([page.waitForEvent('download'), download.click()])
      assert(file.suggestedFilename().endsWith(workbook ? '.xlsx' : '.pdf'))
      const downloaded = await readFile(await file.path())
      assert.equal(downloaded.subarray(0, workbook ? 2 : 5).toString(), workbook ? 'PK' : '%PDF-')
      await dialog.locator('.el-dialog__headerbtn').click()
      await dialog.waitFor({ state: 'hidden' })
      await trigger.and(page.locator(':focus')).waitFor()
      if (workbookPosition) {
        const after = await workbookReadingPosition(trigger)
        assertStablePosition(after.top, workbookPosition.top, 'Workbook entrance after closing the preview')
        assertStablePosition(after.scroll, workbookPosition.scroll, 'Review scroll after closing the workbook preview')
        await page.evaluate(() => { delete navigator.userAgent })
      }
    }
    console.log(`PASS ${currentCase}`)
    if (width === 320) {
      await retryWorkbookPreviewInDingTalk(page)
      currentCase = 'attachment-revision-conflict-320'
      const { path } = fixture.drafts[previewKind]
      const saved = await data(await context.request.get(path))
      const input = structuredClone(saved.input)
      input.items[0].description = '另一页面已保存的合成费用说明'
      await data(await context.request.put(path, { headers, data: { expectedRevision: saved.revision, input } }))
      await attachments.getByRole('button', { name: '报销单.xlsx', exact: true }).press('Enter')
      await page.getByRole('dialog', { name: '报销单.xlsx', exact: true }).waitFor({ state: 'hidden' })
      const recovery = page.getByRole('button', { name: '核对最新报销内容', exact: true })
      await recovery.and(page.locator(':focus')).waitFor()
      assert(await recovery.evaluate(element => {
        const rect = element.getBoundingClientRect()
        return rect.top >= 0 && rect.bottom <= window.innerHeight
      }), 'Focused conflict recovery must be visible at 320 px')
      console.log(`PASS ${currentCase}`)
    }
  } catch (error) {
    await page.screenshot({ path: join(root, `${currentCase}.private.png`) }).catch(() => {})
    throw error
  } finally { await page.close() }
}

async function groupedMaterialActionsRemainVisible(page, draft) {
  currentCase = 'grouped-material-keyboard-focus-320'
  const origin = new URL(page.url()).origin
  const filesUrl = origin + draft.path + '/files'
  const names = [
    '合成付款材料-1.png',
    `合成住宿明细-${'差旅住宿明细逐项对照'.repeat(7)}.png`,
    '合成付款材料-3.png',
    '合成付款材料-4.png',
  ]
  let completedCount = 0
  const addPendingProofs = localRoute(origin, async route => {
    if (route.request().method() !== 'GET') return route.fallback()
    const response = await route.fetch()
    const payload = await response.json()
    const proof = payload.data.items.find(file => file.id === draft.proofId)
    assert(proof)
    for (const [index, name] of names.entries()) {
      payload.data.items.push({
        ...proof, id: `synthetic-review-material-${index}`, name, attachmentKind: 'other',
        ocrStatus: index < completedCount ? 'COMPLETE' : 'RUNNING',
        materialClassification: null,
      })
    }
    await route.fulfill({ response, json: payload })
  })
  await page.route(filesUrl, addPendingProofs)
  try {
    await page.goto('/m')
    await page.getByRole('radio', { name: '差旅报销', exact: true, checked: true }).waitFor({ state: 'attached' })
    await page.locator('.mobile-step-nav').getByRole('button', { name: /核对提交/ }).click()
    const checklist = page.getByTestId('material-checklist')
    const materialAction = index => checklist.getByRole('button', { name: `去处理 ${names[index]}`, exact: true })
    await materialAction(3).waitFor()
    const actions = await checklist.getByRole('button', { name: /^(去补齐|去处理) / }).all()
    assert(actions.length >= 5)
    const assertReadableAction = async action => {
      assert(await action.evaluate(button => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const box = button.getBoundingClientRect()
        const footer = document.querySelector('.mobile-step-footer-dock').getBoundingClientRect()
        const nav = document.querySelector('.mobile-step-nav').getBoundingClientRect()
        const notice = document.querySelector('.attention-notice--mobile')?.getBoundingClientRect()
        const label = button.closest('.material-checklist-row').querySelector('.material-checklist-detail')
        const start = new Range()
        start.setStart(label.firstChild, 0)
        start.setEnd(label.firstChild, 1)
        const firstLine = start.getBoundingClientRect()
        const top = nav.top <= 1 ? nav.bottom : 0
        const bottom = Math.min(footer.top, notice?.height ? notice.top : window.innerHeight)
        resolve(button === document.activeElement && box.top >= top - 1 && box.bottom <= bottom + 1
          && firstLine.top >= top - 1 && firstLine.bottom <= bottom + 1)
      })))), `Focused material or its action is obscured: ${await action.locator('..').innerText()}`)
    }
    await page.getByRole('button', { name: '查看关联审批', exact: true }).focus()
    for (const action of actions) {
      await page.keyboard.press('Tab')
      await assertReadableAction(action)
    }
    for (const action of actions.slice(0, -1).reverse()) {
      await page.keyboard.press('Shift+Tab')
      await assertReadableAction(action)
    }

    await materialAction(0).focus()
    await materialAction(1).locator('..').evaluate(row => {
      const nav = document.querySelector('.mobile-step-nav').getBoundingClientRect()
      window.scrollBy({ top: row.getBoundingClientRect().top - nav.height + 20, behavior: 'instant' })
    })
    await page.keyboard.press('Tab')
    await assertReadableAction(materialAction(1))

    completedCount = 2
    await materialAction(1).waitFor({ state: 'detached' })
    await assertReadableAction(materialAction(2))
    await page.keyboard.press('Tab')
    await assertReadableAction(materialAction(3))
    completedCount = 3
    await materialAction(2).waitFor({ state: 'detached' })
    await assertReadableAction(materialAction(3))
    await page.keyboard.press('Enter')
    await page.locator('[data-material-file-id="synthetic-review-material-3"]').and(page.locator(':focus')).waitFor()
  } finally {
    await page.unroute(filesUrl, addPendingProofs)
  }
  console.log(`PASS ${currentCase}`)
}

async function focusUploadIssue(page, mobile, png) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-upload-issue-focus`
  const files = '**/api/reimbursements/drafts/*/files*'
  const session = '**/api/me'
  const origin = new URL(page.url()).origin
  const home = mobile ? (page.viewportSize().width === 320 ? '/m/' : '/m') : '/'
  let settingsChecking = Promise.withResolvers()
  let settingsAllowed = Promise.withResolvers()
  let holdSettingsCheck = false
  const enableDelegation = localRoute(origin, async route => {
    if (holdSettingsCheck) {
      holdSettingsCheck = false
      settingsChecking.resolve()
      await settingsAllowed.promise
    }
    await sessionWithDelegation(route)
  })
  const uploading = Promise.withResolvers()
  const retryUpload = Promise.withResolvers()
  await page.route(session, enableDelegation)
  let pending = false
  let failStatusRead = false
  let attempts = 0
  await page.route(files, localRoute(origin, async route => {
    if (!new URL(route.request().url()).pathname.endsWith('/files')) return route.fallback()
    if (route.request().method() === 'POST') {
      await (++attempts === 1 ? uploading.promise : retryUpload.promise)
      pending = true
      return route.fulfill({ status: 504, json: {
        error: { code: 'SYNTHETIC_TIMEOUT', message: '材料上传超时，请重试' },
        requestId: 'synthetic-upload-timeout',
      } })
    }
    if (!pending) return route.fallback()
    if (failStatusRead) {
      failStatusRead = false
      return route.fulfill(failure(504, 'SYNTHETIC_TIMEOUT', '材料状态刷新超时', 'synthetic-material-refresh'))
    }
    const response = await route.fetch()
    const payload = await response.json()
    payload.data.pendingUploads = [{ id: 'synthetic-pending', name: '合成未完成文件.png', status: 'WRITING' }]
    return route.fulfill({ response, json: payload })
  }))
  try {
    if (home === '/m/') {
      // The production SPA fallback serves the same document without redirecting /m/.
      await page.route(origin + home, localRoute(origin, async route => {
        await route.fulfill({ response: await route.fetch({ url: origin + '/m' }) })
      }), { times: 1 })
    }
    await page.goto(home)
    await openKind(page, 'travel', mobile)
    if (mobile) {
      const doneStep = page.locator('.mobile-step-nav button.is-done').first()
      await assertColor(doneStep.locator('small'), 'color', 'rgb(103, 194, 58)')
      await assertColor(doneStep.locator('span'), 'color', 'rgb(255, 255, 255)')
    }
    const settingsLink = page.getByRole('link', { name: '系统设置', exact: true })
    if (home === '/m/') {
      holdSettingsCheck = true
      await settingsLink.click()
      await settingsChecking.promise
      await page.getByTestId('edit-expense-item').filter({ visible: true }).first().click()
      const editor = page.locator('.expense-item-editor:visible')
      const description = editor.getByRole('textbox', { name: '说明', exact: true })
      await description.fill('合成待保存说明')
      assert(await page.evaluate(() => {
        const event = new Event('beforeunload', { cancelable: true })
        window.dispatchEvent(event)
        return event.defaultPrevented
      }))
      settingsAllowed.resolve()
      await page.getByText('请先保存或关闭当前编辑窗口', { exact: true }).waitFor()
      assert.equal(await description.inputValue(), '合成待保存说明')
      assert.equal(new URL(page.url()).pathname, home)
      await editor.getByRole('button', { name: '取消', exact: true }).click()
      await editor.waitFor({ state: 'hidden' })
      settingsChecking = Promise.withResolvers()
      settingsAllowed = Promise.withResolvers()
    }
    const headerBottom = () => page.getByTestId('reimbursement-workspace-start')
      .evaluate(element => element.getBoundingClientRect().bottom + window.scrollY)
    const beforeUpload = await headerBottom()
    const upload = page.getByRole('button', { name: '上传报销材料', exact: true })
    await upload.focus()
    await page.keyboard.press('Tab')
    assert(await page.evaluate(() => !document.activeElement?.matches('input[type="file"]')))
    holdSettingsCheck = true
    await settingsLink.click()
    await settingsChecking.promise
    const chooser = page.waitForEvent('filechooser')
    await upload.click()
    await (await chooser).setFiles({ name: '合成失败文件.png', mimeType: 'image/png', buffer: png })
    await page.getByTestId('select-reimbursement-employee').getByText('材料处理中', { exact: true }).waitFor()
    assertStablePosition(await headerBottom(), beforeUpload, 'Delegation during receipt upload')
    const leaveNotice = page.getByText('请等待材料处理完成后重试', { exact: true })
    settingsAllowed.resolve()
    await leaveNotice.waitFor()
    assert.equal(new URL(page.url()).pathname, home)
    await leaveNotice.waitFor({ state: 'hidden' })
    uploading.resolve()
    const batch = page.getByTestId('batch-progress')
    const waiting = page.locator('[data-pending-uploads]')
    const retry = batch.getByRole('button', { name: '重试上传', exact: true })
    await retry.waitFor()
    const delegate = page.getByTestId('select-reimbursement-employee')
    await delegate.getByText('材料待处理', { exact: true }).waitFor()
    assertStablePosition(await headerBottom(), beforeUpload, 'Delegation after failed receipt upload')
    await retry.focus()
    if (mobile) await retry.evaluate(button => {
      const footer = document.querySelector('.mobile-step-footer-dock')
      window.scrollBy({ top: button.getBoundingClientRect().bottom - footer.getBoundingClientRect().top + 4, behavior: 'instant' })
    })
    const retryTop = await elementTop(retry)
    await page.keyboard.press('Enter')
    await delegate.getByText('材料处理中', { exact: true }).waitFor()
    const retryingBadge = batch.locator('.el-tag--primary').filter({ hasText: '重试中' })
    await assertColor(retryingBadge, 'color', 'rgb(23, 104, 205)')
    assert(await retry.evaluate(button => button === document.activeElement))
    assertStablePosition(await elementTop(retry), retryTop, 'Upload retry remains above the footer while pending')
    if (mobile) assert(await retry.evaluate(button => {
      const { left, width, top, height } = button.getBoundingClientRect()
      return button.contains(document.elementFromPoint(left + width / 2, top + height / 2))
    }))
    assertStablePosition(await headerBottom(), beforeUpload, 'Delegation while retrying receipt upload')
    retryUpload.resolve()
    await delegate.getByText('材料待处理', { exact: true }).waitFor()
    assert(await retry.evaluate(button => button === document.activeElement))
    assertStablePosition(await elementTop(retry), retryTop, 'Upload retry after another failure')
    assertStablePosition(await headerBottom(), beforeUpload, 'Delegation after failed upload retry')
    await assertColor(batch.locator('.request-reference'), 'color', 'rgb(146, 149, 155)')
    const retryBox = await retry.boundingBox()
    const removeBox = await batch.getByRole('button', { name: '移除', exact: true }).boundingBox()
    assert(retryBox && removeBox)
    assert.deepEqual([retryBox.width, retryBox.height], [removeBox.width, removeBox.height])
    await waiting.waitFor()
    const refreshMaterials = waiting.getByRole('button', { name: '刷新材料状态', exact: true })
    await refreshMaterials.evaluate(button => button.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await refreshMaterials.focus()
    const refreshTop = await elementTop(refreshMaterials)
    failStatusRead = true
    await page.keyboard.press('Enter')
    const refreshError = page.locator('.receipt-alert.actionable-alert').filter({ hasText: '材料状态刷新超时' })
    await refreshError.getByText('synthetic-material-refresh', { exact: true }).waitFor()
    assertStablePosition(await elementTop(refreshMaterials), refreshTop, 'Material status retry after a refresh failure')
    assert(await refreshMaterials.evaluate(button => button === document.activeElement))
    assert.equal(await page.locator('.short-notice:visible').count(), 0)
    await refreshMaterials.click()
    await refreshError.waitFor({ state: 'hidden' })
    const checklist = page.getByTestId('material-checklist')
    const failureNotice = checklist.getByTestId('local-upload-failure')
    for (const [action, target] of [['去处理失败文件', batch], ['去查看上传进度', waiting]]) {
      if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /核对提交/ }).click()
      await assertColor(failureNotice, 'background-color', 'rgb(253, 246, 236)')
      const preview = page.getByTestId(mobile ? 'mobile-excel-preview-button' : 'excel-preview-button')
      assert(await preview.isDisabled())
      const explanationId = await preview.getAttribute('aria-describedby')
      assert(explanationId)
      assert.match(await failureNotice.locator(`[id="${explanationId}"]`).innerText(), /有文件上传失败/)
      assert.equal(await page.locator('.excel-download-action:visible .field-error').count(), 0)
      await checklist.getByRole('button', { name: action, exact: true }).click()
      assert(await target.evaluate(element => element === document.activeElement), action)
    }
    pending = false
    const options = '**/api/oa/reimbursements/options*'
    await page.clock.install()
    await page.clock.fastForward(31_000)
    await page.route(options, localRoute(new URL(page.url()).origin, route => route.fulfill({
      status: 409,
      json: { error: { code: 'OA_TEMPLATE_SCHEMA_CHANGED', message: '合成 OA 模板字段变化' } },
    })), { times: 1 })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    const settings = page.getByRole('button', { name: '前往系统设置确认表单', exact: true })
    await settings.waitFor()
    const warningDetail = page.locator('.el-alert--warning .save-error-detail').filter({ hasText: '合成 OA 模板字段变化' })
    await assertColor(warningDetail, 'color', 'rgb(184, 130, 48)')
    assert(await retry.isDisabled())
    const recheck = page.getByRole('button', { name: '重新检查表单', exact: true })
    await page.route(options, localRoute(origin, route => route.fulfill(failure(
      409, 'OA_TEMPLATE_SCHEMA_CHANGED', '合成 OA 模板仍需确认',
    ))), { times: 1 })
    await recheck.click()
    await page.locator('[data-attention-target="options"]').getByText('合成 OA 模板仍需确认', { exact: true }).waitFor()
    assert.equal(await page.locator('.el-message:visible').count(), 0)
    const confirmation = page.locator('.el-message-box:visible')
    await settings.click()
    await confirmation.getByText(/舍弃本页未上传成功的文件/).waitFor()
    await confirmation.getByRole('button', { name: '保留本页', exact: true }).click()
    await confirmation.waitFor({ state: 'hidden' })
    assert.equal(new URL(page.url()).pathname, home)
    await batch.getByText('合成失败文件.png', { exact: true }).waitFor()
    await settings.click()
    await confirmation.getByRole('button', { name: '舍弃本页修改并前往设置', exact: true }).click()
    await page.waitForURL(mobile ? '/m/settings#oa-template-catalog' : '/admin/settings#oa-template-catalog')
  } finally {
    settingsAllowed.resolve()
    uploading.resolve()
    retryUpload.resolve()
    await page.unroute(session, enableDelegation)
    await page.unroute(files)
    await page.goto(mobile ? '/m' : '/')
  }
  console.log(`PASS ${currentCase}`)
}

async function focusAfterLastUploadRetry(page, png, draft, csrfToken) {
  currentCase = 'mobile-last-upload-retry-focus-320'
  await page.goto('/m')
  const files = '**/api/reimbursements/drafts/*/files*'
  const repeatFailure = Promise.withResolvers()
  const recovery = Promise.withResolvers()
  let attempts = 0
  await page.route(files, localRoute(new URL(page.url()).origin, async route => {
    const request = route.request()
    if (!new URL(request.url()).pathname.endsWith('/files') || request.method() !== 'POST') return route.fallback()
    attempts += 1
    if (attempts === 1) return route.fulfill(failure(422, 'INVALID_IMAGE', '合成图片无法解码'))
    if (attempts === 6) {
      await repeatFailure.promise
      return route.fulfill(failure(504, 'SYNTHETIC_TIMEOUT',
        '合成上传超时，服务未在规定时间内处理完本次文件，请稍后重试', 'browser-batch-timeout'))
    }
    if (attempts === 7) return route.fulfill(failure(409, 'REIMBURSEMENT_FILE_DUPLICATE', '该文件已上传'))
    if (attempts > 7) {
      await recovery.promise
      return route.fallback()
    }
    return route.fulfill(failure(504, 'SYNTHETIC_TIMEOUT', '合成上传超时'))
  }))
  try {
    await openKind(page, 'travel', true)
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: '上传报销材料', exact: true }).click()
    await (await chooser).setFiles(Array.from({ length: 5 }, (_, index) => ({
      name: `合成重试材料-${index + 1}.png`, mimeType: 'image/png',
      buffer: Buffer.concat([png, Buffer.from(`batch-retry-${index}`)]),
    })))
    const batch = page.getByTestId('batch-progress')
    const file = batch.getByTestId('batch-file').filter({ hasText: '合成重试材料-5.png' })
    const retry = file.getByRole('button', { name: '重试上传', exact: true })
    const ready = retry.and(file.locator('[aria-disabled="false"]'))
    const busy = retry.and(file.locator('[aria-busy="true"]'))
    await ready.waitFor()
    await retry.focus()
    await retry.evaluate(button => {
      const footer = document.querySelector('.mobile-step-footer-dock')
      window.scrollBy({ top: button.getBoundingClientRect().bottom - footer.getBoundingClientRect().top + 2, behavior: 'instant' })
    })
    const top = await elementTop(retry)
    const scroll = await page.evaluate(() => window.scrollY)
    await page.keyboard.press('Enter')
    await busy.waitFor()
    assertStablePosition(await elementTop(retry), top, 'Last retry action during upload')
    repeatFailure.resolve()
    await ready.waitFor()
    await file.getByText('browser-batch-timeout', { exact: true }).waitFor()
    assert(await retry.evaluate(button => {
      const footer = document.querySelector('.mobile-step-footer-dock')
      return button === document.activeElement && button.getBoundingClientRect().bottom <= footer.getBoundingClientRect().top
    }), 'The focused retry remains above the footer after the error grows')

    await page.keyboard.press('Enter')
    await batch.getByText('已跳过 1 份重复文件', { exact: true }).waitFor()
    await file.waitFor({ state: 'hidden' })
    assert(await batch.getByTestId('batch-end').evaluate(anchor => anchor === document.activeElement))
    await page.keyboard.press('Tab')
    assert(await page.evaluate(old => window.scrollY >= old - 32 && !document.activeElement?.closest('[data-testid="batch-file"]'), scroll),
      'Tab continues past a skipped file at the end of the batch')

    const remaining = batch.getByTestId('batch-file').filter({ hasText: '合成重试材料-4.png' })
    const remainingRetry = remaining.getByRole('button', { name: '重试上传', exact: true })
    await remainingRetry.focus()
    await page.keyboard.press('Enter')
    await remainingRetry.and(remaining.locator('[aria-busy="true"]')).waitFor()
    recovery.resolve()
    await remainingRetry.waitFor({ state: 'hidden' })
    const review = remaining.getByRole('button', { name: '去处理', exact: true })
    await review.waitFor()
    assert(await review.evaluate(button => button === document.activeElement))
    await page.keyboard.press('Tab')
    assert(await page.evaluate(() => !document.activeElement?.closest('[data-testid="batch-file"]')),
      'Tab continues past the last retry and does not return to the earlier file rows')
    await review.click()
    const material = page.locator('[data-material-file-id]').filter({ hasText: '合成重试材料-4.png' })
    await material.getByRole('button', { name: '确认用途', exact: true }).waitFor()
    assert(await material.evaluate(row => row === document.activeElement))

    const second = batch.getByTestId('batch-file').filter({ hasText: '合成重试材料-2.png' })
    for (const index of [1, 3, 2]) {
      const removed = batch.getByTestId('batch-file').filter({ hasText: `合成重试材料-${index}.png` })
      const remove = removed.getByRole('button', { name: '移除', exact: true })
      await remove.focus()
      await page.keyboard.press('Enter')
      await removed.waitFor({ state: 'hidden' })
      const destination = index === 2 ? remaining : second
      assert(await destination.evaluate(row => row === document.activeElement),
        'Removing a failed upload keeps keyboard focus on the nearby batch row')
    }
    const fileId = await material.getAttribute('data-material-file-id')
    const saved = await data(await page.request.get(draft.path))
    await data(await page.request.delete(`${draft.path}/files/${fileId}`, {
      headers: { 'X-CSRF-Token': csrfToken }, params: { expectedRevision: saved.revision },
    }))
  } finally {
    repeatFailure.resolve()
    recovery.resolve()
    await page.unroute(files)
  }
  console.log(`PASS ${currentCase}`)
}

async function approvalSelection(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-approval-selection`
  await openKind(page, 'general', false)
  if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /基本信息/ }).click()
  const reads = []
  let refreshFailure = null
  let failApprovalDetail = false
  let expireNextContinuation = false
  const browse = '**/api/oa/general-approvals?*'
  const routeBrowse = async route => {
    const url = new URL(route.request().url())
    if (expireNextContinuation && url.searchParams.has('cursor')) {
      expireNextContinuation = false
      return route.fulfill({ status: 422, json: { success: false, error: {
        code: 'GENERAL_APPROVAL_SEARCH_CURSOR_EXPIRED', message: '审批续查进度已过期，请重试查询',
      } } })
    }
    if (failApprovalDetail && url.searchParams.get('refresh') === 'true') {
      failApprovalDetail = false
      return route.fallback({ headers: {
        ...route.request().headers(), 'x-request-id': 'synthetic-browser-detail-timeout',
      } })
    }
    if (!refreshFailure || url.searchParams.get('refresh') !== 'true') return route.fallback()
    const { reasons, requestId } = refreshFailure
    refreshFailure = null
    await route.fulfill({ json: { success: true, data: {
      items: [], complete: false,
      reused: true,
      queryPolicy: { revision: 'synthetic-other-category-changed', restricted: true, excludedTemplateCount: 1 },
      incompleteReasons: reasons, batchIncompleteReasons: reasons, requestId,
    } } })
  }
  const onResponse = response => {
    const url = new URL(response.url())
    if (url.pathname === '/api/oa/general-approvals') {
      reads.push({ code: url.searchParams.get('processCode'), refresh: url.searchParams.get('refresh'),
        cursor: url.searchParams.get('cursor'), status: response.status(),
        data: response.json().then(body => body.data) })
    }
  }
  page.on('response', onResponse)
  await page.route(browse, routeBrowse)
  try {
    let section
    const expand = async () => {
      section = page.getByTestId('general-approval-section')
      await expandGeneralApprovals(section)
      await section.locator('.approval-category-filter input:not(:disabled)').waitFor()
    }
    const waitForResults = async () => {
      await section.and(page.locator('[aria-busy="false"]')).waitFor()
      assert.equal(await section.locator('.travel-query-alert').count(), 0)
    }
    const choose = async name => {
      await section.locator('.approval-category-filter .el-select:visible').click()
      assert.equal(await page.getByRole('option', { name: '全部审批单', exact: true }).count(), 0)
      await page.getByRole('option', { name, exact: true }).click()
      await waitForResults()
    }
    const save = async (row, keyboard = false) => {
      const checkbox = row.locator('input[type="checkbox"]:enabled')
      await checkbox.waitFor({ state: 'attached' })
      const response = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().includes('/general-approvals'))
      if (keyboard) await checkbox.press('Space')
      else await row.locator('strong').click()
      assert((await response).ok())
    }
    await expand()
    await waitForResults()
    assert.equal(await section.locator('.approval-query-empty').count(), 0)
    assert.equal(reads.length, 1)
    assert.equal(reads[0].code, null)
    assert.deepEqual((await reads[0].data).items, [])
    await choose('合成采购申请')
    assert.equal(await section.getByTestId('general-approval-query-count').count(), 0)
    assert.equal(await section.getByText(/已复用近/).count(), 0)
    const purchaseReads = reads.slice(1)
    assert(purchaseReads.length >= 2, 'The browser must follow the signed continuation automatically')
    assert.equal(new Set(purchaseReads.map(read => read.code)).size, 1)
    assert(purchaseReads.every(read => read.code))
    const items = (await Promise.all(purchaseReads.map(read => read.data))).flatMap(read => read.items)
    assert.equal(new Set(items.map(item => item.processInstanceId)).size, 121)
    assert(items.some(item => item.status === 'RUNNING'))
    assert(items.some(item => item.status === 'TERMINATED'))
    assert(items.some(item => item.result === 'refuse'))
    for (const [state, color] of [
      ['is-running', 'rgb(23, 104, 205)'],
      ['is-approved', 'rgb(33, 132, 90)'],
      ['is-refused', 'rgb(196, 86, 86)'],
      ['is-terminated', 'rgb(184, 130, 48)'],
    ]) {
      await assertColor(section.locator(`.approval-row-status.${state}`).first(), 'color', color)
    }
    const beforeKeyword = reads.length
    if (mobile) await section.getByRole('button', { name: '筛选审批', exact: true }).click()
    await section.getByText(/单次最多 30 天，可查近 365 天/).waitFor()
    const keyword = section.getByLabel('搜索本人审批', { exact: true })
    await keyword.fill('synthetic-search-042')
    await keyword.press('Enter')
    assert.equal(await section.locator('.travel-approval-row').count(), 1)
    assert.equal(reads.length, beforeKeyword)
    await keyword.fill('')
    const beforeRefresh = reads.length
    const firstTitle = await section.locator('.travel-approval-row strong').first().innerText()
    const viewport = page.viewportSize()
    if (mobile) await page.setViewportSize({ width: 320, height: 568 })
    refreshFailure = { reasons: ['detail', 'timeout'], requestId: 'synthetic-refresh-timeout' }
    await section.getByRole('button', { name: '查询审批', exact: true }).click()
    await section.getByText(/请求编号 synthetic-refresh-timeout/).waitFor()
    assert(await section.getByText(firstTitle, { exact: true }).isVisible())
    assert.equal(reads[beforeRefresh].refresh, 'true')
    const retry = section.getByRole('button', { name: '重试查询', exact: true })
    const retryPending = Promise.withResolvers()
    await page.route(browse, async route => {
      await retryPending.promise
      return route.fulfill({ json: { success: true, data: {
        items: [], complete: false, reused: true, incompleteReasons: ['detail', 'timeout'],
        batchIncompleteReasons: ['detail', 'timeout'], requestId: 'synthetic-repeat-timeout',
      } } })
    }, { times: 1 })
    const firstRow = section.locator('.travel-approval-row').first()
    await retry.scrollIntoViewIfNeeded()
    await retry.focus()
    const retryTop = await elementTop(retry)
    const firstRowTop = await elementTop(firstRow)
    try {
      await page.keyboard.press('Enter')
      await retry.and(section.locator('[aria-busy="true"]')).waitFor()
      assert(await retry.evaluate(button => button === document.activeElement))
      assert(await section.getByText(/请求编号 synthetic-refresh-timeout/).isVisible())
      assert(await firstRow.isVisible())
      assertStablePosition(await elementTop(retry), retryTop, 'Partial approval retry during loading')
      assertStablePosition(await elementTop(firstRow), firstRowTop, 'First approval during a partial retry')
    } finally { retryPending.resolve() }
    await section.getByText(/请求编号 synthetic-repeat-timeout/).waitFor()
    assert(await retry.evaluate(button => button === document.activeElement))
    if (mobile) await retry.evaluate(button => {
      window.scrollBy({ top: button.getBoundingClientRect().top - 115, behavior: 'instant' })
    })
    const recoveryRowTop = await elementTop(firstRow)
    await page.keyboard.press('Enter')
    await waitForResults()
    await page.waitForFunction(() => Boolean(document.activeElement?.closest('[data-testid="general-approval-section"]')))
    if (mobile) {
      assertStablePosition(await elementTop(firstRow), recoveryRowTop, 'Approval reading position on recovery')
      assert(await section.evaluate(element => {
        const focus = document.activeElement
        const box = (focus.closest('label.el-checkbox') ?? focus).getBoundingClientRect()
        const navigation = element.closest('main').querySelector('.mobile-step-nav')
        return box.top >= navigation.getBoundingClientRect().bottom && box.bottom <= innerHeight
      }))
    }
    assert.equal(reads[beforeRefresh + 1].refresh, null)
    assert(await section.getByText(firstTitle, { exact: true }).isVisible())
    if (mobile) await page.setViewportSize(viewport)

    const approvalReads = async () => {
      const response = await page.request.get('/__browser_smoke__')
      assert(response.ok())
      return (await response.json()).approvalReads
    }
    const beforeDetailFailure = await approvalReads()
    failApprovalDetail = true
    await section.getByRole('button', { name: '查询审批', exact: true }).click()
    await section.getByText(/请求编号 synthetic-browser-detail-timeout/).waitFor()
    assert(await section.getByText(firstTitle, { exact: true }).isVisible())
    const afterDetailFailure = await approvalReads()
    assert.equal(afterDetailFailure.lists - beforeDetailFailure.lists, 7)
    assert.equal(afterDetailFailure.details - beforeDetailFailure.details, 122)
    const beforeDetailRetry = reads.length
    await section.getByRole('button', { name: '重试查询', exact: true }).click()
    await waitForResults()
    const detailRetryResults = await Promise.all(reads.slice(beforeDetailRetry).map(read => read.data))
    assert(detailRetryResults.some(result => result.reused))
    const afterDetailRetry = await approvalReads()
    assert.equal(afterDetailRetry.lists, afterDetailFailure.lists)
    // Retry the failed detail and recheck the foreign instance, which cannot be cached.
    assert.equal(afterDetailRetry.details - afterDetailFailure.details, 2)
    await keyword.fill('synthetic-search-042')
    await keyword.press('Enter')
    await section.getByText('合成采购审批 042', { exact: true }).waitFor()
    await keyword.fill('')

    const beforeLimit = reads.length
    refreshFailure = { reasons: ['limit'], requestId: 'synthetic-approval-limit' }
    await section.getByRole('button', { name: '查询审批', exact: true }).click()
    await section.getByText(/请求编号 synthetic-approval-limit/).waitFor()
    assert(await section.getByText(/请缩小日期范围后再查询/).isVisible())
    assert(await section.getByText(firstTitle, { exact: true }).isVisible())
    assert.equal(await section.getByRole('button', { name: '重试查询', exact: true }).count(), 0)
    assert.equal(reads.length, beforeLimit + 1)
    const first = section.locator('.travel-approval-row').first()
    const title = await first.locator('strong').innerText()
    await save(first)
    const beforeExpiry = reads.length
    expireNextContinuation = true
    await section.getByRole('button', { name: '查询审批', exact: true }).click()
    await waitForResults()
    const expiryReads = reads.slice(beforeExpiry)
    assert.equal(expiryReads[0].refresh, 'true')
    assert.equal(expiryReads[1].status, 422)
    assert(expiryReads[1].cursor)
    assert.equal(expiryReads[2].cursor, null)
    assert.equal(expiryReads[2].refresh, null)
    assert(await section.locator('.travel-approval-row')
      .filter({ has: page.getByText(title, { exact: true }) }).getByRole('checkbox').isChecked())
    await choose('合成出差申请')
    assert.notEqual(reads.at(-1).code, purchaseReads[0].code)
    const selected = section.locator('.travel-approval-row').filter({ has: page.getByText(title, { exact: true }) })
    await selected.getByText('已关联 · 不在当前查询结果中', { exact: true }).waitFor()
    assert(await selected.getByRole('checkbox').isChecked())
    await page.reload()
    await openKind(page, 'general', false)
    if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /基本信息/ }).click()
    await expand()
    await choose('合成采购申请')
    const restored = section.locator('.travel-approval-row').filter({ has: page.getByText(title, { exact: true }) })
    assert(await restored.getByRole('checkbox').isChecked())
    if (mobile) {
      await page.setViewportSize({ width: 320, height: 568 })
      await section.getByRole('button', { name: '筛选审批', exact: true }).click()
    }
    const dates = section.locator('.approval-query-range input')
    const popper = page.locator('.approval-query-picker:visible')
    const isApprovalQuery = request => new URL(request.url()).pathname === '/api/oa/general-approvals'
    const dateQueries = []
    const onRequest = request => { if (isApprovalQuery(request)) dateQueries.push(new URL(request.url())) }
    page.on('request', onRequest)
    try {
      await dates.first().click()
      const day = popper.locator('.el-date-range-picker__content:visible').first()
        .locator('td.available:not(.disabled):not(.prev-month):not(.next-month)').first()
      await day.click()
      await day.click()
      await popper.waitFor({ state: 'hidden' })
      const [from, to] = await dates.evaluateAll(inputs => inputs.map(input => input.value))
      assert(from && from === to)
      assert.equal(dateQueries.length, 0)
      assert.match(await section.getByTestId('general-approval-query-count').innerText(), /^上次查询找到/)
      assert.equal(await section.locator('.travel-query-alert').count(), 0)
      assert(await restored.getByRole('checkbox').isChecked())

      const response = page.waitForResponse(result => isApprovalQuery(result.request()))
      await section.getByRole('button', { name: '查询审批', exact: true }).click()
      assert((await response).ok())
      await waitForResults()
      assert.equal(dateQueries[0].searchParams.get('from'), from)
      assert.equal(dateQueries[0].searchParams.get('to'), to)
      assert(await restored.getByRole('checkbox').isChecked())
    } finally {
      page.off('request', onRequest)
      if (mobile) await page.setViewportSize(viewport)
    }
    await save(restored, true)
  } finally {
    page.off('response', onResponse)
    await page.unroute(browse, routeBrowse)
  }
  console.log(`PASS ${currentCase}`)
}

async function travelApprovalClickKeepsScroll(page) {
  currentCase = 'desktop-partially-visible-travel-approval'
  await openKind(page, 'travel', false)
  const row = page.getByTestId('travel-approval-section').locator('.travel-approval-row').first()
  const checkbox = row.getByRole('checkbox')
  await row.locator('input:not(:disabled)').waitFor({ state: 'attached' })
  const original = await checkbox.isChecked()
  for (const checked of [!original, original]) {
    const point = await row.evaluate(element => {
      const control = element.querySelector('label')
      // Let only the bottom edge of the hit area show at the top of the viewport.
      window.scrollBy(0, control.getBoundingClientRect().bottom - 8)
      const bounds = control.getBoundingClientRect()
      const x = bounds.left + bounds.width / 2
      const y = bounds.bottom - 4
      return { x, y, position: window.scrollY, partiallyVisible: bounds.top < 0
        && control.contains(document.elementFromPoint(x, y)) }
    })
    assert(point.partiallyVisible && point.position > 0)
    const saved = page.waitForResponse(response => response.request().method() === 'PUT'
      && new URL(response.url()).pathname.endsWith('/related-approvals'))
    await page.mouse.click(point.x, point.y)
    assert((await saved).ok())
    await row.locator('input:not(:disabled)').waitFor({ state: 'attached' })
    assert.equal(await checkbox.isChecked(), checked)
    const after = await page.evaluate(() => window.scrollY)
    assert(Math.abs(after - point.position) <= 2, `Approval selection moved the page from ${point.position} to ${after}`)
  }
  console.log(`PASS ${currentCase}`)
}

async function travelApprovalFiltering(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-travel-approval-filtering`
  await openKind(page, 'travel', false)
  const viewport = page.viewportSize()
  if (mobile) {
    await page.setViewportSize({ ...viewport, height: 568 })
    await page.locator('.mobile-step-nav').getByRole('button', { name: /核对提交/ }).click()
  }
  await page.getByRole('button', { name: '查看关联审批' }).press('Enter')
  const heading = page.locator('#travel-approval-heading')
  if (mobile) {
    await page.waitForFunction(() => {
      const title = document.getElementById('travel-approval-heading')
      const top = title.getBoundingClientRect().top
      return top <= parseFloat(getComputedStyle(title).scrollMarginTop) + 1
        || window.scrollY + innerHeight >= document.documentElement.scrollHeight - 1
    })
    assert(await elementTop(heading) >= (await page.locator('.mobile-step-nav').boundingBox()).height)
    await page.setViewportSize(viewport)
  }
  assert(await heading.evaluate(el => el === document.activeElement))
  const section = page.getByTestId('travel-approval-section')
  if (mobile) await section.getByRole('button', { name: '筛选审批', exact: true }).click()
  await section.getByText(/单次最多 30 天，可查近 365 天/).waitFor()
  const query = section.getByRole('button', { name: '查询审批', exact: true })
  await query.waitFor()
  const feedback = section.locator('.approval-query-feedback')
  const assertNoRangeNotice = async () => {
    assert.equal(await feedback.locator('.travel-query-alert').count(), 0)
    assert.equal(await feedback.evaluate(element => element.getBoundingClientRect().height), 0)
  }
  await assertNoRangeNotice()
  const calls = []
  const isTravelQuery = request => new URL(request.url()).pathname === '/api/oa/travel-approvals'
  const onRequest = request => { if (isTravelQuery(request)) calls.push(new URL(request.url())) }
  const browse = /\/api\/oa\/travel-approvals(?:\?.*)?$/u
  let supplyUnavailable = true
  const routeUnavailable = localRoute(new URL(page.url()).origin, async route => {
    if (!supplyUnavailable) return route.fallback()
    supplyUnavailable = false
    const response = await route.fetch()
    const envelope = await response.json()
    envelope.data.items.push({
      ...envelope.data.items[0], processInstanceId: 'synthetic-unavailable-travel',
      businessId: 'synthetic-unavailable-travel', title: '合成不可选审批',
      unavailableReason: '所属公司与已选审批不同',
    })
    await route.fulfill({ response, json: envelope })
  })
  page.on('request', onRequest)
  await page.route(browse, routeUnavailable)
  try {
    const keyword = section.getByRole('textbox', { name: '搜索出差审批' })
    await keyword.fill('没有匹配的合成关键词')
    await keyword.press('Enter')
    await assertColor(
      section.locator('.travel-approval-row.is-selected .approval-business-id'), 'color', 'rgb(140, 141, 148)',
    )
    assert.equal(calls.length, 0)
    const response = page.waitForResponse(result => isTravelQuery(result.request()))
    await query.click()
    const queryResult = await response
    assert.equal(queryResult.ok(), true)
    const { data: { queryWindow } } = await queryResult.json()
    assert.equal((Date.parse(queryWindow.to) - Date.parse(queryWindow.from)) / 86_400_000, 29)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].searchParams.has('q'), false)
    assert.equal(await keyword.inputValue(), '没有匹配的合成关键词')
    await keyword.fill('')
    await assertColor(section.locator('.approval-unavailable-reason')
      .filter({ hasText: '所属公司与已选审批不同' }).first(), 'color', secondaryTextColor)
    await assertNoRangeNotice()

    if (mobile) await page.setViewportSize({ width: 320, height: viewport.height })
    const picker = section.locator('.approval-query-range')
    const dates = picker.locator('input')
    assert.deepEqual(await dates.evaluateAll(inputs => inputs.map(input => input.readOnly)), [true, true])
    assert.equal(await picker.locator('button').count(), 0)
    const popper = page.locator('.approval-query-picker:visible')
    const calendars = popper.locator('.el-date-range-picker__content:visible')
    const first = new Date(`${queryWindow.from}T00:00:00Z`)
    first.setUTCMonth(first.getUTCMonth() - 1, 15)
    const lastAllowed = new Date(first.getTime() + 29 * 86_400_000)
    const firstDisallowed = new Date(first.getTime() + 30 * 86_400_000)
    const dayCell = (calendar, day) => calendar.locator('td:not(.prev-month):not(.next-month)')
      .filter({ hasText: new RegExp(`^${day.getUTCDate()}$`) })
    const openCalendar = async () => {
      await dates.first().click()
      await popper.waitFor()
      const box = await popper.boundingBox()
      assert(box && box.x >= 0 && box.x + box.width <= page.viewportSize().width)
      assert.equal(await calendars.count(), mobile ? 1 : 2)
      assert.equal(await popper.locator('.el-picker-panel__sidebar').count(), 0)
      await calendars.first().locator('button.arrow-left').click()
      await dayCell(calendars.first(), first).click()
      if (mobile) await calendars.first().locator('button.arrow-right').click()
    }
    await openCalendar()
    const disabledDate = dayCell(calendars.last(), firstDisallowed)
    assert.match(await disabledDate.getAttribute('class'), /\bdisabled\b/)
    await disabledDate.hover()
    await assertColor(disabledDate.locator('.el-date-table-cell'), 'background-color', 'rgb(244, 244, 245)')
    await assertColor(disabledDate.locator('.el-date-table-cell__text'), 'color', 'rgb(168, 171, 178)')
    assert(!String(await dayCell(calendars.last(), lastAllowed).getAttribute('class')).includes('disabled'))
    await keyword.click()
    await popper.waitFor({ state: 'hidden' })
    assert.deepEqual(await dates.evaluateAll(inputs => inputs.map(input => input.value)), [queryWindow.from, queryWindow.to])
    assert.equal(calls.length, 1)

    const titleHeight = await section.locator('.travel-approval-heading-row').evaluate(element => element.getBoundingClientRect().height)
    await openCalendar()
    await dayCell(calendars.last(), lastAllowed).click()
    await popper.waitFor({ state: 'hidden' })
    await dates.first().click()
    const selectedDate = calendars.first().locator('td.in-range:not(.start-date, .end-date, .disabled, .prev-month, .next-month)').first()
    await assertColor(selectedDate.locator('.el-date-table-cell'), 'background-color', 'rgb(224, 239, 254)')
    await assertColor(selectedDate.locator('.el-date-table-cell__text'), 'color', 'rgb(23, 104, 205)')
    await keyword.click()
    await popper.waitFor({ state: 'hidden' })
    assert.equal(calls.length, 1)
    await assertNoRangeNotice()
    const previousResults = section.getByText(/上次查询结果/)
    await previousResults.waitFor()
    const bounds = await previousResults.boundingBox()
    assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize().width)
    const currentTitleHeight = await section.locator('.travel-approval-heading-row').evaluate(element => element.getBoundingClientRect().height)
    assertStablePosition(currentTitleHeight, titleHeight, 'Approval heading after editing dates')
    const customResponse = page.waitForResponse(result => isTravelQuery(result.request()))
    await query.click()
    assert((await customResponse).ok())
    assert.equal(calls[1].searchParams.get('from'), first.toISOString().slice(0, 10))
    assert.equal(calls[1].searchParams.get('to'), lastAllowed.toISOString().slice(0, 10))
    await assertNoRangeNotice()

    await picker.hover()
    await picker.locator('.el-range__close-icon').click()
    assert.deepEqual(await dates.evaluateAll(inputs => inputs.map(input => input.value)), [queryWindow.from, queryWindow.to])
    assert.equal(calls.length, 2)
  } finally {
    page.off('request', onRequest)
    await page.unroute(browse, routeUnavailable)
    if (mobile) await page.setViewportSize(viewport)
  }
  console.log(`PASS ${currentCase}`)
}

async function unknownRoute(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-unknown-route-${page.viewportSize().width}`
  const home = mobile ? '/m' : '/'
  const missing = mobile ? '/m/synthetic/missing' : '/synthetic/missing'
  await page.goto(missing)
  const heading = page.getByRole('heading', { name: '页面不存在', exact: true })
  await heading.waitFor()
  await page.reload()
  await heading.waitFor()
  await page.getByRole('link', { name: '返回报销', exact: true }).click()
  await page.waitForURL(url => url.pathname === home)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  console.log(`PASS ${currentCase}`)
}

// Count what the cold workspace actually loads, including module preloads and
// any early dynamic imports. The fixture server itself serves uncompressed files.
async function checkStartupAssets(page, resources) {
  const entry = await page.locator('script[type=module][src]').evaluate(script => script.src)
  const sizes = { entry: 0, scripts: 0, styles: 0 }
  for (const url of resources) {
    const { origin, pathname } = new URL(url)
    if (origin !== new URL(page.url()).origin || !/\.(m?js|css)$/.test(pathname)) continue
    assert.match(pathname, /^\/assets\/[^/]+$/, 'Expected a local Vite asset')
    assert.doesNotMatch(pathname, /\/(GeneralApprovalPicker|OaSubmissionStatus|SubmittedReimbursement)-/,
      'A travel draft should not fetch ordinary expense approvals or submission panels')
    const asset = join(repository, 'frontend/dist', pathname)
    const bytes = await readFile(asset)
    let size = bytes.length
    if (size >= 1024) {
      const compressed = await readFile(`${asset}.gz`)
      assert(gunzipSync(compressed).equals(bytes), `Stale gzip asset: ${pathname}`)
      size = compressed.length
    }
    if (url === entry) sizes.entry = size
    sizes[pathname.endsWith('.css') ? 'styles' : 'scripts'] += size
  }
  console.log(`Startup assets (${page.viewportSize().width}px, built gzip bytes)`, sizes)
  assert(sizes.entry > 0 && sizes.entry <= 250_000, 'Check the main script and its new dependencies')
  assert(sizes.scripts <= 375_000, 'Check scripts loaded before the first workspace action')
  assert(sizes.styles > 0 && sizes.styles <= 55_000, 'Check initial stylesheets')
}

async function stableReimbursementHeader(page, mobile, draftPath) {
  currentCase = `reimbursement-header-stability-${page.viewportSize().width}`
  const readiness = '**/api/ready'
  let releaseCheck
  const holdCheck = new Promise(resolve => { releaseCheck = resolve })
  const retryCheck = Promise.withResolvers()
  const failCheckAgain = Promise.withResolvers()
  const draftRead = Promise.withResolvers()
  let checks = 0
  const readinessRoute = localRoute(new URL(page.url()).origin, async route => {
    if (++checks > 2) {
      await retryCheck.promise
      return route.continue()
    }
    await (checks === 1 ? holdCheck : failCheckAgain.promise)
    return route.fulfill({ status: 503, json: {
      success: false, error: { code: 'SERVICE_UNAVAILABLE', message: '合成服务未就绪' },
    } })
  })
  const draft = localRoute(new URL(page.url()).origin, async route => {
    if (route.request().method() === 'GET') await draftRead.promise
    return route.continue()
  })
  await page.route(readiness, readinessRoute)
  await page.route(draftPath, draft)
  // Listen outside the page. The retry scenarios install a clock that also
  // replaces the context's Performance API on the 320px page.
  const resources = new Set()
  const trackAsset = request => {
    if (['script', 'stylesheet'].includes(request.resourceType())) resources.add(request.url())
  }
  page.on('request', trackAsset)
  try {
    await page.goto(mobile ? '/m' : '/')
    const actions = page.locator('.hero-links').filter({ hasText: '系统设置' })
    await actions.getByRole('button', { name: '报销记录', exact: true }).waitFor()
    const labelGaps = await actions.evaluate(nav => {
      const labels = Array.from(nav.querySelectorAll(':scope > .hero-link'), action => {
        const range = document.createRange()
        range.selectNodeContents(action)
        return range.getBoundingClientRect()
      })
      return labels.slice(1).map((label, index) => label.left - labels[index].right)
    })
    assert.equal(labelGaps.length, 2)
    assertStablePosition(labelGaps[0], labelGaps[1], 'Spacing between header action labels')
    const loading = await actions.boundingBox()
    assert(loading)
    const assertStable = async state => {
      const position = await actions.boundingBox()
      assert(position && Math.abs(position.x - loading.x) <= 1 && Math.abs(position.y - loading.y) <= 1,
        `Reimbursement header shifted in ${state}: ${JSON.stringify({ loading, position })}`)
    }
    releaseCheck()
    await page.getByText('服务暂不可用', { exact: true }).waitFor()
    await assertStable('unavailable')
    const notice = mobile ? page.getByTestId('mobile-workspace-notice') : page.locator('.hero-service-status')
    const retry = notice.getByRole('button', { name: '重新检查服务', exact: true })
    const serviceMessage = notice.getByText('服务暂不可用', { exact: true })
    const assertNoticeActionOnSameLine = async () => {
      const [message, action] = await Promise.all([serviceMessage.boundingBox(), retry.boundingBox()])
      assert(message && action)
      assert(action.x >= message.x + message.width, 'Service action is to the right of the message')
      assertStablePosition(action.y + action.height / 2, message.y + message.height / 2, 'Service action centered on the message')
    }
    await assertNoticeActionOnSameLine()
    await retry.hover()
    await assertColor(retry, 'color', actionHoverBlue)
    const assertNoticeAlignment = async () => {
      const toast = await notice.boundingBox()
      const hero = await page.getByTestId('reimbursement-workspace-start').boundingBox()
      assert(toast && hero)
      assertStablePosition(toast.x, hero.x, 'Service notice left edge')
      assertStablePosition(toast.x + toast.width, hero.x + hero.width, 'Service notice right edge')
    }
    if (mobile) await assertNoticeAlignment()
    const retryTop = await elementTop(retry)
    draftRead.resolve()
    const basics = page.getByTestId('reimbursement-basics-card')
    await basics.waitFor()
    const loadingCardTop = await elementTop(basics)
    if (mobile) {
      await page.waitForFunction(() => Boolean(document.querySelector('main')?.style.getPropertyValue('--mobile-footer-height')))
      await assertNoticeAlignment()
      await page.waitForFunction(() => parseFloat(document.querySelector('main')?.style.getPropertyValue('--workspace-notice-clearance')) > 0)
      const lastContentClearsNotice = await basics.evaluate(card => {
        const savedScroll = window.scrollY
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' })
        const visible = card.getBoundingClientRect().bottom <= document.querySelector('.attention-notice--mobile').getBoundingClientRect().top
        window.scrollTo({ top: savedScroll, behavior: 'instant' })
        return visible
      })
      assert(lastContentClearsNotice, 'The last content must scroll above an active mobile notice')
    }
    assertStablePosition(await elementTop(retry), retryTop, 'Service retry when the workspace and bottom actions arrive')
    const pending = retry.and(notice.locator('[aria-busy="true"]'))
    await retry.focus()
    await page.keyboard.press('Enter')
    await pending.waitFor()
    await assertColor(retry)
    await assertNoticeActionOnSameLine()
    assert(await retry.evaluate(button => button === document.activeElement))
    assertStablePosition(await elementTop(retry), retryTop, 'Service retry during the connection check')
    assertStablePosition(await elementTop(basics), loadingCardTop, 'Basic information while reconnecting')
    failCheckAgain.resolve()
    await pending.waitFor({ state: 'hidden' })
    assert(await retry.evaluate(button => button === document.activeElement))
    assertStablePosition(await elementTop(retry), retryTop, 'Service retry after failing again')
    const originalScroll = await page.evaluate(() => window.scrollY)
    await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }))
    const readingPosition = await page.evaluate(() => window.scrollY)
    await page.keyboard.press('Enter')
    await pending.waitFor()
    retryCheck.resolve()
    await retry.waitFor({ state: 'hidden' })
    assert.equal(checks, 3)
    assertStablePosition(await page.evaluate(() => window.scrollY), readingPosition, 'Reading position when the service recovers')
    await page.keyboard.press('Tab')
    assert(await page.evaluate(previous => window.scrollY >= previous - 70, readingPosition), 'Tab stays near the reading position')
    await page.evaluate(top => window.scrollTo({ top, behavior: 'instant' }), originalScroll)
    await assertStable('ready')
    await checkStartupAssets(page, resources)
    assertStablePosition(await elementTop(basics), loadingCardTop, 'Basic information after the connection check')
    await page.mouse.move(0, 0)
    assert.equal(await page.locator('meta[name="theme-color"]').getAttribute('content'), '#409eff')
    await assertColor(actions.getByRole('link', { name: '系统设置', exact: true }))
    await assertColor(actions.getByRole('button', { name: '报销记录', exact: true }))
    await assertColor(actions.getByRole('button', { name: '新开一笔', exact: true }))
    if (mobile) {
      const currentStep = page.locator('.mobile-step-nav [aria-current="step"]')
      await assertColor(currentStep.locator('small'), 'color', 'rgb(23, 104, 205)')
      await assertColor(currentStep.locator('span'), 'border-top-color')
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  } finally {
    page.off('request', trackAsset)
    releaseCheck()
    failCheckAgain.resolve()
    retryCheck.resolve()
    draftRead.resolve()
    await page.unroute(readiness, readinessRoute)
    await page.unroute(draftPath, draft)
  }
  console.log(`PASS ${currentCase}`)
}

async function keyboardReimbursementKinds(page) {
  currentCase = `keyboard-reimbursement-kinds-${page.viewportSize().width}`
  const segment = page.getByRole('radiogroup', { name: '报销类型', exact: true })
  // Restoring the draft can trigger an autosave. A disabled radio cannot receive focus.
  await page.getByTestId('autosave-status').getByText('已保存', { exact: true }).waitFor()
  await segment.getByRole('radio', { name: '差旅报销', exact: true, checked: true, disabled: false }).focus()
  for (const [key, label] of [['ArrowRight', '普通费用报销'], ['ArrowLeft', '差旅报销']]) {
    await page.keyboard.press(key)
    await segment.getByRole('radio', { name: label, exact: true, checked: true }).waitFor({ state: 'attached' })
    await page.waitForFunction(label => {
      const focused = document.activeElement
      return focused?.matches('.reimbursement-kind-buttons input:checked:not(:disabled)')
        && focused.closest('label')?.textContent.trim() === label
    }, label)
  }
  console.log(`PASS ${currentCase}`)
}

async function generalApprovalFirstLoad(context, origin) {
  currentCase = `general-approval-first-load-${initialViewport.width}`
  const page = await context.newPage()
  const asset = Promise.withResolvers()
  let attempts = 0
  await page.route('**/assets/GeneralApprovalPicker-*.js', localRoute(origin, async route => {
    if (++attempts === 1) return route.abort('failed')
    await asset.promise
    await route.continue().catch(() => {})
  }))
  try {
    await page.goto(mobile ? '/m' : '/')
    await openKind(page, 'general', false)
    const panel = page.locator('#general-approval-anchor')
    await panel.getByText('普通费用关联审批加载失败。').waitFor()
    await Promise.all([page.waitForEvent('load'), panel.getByRole('button', { name: '刷新页面' }).click()])
    await openKind(page, 'general', false)
    await panel.getByText('正在加载普通费用关联审批…').waitFor()
    if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /核对提交/ }).click()
    await page.getByRole('button', { name: '查看关联审批' }).click()
    assert(await panel.evaluate(el => el === document.activeElement))
    await page.waitForFunction(() => {
      const box = document.querySelector('#general-approval-anchor').getBoundingClientRect()
      const bottom = document.querySelector('.mobile-step-footer-dock')?.getBoundingClientRect().top ?? innerHeight
      return box.height > 0 && box.top >= 0 && box.top + 80 < bottom
    })
    asset.resolve()
    await panel.locator('#general-approval-heading').waitFor()
    await panel.getByLabel('审批类别').waitFor()
    assert(await panel.evaluate(el => el === document.activeElement))
    await page.keyboard.press('Tab')
    assert(await panel.getByRole('button', { name: '收起关联审批单' }).evaluate(el => el === document.activeElement))
    console.log(`PASS ${currentCase}`)
  } finally {
    asset.resolve()
    await page.close()
  }
}

async function historyFirstLoad(context, origin, draftPath) {
  currentCase = `history-first-load-${initialViewport.width}`
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  const historyAsset = '**/assets/ReimbursementHistoryDialog-*.js'
  const asset = Promise.withResolvers()
  const save = Promise.withResolvers()
  let savedRevision
  let requests = 0
  await page.route(historyAsset, localRoute(origin, async route => {
    if (++requests === 1) return route.abort('failed')
    await asset.promise
    await route.continue().catch(() => {})
  }))
  const history = page.getByRole('button', { name: '报销记录', exact: true })
  const editor = page.getByRole('dialog', { name: '编辑费用明细', exact: true })
  const edit = page.getByTestId('edit-expense-item').filter({ visible: true }).first()
  try {
    await page.goto(mobile ? '/m' : '/')
    await openKind(page, 'travel', mobile)
    await history.click()
    const notice = page.getByTestId('history-load-error')
    const reload = notice.getByRole('button', { name: '刷新页面', exact: true })
    await reload.waitFor()
    await edit.click()
    await editor.waitFor()
    assert.equal(await reload.isDisabled(), true)
    await editor.getByRole('button', { name: '取消', exact: true }).click()
    await editor.waitFor({ state: 'hidden' })
    await Promise.all([page.waitForEvent('load'), reload.click()])
    await openKind(page, 'travel', mobile)
    const historyLabel = history.getByText('报销记录', { exact: true })
    const idlePosition = await historyLabel.boundingBox()
    assert(idlePosition)
    await Promise.all([page.waitForRequest(historyAsset), history.click()])
    assert.equal(await history.getAttribute('aria-busy'), 'true')
    assertStablePosition((await historyLabel.boundingBox()).x, idlePosition.x, 'History label while loading')
    const spinnerBeforeLabel = await history.evaluate(button => {
      const spinner = getComputedStyle(button, '::after')
      return parseFloat(spinner.insetInlineStart) + parseFloat(spinner.width) <= 0
    })
    assert(spinnerBeforeLabel, 'History spinner fits before the label')
    await page.route(draftPath, localRoute(origin, async route => {
      if (route.request().method() !== 'PUT') return route.fallback()
      await save.promise
      await route.fulfill(failure(503, 'SYNTHETIC_TIMEOUT', '合成测试未更新草稿')).catch(() => {})
    }))
    await edit.click()
    await editor.getByRole('textbox', { name: '说明', exact: true }).fill('合成慢加载验证')
    const [pendingSave] = await Promise.all([
      page.waitForRequest(request => request.url() === origin + draftPath && request.method() === 'PUT'),
      editor.getByRole('button', { name: '保存', exact: true }).click(),
    ])
    asset.resolve()
    await page.getByRole('dialog', { name: '报销记录', exact: true }).waitFor()
    assert.equal(requests, 2)
    // Closing the page with a paused PUT can let Chromium send it to the shared draft.
    savedRevision = pendingSave.postDataJSON().expectedRevision
    const response = page.waitForResponse(result => result.request() === pendingSave)
    save.resolve()
    const rejected = await response
    assert.equal(rejected.status(), 503)
    assert.equal((await rejected.json()).error.code, 'SYNTHETIC_TIMEOUT')
  } finally {
    asset.resolve()
    save.resolve()
    await page.close()
  }
  assert.equal((await data(await context.request.get(draftPath))).revision, savedRevision,
    'The simulated save failure must leave the shared draft unchanged')
  console.log(`PASS ${currentCase}`)
}

async function historyPreservesOpenEditor(context, origin) {
  currentCase = `history-preserves-open-editor-${initialViewport.width}`
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  const historyAsset = '**/assets/ReimbursementHistoryDialog-*.js'
  const asset = Promise.withResolvers()
  await page.route(historyAsset, localRoute(origin, async route => {
    await asset.promise
    await route.continue().catch(() => {})
  }))
  const history = page.getByRole('button', { name: '报销记录', exact: true })
  const dialog = page.getByRole('dialog', { name: '报销记录', exact: true })
  const editor = page.getByRole('dialog', { name: '编辑费用明细', exact: true })
  const description = editor.getByRole('textbox', { name: '说明', exact: true })
  try {
    await page.goto(mobile ? '/m' : '/')
    await openKind(page, 'travel', mobile)
    await Promise.all([page.waitForRequest(historyAsset), history.click()])
    await page.getByTestId('edit-expense-item').filter({ visible: true }).first().click()
    await description.fill('合成未保存的费用说明')
    asset.resolve()
    await page.getByText('请完成当前操作后重新打开报销记录', { exact: true }).waitFor()
    assert.equal(await dialog.isVisible(), false)
    assert.equal(await description.inputValue(), '合成未保存的费用说明')
    assert(await description.evaluate(input => input === document.activeElement))
    await editor.getByRole('button', { name: '取消', exact: true }).click()
    await editor.waitFor({ state: 'hidden' })
    assert.equal(await dialog.isVisible(), false)
    await history.click()
    await dialog.waitFor()
  } finally {
    asset.resolve()
    await page.close()
  }
  console.log(`PASS ${currentCase}`)
}

async function concurrentWorkspaceNotices(page, draftPath, mobile = false) {
  currentCase = `concurrent-service-and-save-notices-${page.viewportSize().width}`
  const pathname = mobile ? '/m' : '/'
  const readiness = '**/api/ready'
  const saving = Promise.withResolvers()
  const saveFailure = Promise.withResolvers()
  const serviceFailure = Promise.withResolvers()
  let checks = 0
  if (!mobile) saveFailure.resolve()
  await page.route(readiness, async route => {
    if (++checks > 1) await serviceFailure.promise
    return route.fulfill(failure(503, 'SERVICE_UNAVAILABLE', '合成服务不可用'))
  })
  await page.route(draftPath, async route => {
    if (route.request().method() !== 'PUT') return route.fallback()
    saving.resolve()
    await saveFailure.promise
    return route.fulfill(failure(503, 'SYNTHETIC_TIMEOUT', '合成草稿保存失败'))
  })
  try {
    await page.goto(pathname)
    await openKind(page, 'travel', mobile)
    const retry = page.getByRole('button', { name: '重新检查服务', exact: true })
    await retry.waitFor()
    const top = await elementTop(retry)
    await page.getByTestId('edit-expense-item').filter({ visible: true }).first().click()
    const editor = page.getByRole('dialog', { name: '编辑费用明细' })
    const amount = editor.getByLabel('金额（元）', { exact: true })
    await amount.fill((Number(await amount.inputValue()) + 0.01).toFixed(2))
    await editor.getByRole('button', { name: '保存', exact: true }).click()
    await editor.waitFor({ state: 'hidden' })
    await saving.promise
    await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }))
    const attention = page.getByTestId('reimbursement-attention').getByRole('button', { name: '查看并处理' })
    if (mobile) {
      await retry.focus()
      await page.keyboard.press('Enter')
      await retry.and(page.locator('[aria-busy="true"]')).waitFor()
      saveFailure.resolve()
      await attention.waitFor()
      await page.waitForFunction(() => document.activeElement?.textContent.trim() === '查看并处理')
      const failed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/ready')
      serviceFailure.resolve()
      await failed
      assert(await attention.evaluate(button => button === document.activeElement))
    } else {
      await attention.click({ trial: true })
      await retry.click({ trial: true })
      assertStablePosition(await elementTop(retry), top, 'Service retry next to an offscreen save error')
    }
  } finally {
    saveFailure.resolve()
    serviceFailure.resolve()
    await page.unroute(readiness)
    await page.unroute(draftPath)
  }
  await page.goto(pathname)
  console.log(`PASS ${currentCase}`)
}

async function stableDelegationOnReload(page) {
  const viewport = page.viewportSize()
  currentCase = `delegation-on-reload-${viewport.width}`
  const origin = new URL(page.url()).origin
  const session = '**/api/me'
  const workspace = '**/api/reimbursements/workspace'
  const enableDelegation = localRoute(origin, sessionWithDelegation)
  let releaseWorkspace
  const held = new Promise(resolve => { releaseWorkspace = resolve })
  const holdWorkspace = localRoute(origin, async route => {
    await held
    await route.continue()
  })
  await page.route(session, enableDelegation)
  await page.route(workspace, holdWorkspace)
  try {
    await page.reload({ waitUntil: 'domcontentloaded' })
    const skeleton = page.locator('.content-card[aria-busy="true"]')
    await skeleton.waitFor()
    await page.getByText('正在连接服务…', { exact: true }).waitFor({ state: 'hidden' })
    const selector = page.getByTestId('select-reimbursement-employee')
    assert.equal(await selector.isDisabled(), true)
    const status = page.getByTestId('autosave-status')
    await status.getByText('加载中', { exact: true }).waitFor()
    const headerPosition = async () => page.getByTestId('reimbursement-workspace-start').evaluate(element => {
      const { bottom } = element.getBoundingClientRect()
      const { top: panelTop } = element.querySelector('.reimbursement-subject__panel').getBoundingClientRect()
      const { x: statusX, y: statusY, width: statusWidth } = element.querySelector('.save-indicator').getBoundingClientRect()
      return { bottom, panelTop, statusX, statusY, statusWidth }
    })
    const loading = await headerPosition()
    releaseWorkspace()
    await status.getByText('已保存', { exact: true }).waitFor()
    await page.getByTestId('reimbursement-basics-card').waitFor()
    await page.locator('[data-testid="select-reimbursement-employee"]:enabled').waitFor()
    await page.mouse.move(0, 0)
    await assertColor(selector)
    await assertColor(selector, 'background-color', 'rgba(0, 0, 0, 0)')
    await assertColor(selector, 'border-top-color', 'rgba(0, 0, 0, 0)')
    assert((await selector.boundingBox()).height >= 32, 'The delegation text button retains its click target')
    const ready = await headerPosition()
    assert(Object.keys(loading).every(key => Math.abs(loading[key] - ready[key]) <= 1),
      `Delegation layout shifted on reload: ${JSON.stringify({ loading, ready })}`)
    const header = page.getByTestId('reimbursement-workspace-start')
    const assertLayout = async (sameTitleRow, sameControlRow) => {
      const [title, actions, kinds, identity] = await Promise.all([
        header.getByRole('heading', { level: 1 }).boundingBox(),
        header.locator('.hero-links').boundingBox(),
        header.getByRole('radiogroup', { name: '报销类型' }).boundingBox(),
        header.locator('.reimbursement-subject__panel').boundingBox(),
      ])
      assert(title && actions && kinds && identity)
      if (sameTitleRow) {
        assertStablePosition(title.y + title.height / 2, actions.y + actions.height / 2, 'Title and actions center on a wide header')
      } else {
        assert(title.y + title.height <= actions.y, 'Header actions move below the title when space is limited')
      }
      assert(actions.y + actions.height <= Math.min(kinds.y, identity.y), 'Workspace controls sit below the header actions')
      if (sameControlRow) {
        assertStablePosition(identity.x - kinds.x - kinds.width, 20, 'Gap between the kind switch and identity card')
        assertStablePosition(kinds.y + kinds.height / 2, identity.y + identity.height / 2, 'Kind switch and identity card center')
      } else {
        assert(kinds.y + kinds.height <= identity.y, 'The identity card sits below the kind switch')
        assertStablePosition(identity.x, kinds.x, 'Kind switch and identity card left edge')
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    }
    await assertLayout(!mobile, !mobile)
    if (mobile) {
      await page.setViewportSize({ ...viewport, width: 552 })
      await assertLayout(true, false)
    } else {
      await page.setViewportSize({ ...viewport, width: 390 })
      await assertLayout(false, false)
    }
  } finally {
    releaseWorkspace()
    await page.setViewportSize(viewport)
    await page.unroute(workspace, holdWorkspace)
    await page.unroute(session, enableDelegation)
  }
  console.log(`PASS ${currentCase}`)
}

async function delegationSearchAndSwitchFailure(page, mobile) {
  currentCase = `delegation-search-and-switch-failure-${page.viewportSize().width}`
  const origin = new URL(page.url()).origin
  const me = '**/api/me'
  const employees = '**/api/me/reimbursement-employees?*'
  const context = '**/api/me/reimbursement-context'
  const workspace = '**/api/reimbursements/workspace'
  const session = await data(await page.request.get('/api/me'))
  const coworker = { ...session.user, userId: 'synthetic-other-staff', name: '合成代报员工' }
  const delegated = { ...session, user: coworker, operator: session.user, reimbursementContext: 'synthetic-switch-context',
    selectedDepartment: null, canDelegateReimbursements: true }
  let searches = 0
  let attempts = 0
  const hasContext = route => route.request().headers()['x-reimbursement-context'] === delegated.reimbursementContext
  await page.route(me, localRoute(origin, route => hasContext(route)
    ? route.fulfill({ json: { data: delegated } }) : sessionWithDelegation(route)))
  await page.route(workspace, localRoute(origin, route => hasContext(route)
    ? route.fulfill({ json: { data: { items: [], total: 0 } } }) : route.fallback()))
  await page.route(employees, localRoute(origin, route => ++searches === 2
    ? route.fulfill(failure(503, 'SYNTHETIC_TIMEOUT', '合成员工查询超时', 'synthetic-stale-search'))
    : route.fulfill({ json: { data: { items: [{ userId: 'synthetic-other-staff', name: '合成代报员工' }] } } })))
  await page.route(context, localRoute(origin, route => ++attempts <= 2
    ? route.fulfill(failure(503, 'SYNTHETIC_TIMEOUT', '合成切换报销人失败', `synthetic-current-switch-${attempts}`))
    : route.fulfill({ json: { data: delegated } })))
  try {
    await page.goto(mobile ? '/m' : '/')
    await page.getByTestId('select-reimbursement-employee').click()
    const dialog = page.getByRole('dialog', { name: '为谁报销', exact: true })
    await dialog.getByRole('textbox', { name: '员工姓名或 userId' }).fill('合成代报员工')
    const search = dialog.getByRole('button', { name: '搜索', exact: true })
    const employee = dialog.getByRole('button', { name: /合成代报员工/ })
    await search.click()
    await employee.waitFor()
    await search.click()
    await dialog.getByText('synthetic-stale-search', { exact: true }).waitFor()
    await employee.focus()
    await page.keyboard.press('Enter')
    await dialog.getByText('synthetic-current-switch-1', { exact: true }).waitFor()
    assert.equal(await dialog.getByText('synthetic-stale-search', { exact: true }).count(), 0)
    assert.equal(await dialog.getByRole('button', { name: '重试查询', exact: true }).count(), 0)
    assert(await employee.evaluate(button => button === document.activeElement))
    await search.click()
    await dialog.getByRole('alert').waitFor({ state: 'hidden' })
    await employee.waitFor()
    await employee.focus()
    await page.keyboard.press('Enter')
    await dialog.getByText('synthetic-current-switch-2', { exact: true }).waitFor()
    assert(await employee.evaluate(button => button === document.activeElement))
    await page.keyboard.press('Enter')
    await dialog.waitFor({ state: 'hidden' })
    await page.getByTestId('reimbursement-subject-name').getByText(coworker.name, { exact: false }).waitFor()
    assert.equal(await page.locator('.reimbursement-switch-error, .reimbursement-switch-error--mobile').filter({ visible: true }).count(), 0)
  } finally {
    await page.evaluate(() => sessionStorage.removeItem('reimbursement.delegation'))
    for (const pattern of [me, employees, context, workspace]) await page.unroute(pattern)
  }
  console.log(`PASS ${currentCase}`)
}

async function stableReturnToPersonal(page, mobile) {
  currentCase = `return-to-personal-stability-${page.viewportSize().width}`
  const origin = new URL(page.url()).origin
  const sessionPath = '**/api/me'
  const switchPath = '**/api/me/reimbursement-context'
  const readinessPath = '**/api/ready'
  const unavailable = localRoute(origin, route => route.fulfill({ status: 503, json: {
    error: { code: 'SERVICE_UNAVAILABLE', message: '合成服务未就绪' },
  } }))
  const fail = Promise.withResolvers()
  const recover = Promise.withResolvers()
  let attempts = 0
  let returned = false
  const session = localRoute(origin, async route => {
    const response = await route.fetch()
    const envelope = await response.json()
    const own = { ...envelope.data, canDelegateReimbursements: true }
    const data = returned ? own : { ...own, operator: own.user, user: { ...own.user, name: '合成代报员工' } }
    return route.fulfill({ response, json: { ...envelope, data } })
  })
  const change = localRoute(origin, async route => {
    assert.equal(route.request().postDataJSON().userId, null)
    if (++attempts === 1) {
      await fail.promise
      return route.fulfill({ status: 503, json: {
        error: { code: 'SYNTHETIC_TIMEOUT', message: '合成切换超时' }, requestId: 'synthetic-switch-timeout',
      } })
    }
    await recover.promise
    const response = await route.fetch()
    const envelope = await response.json()
    assert(response.ok())
    returned = true
    return route.fulfill({ response, json: { ...envelope, data: { ...envelope.data, canDelegateReimbursements: true } } })
  })
  await page.route(sessionPath, session)
  await page.route(switchPath, change)
  if (mobile) await page.route(readinessPath, unavailable)
  try {
    await page.goto(mobile ? '/m' : '/')
    const card = page.getByTestId('reimbursement-basics-card')
    const returnButton = page.getByTestId('return-to-personal-reimbursement')
    const oaNotice = page.getByTestId('oa-service-notice')
    const floating = page.getByTestId('mobile-workspace-notice')
    const serviceRetry = floating.getByRole('button', { name: '重新检查服务', exact: true })
    await card.waitFor()
    await oaNotice.waitFor({ state: 'attached' })
    assert.equal(await oaNotice.isVisible(), !mobile)
    if (mobile) await serviceRetry.waitFor()
    const cardTop = () => card.evaluate(el => el.getBoundingClientRect().top + window.scrollY)
    const before = await cardTop()
    const retryTop = mobile ? await elementTop(serviceRetry) : 0
    const footer = page.locator('.mobile-footer-actions button').last()
    const footerTop = mobile ? await elementTop(footer) : 0
    const switching = page.locator('.save-indicator').getByText('切换中', { exact: true })
    await returnButton.click()
    await switching.waitFor()
    assertStablePosition(await cardTop(), before, 'Basic information while returning to personal')
    fail.resolve()
    const error = mobile ? floating.locator('.reimbursement-switch-error--mobile') : page.locator('.reimbursement-switch-error')
    await error.getByText('合成切换超时', { exact: true }).waitFor()
    assertStablePosition(await cardTop(), before, 'Basic information after a failed switch')
    if (mobile) {
      assert.equal(await floating.count(), 1)
      assert.equal(await serviceRetry.isVisible(), false)
      assertStablePosition(await elementTop(footer), footerTop, 'Mobile footer after a failed switch')
    }
    assert(await error.evaluate(el => {
      const { left, width, bottom } = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(left + width / 2, bottom - 2))
    }), 'The lower edge of the switch failure must be visible')
    await error.getByRole('button', { name: '收起提示' }).click()
    if (mobile) {
      await serviceRetry.waitFor()
      assertStablePosition(await elementTop(serviceRetry), retryTop, 'Service retry after dismissing a failed switch')
    }
    await returnButton.click()
    await switching.waitFor()
    await error.waitFor({ state: 'hidden' })
    assertStablePosition(await cardTop(), before, 'Basic information while retrying the switch')
    recover.resolve()
    await page.getByTestId('reimbursement-subject-name').getByText('为本人报销', { exact: true }).waitFor()
    if (mobile) {
      await page.locator('.mobile-step-nav').getByRole('button', { name: /核对提交/ }).click()
      await oaNotice.waitFor({ state: 'visible' })
      await oaNotice.getByRole('button', { name: '刷新服务状态', exact: true }).click({ trial: true })
      assert(await page.locator('.mobile-footer-actions').getByRole('button', { name: '提交 OA', exact: true }).isDisabled())
    }
  } finally {
    fail.resolve()
    recover.resolve()
    await page.unroute(sessionPath, session)
    await page.unroute(switchPath, change)
    if (mobile) await page.unroute(readinessPath, unavailable)
    await page.goto(mobile ? '/m' : '/')
  }
  console.log(`PASS ${currentCase}`)
}

async function settingsEntryRecovery(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-settings-entry-recovery`
  const origin = new URL(page.url()).origin
  const home = mobile ? '/m' : '/'
  const original = page.viewportSize()
  const asset = '**/assets/SettingsAdminView-*.js'
  const identity = '**/api/me'
  const rejectIdentity = localRoute(origin, route => route.fulfill(
    failure(503, 'DINGTALK_CONNECTION_FAILED', '合成身份读取失败', 'settings-entry-identity')))
  const missing = localRoute(origin, route => route.fulfill({ status: 404, contentType: 'text/plain', body: 'Not found' }))
  const settings = page.getByRole('link', { name: '系统设置', exact: true })
  const saved = page.getByTestId('autosave-status').getByText('已保存', { exact: true })
  const notice = page.getByTestId('settings-entry-error')
  try {
    await page.setViewportSize({ width: 320, height: 568 })
    await page.goto(home)
    await saved.waitFor()
    await page.route(identity, rejectIdentity, { times: 1 })
    await settings.click()
    await notice.getByText(/settings-entry-identity/).waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await page.route(asset, missing, { times: 1 })
    await notice.getByRole('button', { name: '重试进入设置', exact: true }).click()
    const refresh = notice.getByRole('button', { name: '刷新页面', exact: true })
    await refresh.waitFor()
    assert.equal(new URL(page.url()).pathname, home)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await Promise.all([page.waitForEvent('domcontentloaded'), refresh.click()])
    await saved.waitFor()
    assert.equal(await notice.count(), 0)
    await settings.click()
    await page.waitForURL(origin + (mobile ? '/m/settings' : '/admin/settings'))
  } finally {
    await page.unroute(identity, rejectIdentity)
    await page.unroute(asset, missing)
    await page.setViewportSize(original)
  }
  console.log(`PASS ${currentCase}`)
}

async function settingsNavigation(page, mobile, origin) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-settings-navigation`
  const settings = mobile ? '/m/settings' : '/admin/settings'
  const reimbursement = mobile ? '/m' : '/'
  const calendarPath = origin + '/api/admin/attendance-calendars'
  const held = Promise.withResolvers()
  await page.route(calendarPath, localRoute(origin, async route => {
    await held.promise
    await route.continue().catch(() => {})
  }))
  const back = page.getByRole('link', { name: '返回报销单', exact: true })
  const original = page.viewportSize()
  try {
    if (!mobile) {
      await page.setViewportSize({ width: 320, height: 480 })
      await page.goto(settings + '#approval-diagnostics')
      await page.waitForFunction(() => window.scrollY > 200)
      const panel = await page.locator('.settings-navigation-panel').boundingBox()
      assert(panel && panel.y >= 0 && panel.y + panel.height < 85)
      await back.click()
      await page.waitForURL(origin + reimbursement)
      await page.setViewportSize(original)
    }
    // Wait for this visit's pending read, not the earlier narrow layout check.
    await Promise.all([page.waitForRequest(calendarPath), page.goto(settings)])
    await back.click()
    await page.waitForURL(origin + reimbursement)
  } finally {
    held.resolve()
    await page.unroute(calendarPath)
  }
  await page.goto(settings + '#general-oa-template')
  const generalTemplate = page.locator('#general-oa-template')
  const inspect = generalTemplate.getByRole('button', { name: '读取并检查模板', exact: true })
  const processCode = generalTemplate.getByRole('textbox', { name: '普通费用 processCode', exact: true })
  await page.waitForFunction(() =>
    Boolean(document.querySelector('#general-oa-template input[aria-label="普通费用 processCode"]')?.value))
  const expectedCode = await processCode.inputValue()
  const originalViewport = page.viewportSize()
  try {
    await page.setViewportSize({ width: 320, height: originalViewport.height })
    await processCode.fill('无效编号')
    const position = () => inspect.evaluate(el => {
      const { left, top } = el.getBoundingClientRect()
      return [left, top + window.scrollY]
    })
    const initial = await position()
    await inspect.click()
    const fieldError = generalTemplate.locator('.oa-template-process-code__feedback > span:not([aria-hidden])')
    await fieldError.getByText('编号仅限英文字母、数字、- 和 _', { exact: true }).waitFor()
    await assertColor(fieldError, 'color', dangerTextColor)
    assert.deepEqual(await position(), initial)
    await processCode.fill(expectedCode)
    assert.equal(await fieldError.textContent(), '')
    assert.deepEqual(await position(), initial)
  } finally { await page.setViewportSize(originalViewport) }
  await page.route('**/api/admin/oa/templates/general/inspect', localRoute(origin, route => route.fulfill({ status: 504, json: {
    error: { code: 'SYNTHETIC_TIMEOUT', message: '合成模板读取超时，请重试' }, requestId: 'browser-template-timeout',
  } })), { times: 1 })
  await inspect.click()
  const templateError = generalTemplate.locator('.actionable-alert').filter({ hasText: '合成模板读取超时' })
  await templateError.getByRole('button', { name: '复制请求编号' }).waitFor()
  await templateError.getByRole('button', { name: '复制请求编号' }).click()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'browser-template-timeout')
  const inspection = Promise.withResolvers()
  const inspectPath = '**/api/admin/oa/templates/general/inspect'
  const holdInspection = localRoute(origin, async route => {
    await inspection.promise
    await route.continue().catch(() => {})
  })
  await page.route(inspectPath, holdInspection)
  try {
    await inspect.click()
    const result = generalTemplate.getByRole('group', { name: '模板读取结果', exact: true })
    const mask = result.locator('.el-loading-mask:not(.el-loading-fade-leave-active)')
    await mask.waitFor()
    assert.equal(await result.getAttribute('aria-busy'), 'true')
    assert.equal(await generalTemplate.locator(':scope > .el-loading-mask').count(), 0)
    assert.equal(await inspect.isDisabled(), true)
    inspection.resolve()
    await result.getByText(/已核对字段/).waitFor()
    await mask.waitFor({ state: 'hidden' })
  } finally {
    inspection.resolve()
    await page.unroute(inspectPath, holdInspection)
  }
  await back.click()
  await page.waitForURL(origin + reimbursement)

  const catalogPath = '**/api/admin/oa/templates/catalog'
  let releaseCatalog, observeCatalog
  const catalogHeld = new Promise(resolve => { releaseCatalog = resolve })
  const catalogObserved = new Promise(resolve => { observeCatalog = resolve })
  await page.route(catalogPath, localRoute(origin, async route => {
    observeCatalog()
    await catalogHeld
    await route.continue().catch(() => {})
  }))
  try {
    const target = 'general-approval-query-policy'
    await page.goto(settings + '#' + target)
    await catalogObserved
    await page.waitForFunction(id => document.activeElement?.id === id, target)
    releaseCatalog()
    await page.getByRole('button', { name: '添加出差模板', exact: true }).waitFor()
    await page.waitForFunction(id => {
      const card = document.getElementById(id)
      const top = card.getBoundingClientRect().top
      const margin = parseFloat(getComputedStyle(card).scrollMarginTop)
      return Math.abs(top - margin) < 2
        && document.querySelector('.settings-section-nav [aria-current]')?.getAttribute('href') === '#' + id
    }, target)
  } finally {
    releaseCatalog()
    await page.unroute(catalogPath)
  }
  await page.goto(settings + '#submission-recovery')
  const recovery = page.getByRole('region', { name: '异常提交恢复', exact: true })
  await recovery.getByText('展开人工核对与恢复', { exact: true }).click()
  await recovery.getByText(/仅处理报销单显示「提交结果待核对」/).waitFor()
  await recovery.getByRole('textbox', { name: '提交编号', exact: true }).fill('synthetic-settings-recovery')
  await recovery.locator('label.el-radio').filter({ hasText: '确认未创建' }).click()
  const note = recovery.getByTestId('verification-note')
  await recovery.getByRole('button', { name: '确认未创建并清理', exact: true }).click()
  const noteError = recovery.locator('.el-form-item').filter({ has: page.getByTestId('verification-note') })
    .locator('.el-form-item__error')
  await noteError.waitFor()
  assert.equal(await noteError.innerText(), '请填写核对说明')
  assert.equal(await page.locator('.el-message:visible').count(), 0)
  await note.fill('合成核对说明')
  await noteError.waitFor({ state: 'hidden' })

  const authReads = []
  const onRequest = request => {
    if (new URL(request.url()).pathname === '/api/me') authReads.push(request)
  }
  page.on('request', onRequest)
  try {
    const directory = page.getByRole('navigation', { name: '设置目录', exact: true })
    const sections = [
      ['app-display', '应用显示', '应用显示'],
      ['admin-permissions', '管理员权限', '管理员权限'],
      ['reimbursement-delegation', '代报权限', '代报权限'],
      ['oa-template-catalog', 'OA 模板目录', '钉钉 OA 模板目录'],
      ['general-approval-query-policy', '普通费用审批范围', '普通费用关联审批查询范围'],
      ['subsidy-rates', '补助标准', '补助标准'],
      ['attendance-calendar', '节假日与调休', '节假日与调休'],
      ['receipt-keywords', '票据分类关键词', '票据分类关键词'],
      ['reimbursement-statistics', '报销统计', '报销统计'],
      ['approval-diagnostics', '出差审批诊断', '出差审批诊断'],
      ['receipt-diagnostics', '票据识别诊断', '票据识别诊断'],
      ['submission-recovery', '异常提交恢复', '异常提交恢复'],
      ['request-diagnostics', '日志与排查', '日志与排查'],
    ]
    assert.deepEqual(await directory.getByRole('link').allTextContents(), sections.map(([, label]) => label))
    assert.deepEqual(await page.locator('.settings-content > [id]').evaluateAll(cards => cards.map(card => card.id)), sections.map(([id]) => id))
    for (const [id, label, heading] of sections) {
      const link = directory.getByRole('link', { name: label, exact: true })
      await link.click()
      await page.waitForURL(origin + settings + '#' + id)
      await page.waitForFunction(id => document.activeElement?.id === id, id)
      const card = page.getByRole('region', { name: heading, exact: true })
      assert.equal(await card.getByRole('heading', { name: heading, exact: true }).evaluate(el => getComputedStyle(el).fontSize), '16px')
      if (id === 'subsidy-rates') {
        const rate = card.locator('#rate-business')
        const original = await rate.inputValue()
        await rate.fill('  1234.99')
        assert.equal(await rate.inputValue(), '  1234.99')
        await rate.fill(original)
      }
    }
    await directory.getByRole('link', { name: '票据识别诊断', exact: true }).click()
    await page.waitForFunction(() => document.activeElement?.id === 'receipt-diagnostics')
    const { width, height } = page.viewportSize()
    await page.mouse.move(width / 2, height / 2)
    await page.mouse.wheel(0, -600)
    await page.waitForFunction(() => window.scrollY + window.innerHeight < document.documentElement.scrollHeight - 100)
    await page.mouse.wheel(0, 6000)
    await page.waitForFunction(() => {
      const selected = document.querySelector('.settings-section-nav [aria-current]')
      return window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1
        && selected?.getAttribute('href') === '#request-diagnostics'
    })
    await directory.getByRole('link', { name: '异常提交恢复', exact: true }).click()
    await directory.getByRole('link', { name: '应用显示', exact: true }).click()
    await page.waitForURL(origin + settings + '#app-display')
    assert.equal(await note.inputValue(), '合成核对说明')
    const title = page.locator('#app-display').getByRole('textbox', { name: '页面标题', exact: true })
    await title.fill('尚未保存的合成标题')
    await page.goBack()
    await page.waitForURL(origin + settings + '#submission-recovery')
    assert.equal(await note.inputValue(), '合成核对说明')
    assert.equal(authReads.length, 0)

    await back.click()
    const confirmation = page.getByRole('dialog', { name: '有未保存的设置', exact: true })
    await confirmation.getByRole('button', { name: '继续编辑', exact: true }).click()
    await confirmation.waitFor({ state: 'hidden' })
    assert.equal(await title.inputValue(), '尚未保存的合成标题')
    await back.click()
    await confirmation.getByRole('button', { name: '放弃修改并返回', exact: true }).click()
    await page.waitForURL(origin + reimbursement)
  } finally {
    page.off('request', onRequest)
  }
  console.log(`PASS ${currentCase}`)
}

async function attendanceSyncControls(page, mobile) {
  currentCase = `attendance-sync-controls-${page.viewportSize().width}`
  const origin = new URL(page.url()).origin
  const path = '**/api/admin/attendance-calendars/sync'
  const listPath = origin + '/api/admin/attendance-calendars'
  let reads = 0
  let checks = 0
  let completedYear
  let failListRead = false
  const listHandler = localRoute(origin, route => {
    if (completedYear === undefined || failListRead) {
      failListRead = false
      return route.fulfill({ status: 504, json: {
        error: { code: 'SYNTHETIC_TIMEOUT', message: '年度安排列表读取超时' },
        requestId: 'browser-calendar-list-timeout',
      } })
    }
    const items = [new Date().getFullYear(), completedYear].map(year => ({
      year, revision: 'synthetic-calendar', complete: true, legacy: false,
      updatedAt: '2042-01-01T00:00:00Z', sourceYears: [year],
      noticeTitle: '合成年安排', days: [],
    }))
    return route.fulfill({ json: { data: { items } } })
  })
  await page.route(listPath, listHandler)
  const finishFirstFetch = Promise.withResolvers()
  await page.route(path, localRoute(origin, async route => {
    if (route.request().method() === 'POST') {
      const { year } = route.request().postDataJSON()
      const failed = checks++ === 0
      if (failed) await finishFirstFetch.promise
      if (checks === 3) {
        completedYear = year
        failListRead = true
        return route.fulfill({ json: { data: {
          enabled: false, startMonth: 11, intervalDays: 5, source: 'holiday_cn',
          attempt: { year, outcome: 'completed' },
          items: [{
            year, status: 'completed', lastAttemptAt: null, nextAttemptAt: null,
            completedAt: '2042-01-01T00:00:00Z', errorCode: '', message: '',
          }],
        } } })
      }
      const attempt = failed ? {
        year, outcome: 'failed', errorCode: 'CALENDAR_SYNC_STORAGE',
        message: '保存节假日安排失败，可稍后重试或手动录入。', requestId: 'browser-calendar-storage',
      } : { year, outcome: 'deferred' }
      return route.fulfill({ status: failed ? 200 : 202, json: { data: {
        enabled: false, startMonth: 11, intervalDays: 5, source: 'holiday_cn', attempt,
        items: [
          { year, status: 'running', lastAttemptAt: null, nextAttemptAt: null, completedAt: null, errorCode: '', message: '' },
          { year: year + 1, status: 'retry', lastAttemptAt: null, nextAttemptAt: null, completedAt: null,
            errorCode: 'CALENDAR_SYNC_STORAGE', message: '合成年度后台同步失败。', requestId: 'browser-calendar-background' },
        ],
      } } })
    }
    assert.equal(route.request().method(), 'GET')
    reads += 1
    if (reads > 1) return route.continue()
    return route.fulfill({ status: 504, json: {
      error: { code: 'SYNTHETIC_TIMEOUT', message: '节假日获取状态读取超时，请稍后重试' },
      requestId: 'browser-calendar-timeout',
    } })
  }))
  try {
    await page.goto((mobile ? '/m/settings' : '/admin/settings') + '#attendance-calendar')
    const calendar = page.getByTestId('attendance-calendar-settings')
    const refresh = calendar.getByRole('button', { name: '刷新状态', exact: true })
    await calendar.getByText('读取失败', { exact: true }).waitFor()
    await calendar.getByText('browser-calendar-timeout', { exact: true }).waitFor()
    await assertColor(calendar.locator('.calendar-sync-status-note .request-reference'), 'color', 'rgb(140, 141, 148)')
    const before = await refresh.boundingBox()
    assert(before)
    await refresh.click()
    await calendar.getByText('读取失败', { exact: true }).waitFor({ state: 'hidden' })
    await calendar.getByText(/^(后台已暂停|已开启)$/).waitFor()
    const after = await refresh.boundingBox()
    assert(after)
    assert(Math.abs(before.x + before.width - after.x - after.width) <= 1)
    assert(Math.abs(before.y - after.y) <= 1)
    assert.equal(reads, 2)

    const year = calendar.getByLabel('联网获取年份')
    const current = Number.parseInt(await year.inputValue(), 10)
    const alternate = current % 10 === 0 ? current + 2 : current - 1
    const getYear = calendar.getByRole('button', { name: '立即获取', exact: true })
    const yearBox = await year.boundingBox()
    const buttonBox = await getYear.boundingBox()
    assert(yearBox && buttonBox && buttonBox.x > yearBox.x + yearBox.width)
    assert(Math.abs(yearBox.y + yearBox.height / 2 - buttonBox.y - buttonBox.height / 2) <= 2)
    await year.click()
    const panel = page.locator('.calendar-fetch-year-picker .el-date-picker')
    const panelBox = await panel.boundingBox()
    assert(panelBox && panelBox.x >= 0 && panelBox.x + panelBox.width <= page.viewportSize().width)
    await panel.getByText(String(alternate), { exact: true }).click()
    assert.equal(await year.inputValue(), alternate + ' 年')
    await panel.waitFor({ state: 'hidden' })
    await assertColor(getYear)
    const fetchButtonBox = await getYear.boundingBox()
    assert(fetchButtonBox)
    await getYear.click()
    const loading = getYear.and(calendar.locator('.el-button.is-loading.is-disabled'))
    await loading.waitFor()
    await loading.locator('.el-icon.is-loading').waitFor()
    const pendingButtonBox = await loading.boundingBox()
    assert(pendingButtonBox)
    for (const dimension of ['x', 'y', 'width', 'height']) {
      assertStablePosition(pendingButtonBox[dimension], fetchButtonBox[dimension], `Calendar fetch button ${dimension}`)
    }
    await assertColor(loading)
    await assertColor(loading, 'background-color', 'rgb(240, 247, 255)')
    await assertColor(loading, 'border-top-color', actionDisabledBlue)
    finishFirstFetch.resolve()
    await calendar.getByText('保存节假日安排失败，可稍后重试或手动录入。', { exact: true }).waitFor()
    await calendar.getByText('browser-calendar-storage', { exact: true }).waitFor()
    await calendar.getByText('获取任务尚未结束', { exact: true }).waitFor()
    const jobError = calendar.locator('.calendar-sync-jobs .calendar-error').filter({ hasText: '合成年度后台同步失败。' })
    await assertColor(jobError, 'color', dangerTextColor)
    await getYear.click()
    await calendar.getByText(`${alternate} 年获取尚未完成，请稍后刷新状态。`, { exact: true }).waitFor()
    assert.equal(checks, 2)

    await getYear.click()
    await calendar.getByText(`${alternate} 年安排已维护`, { exact: true }).waitFor()
    await calendar.getByText('年度安排列表读取超时', { exact: true }).waitFor()
    assert.equal(await calendar.getByText(/尚未维护年度安排/u).count(), 0)
    assert.equal(await year.inputValue(), alternate + ' 年')
    await refresh.click()
    await calendar.getByRole('button', { name: `查看 ${alternate} 年日历`, exact: true }).waitFor()
    assert.equal(await calendar.getByText('年度安排列表读取超时', { exact: true }).count(), 0)
    assert.equal(await year.inputValue(), alternate + ' 年')
    assert.equal(checks, 3)
  } finally {
    finishFirstFetch.resolve()
    await page.unroute(path)
    await page.unroute(listPath, listHandler)
    await page.goto(mobile ? '/m' : '/')
  }
  console.log(`PASS ${currentCase}`)
}

async function calendarDateAlignment(page, mobile) {
  currentCase = `calendar-date-alignment-${page.viewportSize().width}`
  const origin = new URL(page.url()).origin
  const path = origin + '/api/admin/attendance-calendars'
  const items = [{
    year: 2042, revision: 'browser-calendar-alignment', complete: true, legacy: false,
    updatedAt: '2042-01-01T00:00:00Z', sourceYears: [2042], noticeTitle: '合成年度安排',
    days: [
      { date: '2042-01-12', working: false, name: '合成放假' },
      { date: '2042-01-13', working: true, name: '合成补班' },
    ],
  }]
  const readCalendar = localRoute(origin, route => route.fulfill({ json: { data: { items } } }))
  await page.route(path, readCalendar)
  try {
    await page.goto((mobile ? '/m/settings' : '/admin/settings') + '#attendance-calendar')
    await page.getByRole('button', { name: '查看 2042 年日历', exact: true }).click()
    const calendar = page.getByRole('region', { name: '月历', exact: true })
    const dates = calendar.locator('.arrangement-day')
    await dates.locator('small').first().waitFor()
    assert.equal(await dates.locator('small').count(), 2)
    const measured = await dates.evaluateAll(cells => cells.map(cell => {
      const number = cell.firstElementChild.getBoundingClientRect()
      const bounds = cell.getBoundingClientRect()
      const badge = cell.querySelector('small')?.getBoundingClientRect()
      return {
        date: cell.title,
        offset: number.y + number.height / 2 - bounds.y - bounds.height / 2,
        badgeBottom: badge?.bottom,
        numberTop: number.top,
      }
    }))
    for (const { date, offset, badgeBottom, numberTop } of measured) {
      assert(Math.abs(offset) <= 0.5, `${date} date number shifted by ${offset}px`)
      if (badgeBottom !== undefined) assert(badgeBottom <= numberTop, `${date} badge reaches the date number`)
    }
  } finally {
    await page.unroute(path, readCalendar)
    await page.goto(mobile ? '/m' : '/')
  }
  console.log(`PASS ${currentCase}`)
}

async function settingsErrors(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-settings-error-recovery-${page.viewportSize().width}`
  const origin = new URL(page.url()).origin
  const settings = mobile ? '/m/settings' : '/admin/settings'
  const path = origin + '/api/admin/settings'
  const recoveryPath = '**/api/admin/oa/reimbursements/submissions/synthetic-recovery/recover'
  const finishInitialRead = Promise.withResolvers()
  const finishInitialRetry = Promise.withResolvers()
  const finishFirstSave = Promise.withResolvers()
  let saves = 0
  let failInitialRead = true
  let failReload = false
  await page.route(path, localRoute(origin, async route => {
    if (route.request().method() === 'PUT') {
      saves += 1
      if (saves === 1) await finishFirstSave.promise
      return saves === 1
        ? route.fulfill(failure(504, 'SYNTHETIC_TIMEOUT', '合成设置保存超时', 'settings-save-timeout'))
        : route.fulfill(failure(409, 'SETTINGS_REVISION_CONFLICT', '合成设置版本冲突', 'settings-save-conflict'))
    }
    if (failInitialRead) {
      failInitialRead = false
      await finishInitialRead.promise
      return route.fulfill(failure(503, 'SYNTHETIC_TIMEOUT', '合成系统设置读取失败', 'settings-initial-timeout'))
    }
    if (failReload) {
      failReload = false
      return route.fulfill(failure(504, 'SYNTHETIC_TIMEOUT', '合成冲突重新加载失败', 'settings-reload-timeout'))
    }
    await finishInitialRetry.promise
    return route.continue()
  }))
  let recoveries = 0
  await page.route(recoveryPath, localRoute(origin, route => route.fulfill(++recoveries === 1
    ? { json: { data: {
      status: 'MANUAL_REVIEW',
      error: { code: 'OA_READBACK_TIMEOUT', message: '合成审批回读未确认', requestId: 'synthetic-recovery-result' },
    } } }
    : failure(503, 'SYNTHETIC_RECOVERY', '合成本次恢复请求失败', 'synthetic-recovery-current'))))
  const copy = async (scope, id) => {
    const reference = scope.locator('.request-reference').filter({ hasText: id })
    await reference.waitFor()
    await reference.getByRole('button', { name: '复制请求编号' }).click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), id)
  }
  try {
    await page.goto(settings)
    const app = page.locator('#app-display')
    await app.getByText('正在读取设置…', { exact: true }).waitFor()
    assert.equal(await app.locator('form').count(), 0)
    for (const id of ['admin-permissions', 'subsidy-rates']) {
      const unread = page.locator('#' + id)
      await unread.getByText('正在读取设置…', { exact: true }).waitFor()
      assert.equal(await unread.locator('input').count(), 0)
    }
    const appTop = await elementTop(app)
    finishInitialRead.resolve()
    const initial = page.getByTestId('settings-load-error')
    await initial.getByText('合成系统设置读取失败', { exact: true }).waitFor()
    assert.equal(await initial.locator('.el-alert__title').evaluate(element => getComputedStyle(element).fontSize), '14px')
    for (const [id, heading] of [['admin-permissions', '管理员权限'], ['subsidy-rates', '补助标准']]) {
      const unread = page.locator('#' + id)
      await unread.getByRole('alert').getByText(`设置尚未读取，暂时无法查看${heading}`, { exact: true }).waitFor()
      assert.equal(await unread.locator('input').count(), 0)
    }
    assertStablePosition(await elementTop(app), appTop, 'Application settings after the first read fails')
    assert.equal(await app.getByRole('button', { name: '保存应用显示', exact: true }).count(), 0)
    assert.equal(await page.getByText('合成系统设置读取失败', { exact: true }).count(), 1)
    await copy(initial, 'settings-initial-timeout')
    const retryInitial = initial.getByRole('button', { name: '重新加载设置', exact: true })
    const retryTop = await elementTop(retryInitial)
    await retryInitial.click()
    await initial.locator('button[aria-busy="true"]').waitFor()
    assertStablePosition(await elementTop(retryInitial), retryTop, 'Initial settings retry while loading')
    assertStablePosition(await elementTop(app), appTop, 'Application settings while retrying the first read')
    finishInitialRetry.resolve()
    await initial.waitFor({ state: 'hidden' })
    const title = app.getByRole('textbox', { name: '页面标题', exact: true })
    const save = app.getByRole('button', { name: '保存应用显示', exact: true })
    await title.waitFor()
    const original = await title.inputValue()
    await title.fill('合成未保存标题')
    await save.hover()
    await assertColor(save, 'background-color', actionHoverBlue)
    await save.click()
    await assertColor(save.and(app.locator('.el-button.is-loading')), 'background-color')
    assert(await save.isDisabled())
    finishFirstSave.resolve()
    await copy(app.getByTestId('settings-save-error'), 'settings-save-timeout')
    assert.equal(await title.inputValue(), '合成未保存标题')
    await save.click()
    const conflict = page.locator('#settings-version-conflict')
    await copy(conflict, 'settings-save-conflict')
    assert.equal(await page.getByTestId('settings-save-error').count(), 1)
    for (const [id, label] of [['app-display', '应用显示'], ['admin-permissions', '管理员权限'], ['subsidy-rates', '补助标准']]) {
      const card = page.locator('#' + id)
      assert(await card.getByRole('button', { name: '保存' + label, exact: true }).isDisabled())
      await card.getByRole('button', { name: '查看版本冲突', exact: true }).click()
      assert(await conflict.evaluate(el => el === document.activeElement))
      if (mobile) {
        const directory = await page.locator('.settings-navigation-panel').boundingBox()
        assert((await elementTop(conflict)) >= directory.y + directory.height)
      }
    }
    const reload = conflict.getByRole('button', { name: '重新加载设置', exact: true })
    const confirmation = page.getByRole('dialog', { name: '重新加载设置', exact: true })
    await reload.click()
    await confirmation.getByRole('button', { name: '取消', exact: true }).click()
    await confirmation.waitFor({ state: 'hidden' })
    assert.equal(await title.inputValue(), '合成未保存标题')
    failReload = true
    const reloadOffset = () => reload.evaluate(button => button.getBoundingClientRect().top
      - button.closest('#settings-version-conflict').getBoundingClientRect().top)
    const reloadTop = await reloadOffset()
    await reload.click()
    await confirmation.getByRole('button', { name: '重新加载', exact: true }).click()
    await conflict.getByText('合成冲突重新加载失败', { exact: true }).waitFor()
    assertStablePosition(await reloadOffset(), reloadTop, 'Settings reload action within the notice after a recovery failure')
    await copy(conflict, 'settings-reload-timeout')
    assert.equal(await title.inputValue(), '合成未保存标题')
    await reload.click()
    await confirmation.getByRole('button', { name: '重新加载', exact: true }).click()
    await conflict.waitFor({ state: 'hidden' })
    assert.equal(await title.inputValue(), original)
    const recovery = page.getByRole('region', { name: '异常提交恢复', exact: true })
    await recovery.getByText('展开人工核对与恢复', { exact: true }).click()
    await recovery.getByRole('textbox', { name: '提交编号', exact: true }).fill('synthetic-recovery')
    await recovery.locator('label.el-radio').filter({ hasText: '已找到审批' }).click()
    await recovery.getByRole('textbox', { name: '钉钉审批实例 ID', exact: true }).fill('synthetic-instance')
    await recovery.getByTestId('verification-note').fill('合成核对过程')
    const recover = recovery.getByRole('button', { name: '绑定审批并继续核对', exact: true })
    await recover.click()
    await copy(recovery.locator('.submission-recovery-result'), 'synthetic-recovery-result')
    await recover.click()
    await copy(recovery.locator('.submission-recovery-result'), 'synthetic-recovery-current')
    assert.equal(await recovery.getByText('合成审批回读未确认', { exact: true }).count(), 0)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  } finally {
    finishInitialRead.resolve()
    finishInitialRetry.resolve()
    finishFirstSave.resolve()
    await page.unroute(path)
    await page.unroute(recoveryPath)
  }
  await page.goto(mobile ? '/m' : '/')
  console.log(`PASS ${currentCase}`)
}

async function prepareLogAction(page, button) {
  // Finish the filter transition and Playwright's own scrolling before
  // measuring. A button at the viewport edge can scroll again on click.
  await page.locator('.el-select__popper:visible').first().waitFor({ state: 'hidden' })
  await button.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
  await button.click({ trial: true })
}

async function assertStableLogRefresh(page, card, list, endpoint) {
  const button = card.getByRole('button', { name: '刷新列表', exact: true })
  await prepareLogAction(page, button)
  const path = new URL(`/api/admin/diagnostics/request-logs/${endpoint}`, page.url()).href
  let release, received, routed
  let started = false
  const responseGate = new Promise(resolve => { release = resolve })
  const requestStarted = new Promise(resolve => { received = resolve })
  const routeFinished = new Promise(resolve => { routed = resolve })
  const handler = async route => {
    started = true
    received()
    try {
      await responseGate
      await route.continue()
    } finally {
      routed()
    }
  }
  await page.route(path, handler)
  try {
    const originalY = await page.evaluate(() => window.scrollY)
    await button.click()
    await requestStarted
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert(await list.isVisible(), 'Current rows remain visible during refresh')
    const pendingY = await page.evaluate(() => window.scrollY)
    assert(Math.abs(pendingY - originalY) <= 2, `${endpoint} refresh scrolled from ${originalY} to ${pendingY}`)
  } finally {
    release()
    if (started) await routeFinished
    await page.unroute(path, handler)
  }
  await button.and(card.locator('[aria-busy="true"]')).waitFor({ state: 'hidden' })
}

async function settingsReloadPosition(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-settings-reload-position-${page.viewportSize().width}`
  await page.addInitScript(() => {
    if (!location.pathname.endsWith('/settings')) return
    const getEntriesByType = performance.getEntriesByType.bind(performance)
    performance.getEntriesByType = type => type === 'navigation' ? [] : getEntriesByType(type)
    document.addEventListener('focusin', event => {
      // The in-app browser keeps focus on its reload button while settings mount.
      if (location.hash === '#request-diagnostics' && event.target.id === 'request-diagnostics') {
        event.stopImmediatePropagation()
      }
    }, true)
  })
  await page.goto(`${mobile ? '/m/settings' : '/admin/settings'}#receipt-keywords`)
  await page.waitForFunction(() => document.activeElement?.id === 'receipt-keywords')
  await page.locator('#receipt-keywords .settings-keyword-group').first().waitFor({ state: 'attached' })
  const historyLength = await page.evaluate(() => history.length)
  const { width, height } = page.viewportSize()
  await page.mouse.move(width / 2, height / 2)
  await page.mouse.wheel(0, 15000)
  const logLink = page.getByRole('link', { name: '日志与排查', exact: true })
  await page.getByRole('list', { name: '请求记录' }).waitFor()
  await page.mouse.wheel(0, 15000)
  await page.waitForFunction(() => window.scrollY + innerHeight >= document.documentElement.scrollHeight - 1)
  await page.waitForFunction(() => document.querySelector('.settings-section-nav [aria-current]')
    ?.getAttribute('href') === '#request-diagnostics')
  await page.waitForURL(url => url.hash === '#request-diagnostics')
  assert.equal(await page.evaluate(() => history.length), historyLength)
  const currentAddress = page.url()
  const logCard = page.locator('#request-diagnostics')
  const beforeReload = await logCard.evaluate(card => card.getBoundingClientRect().top)
  const keywordPath = `${new URL(currentAddress).origin}/api/admin/receipt-keywords`
  let resumeKeywords
  let pendingKeywords
  const deferredKeywords = new Promise(resolve => { resumeKeywords = resolve })
  const holdKeywords = route => {
    pendingKeywords = deferredKeywords.then(() => route.continue())
    return pendingKeywords
  }
  await page.route(keywordPath, holdKeywords)
  try {
    await page.reload()
    await page.waitForFunction(() => document.activeElement?.id === 'request-diagnostics')
  } finally {
    resumeKeywords()
    await pendingKeywords
    await page.unroute(keywordPath, holdKeywords)
  }
  await page.locator('#receipt-keywords .settings-keyword-group').first().waitFor({ state: 'attached' })
  await page.getByRole('list', { name: '请求记录' }).waitFor()
  await page.waitForFunction(before => {
    const position = document.getElementById('request-diagnostics')?.getBoundingClientRect()
    return position && Math.abs(position.top - before) <= 3
  }, beforeReload)
  assert.equal(await logLink.getAttribute('aria-current'), 'location')
  assert.equal(page.url(), currentAddress)
  const reopened = await page.context().newPage()
  try {
    await reopened.setViewportSize({ width, height })
    await reopened.goto(currentAddress)
    await reopened.getByRole('list', { name: '请求记录' }).waitFor()
    const selected = reopened.locator('.settings-section-nav [aria-current]')
    assert.equal(await selected.getAttribute('href'), '#request-diagnostics')
  } finally { await reopened.close() }
  console.log(`PASS ${currentCase}`)
}

async function loadVisibleRequestRecords(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-visible-request-records-${page.viewportSize().width}`
  const origin = new URL(page.url()).origin
  const pathname = mobile ? '/m/settings' : '/admin/settings'
  const listPath = `${origin}/api/admin/diagnostics/request-logs/list`
  let releaseResponse, pending
  const waitForRelease = new Promise(resolve => { releaseResponse = resolve })
  const holdList = route => {
    pending = waitForRelease.then(() => route.continue())
    return pending
  }
  await page.goto(`${pathname}#submission-recovery`)
  await page.waitForFunction(() => document.activeElement?.id === 'submission-recovery')
  await page.route(listPath, holdList)
  try {
    await page.reload()
    await page.waitForFunction(() => document.activeElement?.id === 'submission-recovery')
    const currentLink = page.locator('.settings-section-nav [aria-current]')
    const logs = page.locator('#request-diagnostics')
    await logs.getByText('正在读取记录…', { exact: true }).waitFor()
    await page.locator('#receipt-keywords .settings-keyword-group').first().waitFor({ state: 'attached' })
    assert.equal(await currentLink.getAttribute('href'), '#submission-recovery')
    const positions = () => page.evaluate(() => {
      const above = document.getElementById('submission-recovery').getBoundingClientRect()
      const logs = document.getElementById('request-diagnostics').getBoundingClientRect()
      return { above: above.top, logs: logs.top, logsInView: logs.top < innerHeight && logs.bottom > 0 }
    })
    const before = await positions()
    assert(before.logsInView)
    releaseResponse()
    await logs.getByRole('list', { name: '请求记录' }).waitFor()
    const after = await positions()
    assert(Math.abs(before.above - after.above) <= 2, 'The above card should stay in place when request records arrive')
    assert(Math.abs(before.logs - after.logs) <= 2, 'The log card should stay in place when request records arrive')
    assert.equal(await currentLink.getAttribute('href'), '#submission-recovery')
    assert.equal(new URL(page.url()).hash, '#submission-recovery')
  } finally {
    releaseResponse()
    await pending
    await page.unroute(listPath, holdList)
  }
  console.log(`PASS ${currentCase}`)
}

async function requestDiagnostics(page, context, mobile, csrfToken) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-request-diagnostics-${page.viewportSize().width}`
  const path = '/api/admin/diagnostics/request-logs/search'
  const bad = await context.request.post(path, {
    headers: { 'X-CSRF-Token': csrfToken }, data: { requestId: 'synthetic invalid reference' },
  })
  assert.equal(bad.status(), 422)
  const { requestId: diagnosticsRequestId } = await bad.json()
  const selfLog = await data(await context.request.post(path, {
    headers: { 'X-CSRF-Token': csrfToken }, data: { requestId: diagnosticsRequestId },
  }))
  assert.equal(selfLog.latest, null)
  const partialId = `synthetic-browser-detail-timeout-${page.viewportSize().width}`
  const partial = await data(await context.request.get('/api/oa/general-approvals', {
    params: { processCode: 'PROC-SYNTHETIC-PURCHASE', refresh: true },
    headers: { 'X-Request-ID': partialId },
  }))
  assert.equal(partial.requestId, partialId)
  assert.deepEqual(partial.batchIncompleteReasons, ['detail', 'timeout'])
  const newerId = `synthetic-browser-invalid-diagnosis-${page.viewportSize().width}`
  const newer = await context.request.post('/api/admin/oa/travel-approvals/diagnose', {
    headers: { 'X-CSRF-Token': csrfToken, 'X-Request-ID': newerId }, data: {},
  })
  assert.equal(newer.status(), 422)
  const requestId = newerId
  const successId = `synthetic-browser-logs-success-${page.viewportSize().width}`
  await data(await context.request.get('/api/admin/settings', { headers: { 'X-Request-ID': successId } }))
  await page.goto(mobile ? '/m/settings' : '/admin/settings')
  await page.getByRole('link', { name: '日志与排查', exact: true }).click()
  const card = page.getByRole('region', { name: '日志与排查', exact: true })
  const input = card.getByRole('textbox', { name: '请求编号', exact: true })
  const requestList = card.getByRole('list', { name: '请求记录' })
  const record = requestList.locator(`[data-request-id="${partialId}"]`)
  await record.getByText('读取审批详情超时', { exact: true }).waitFor()
  assert.doesNotMatch(await record.innerText(), /HTTP|\/api\//u)
  await assertVerticallyAligned(card.getByRole('tab'), 'Request and system log tabs')
  const search = card.locator('.request-diagnostics__search')
  await assertVerticallyAligned(search.locator('.el-input__wrapper, button[type="submit"]'), 'Request search button')
  if (page.viewportSize().width > 320) {
    await assertVerticallyAligned(search.locator('label, .el-input__wrapper'), 'Inline request ID label')
  }
  const filters = card.locator('.diagnostic-browser__fields label')
  const period = filters.first().locator('.el-select__selected-item').filter({ hasText: '最近 24 小时' })
  assert(await period.evaluate(el => el.scrollWidth <= el.clientWidth), 'Time range is not truncated')
  if (mobile) {
    const [time, , outcome] = await filters.evaluateAll(labels => labels.map(label => label.getBoundingClientRect().width))
    assertStablePosition(outcome, time, 'Wrapped result filter width')
  }
  await assertStableLogRefresh(page, card, requestList, 'list')
  await assertColor(record.getByRole('button', { name: '查看时间线' }))
  assert.equal(await requestList.locator(`[data-request-id="${successId}"]`).count(), 0)
  const ocr = requestList.locator('[data-request-id="preview-ocr-stages-001"]')
  await ocr.getByText('OCR 模型执行超时', { exact: true }).waitFor()
  assert.doesNotMatch(await ocr.innerText(), /HTTP|\/api\/|OCR_TIMEOUT/u)
  await ocr.getByRole('button', { name: '查看时间线' }).click()
  const ocrTimeline = ocr.getByRole('list', { name: '处理时间线' })
  await ocrTimeline.getByText('处理失败 · HTTP 200', { exact: true }).waitFor()
  const stages = ocrTimeline.getByLabel('OCR 阶段耗时')
  await stages.getByText('排队', { exact: true }).waitFor()
  await stages.getByText('读取文件', { exact: true }).waitFor()
  await stages.getByText('模型执行', { exact: true }).waitFor()
  await stages.getByText('失败 · 3000 ms', { exact: true }).waitFor()
  await ocr.getByLabel('请求处理统计').getByText('记录事件', { exact: true }).waitFor()
  assert.equal(await ocr.getByRole('button', { name: /技术详情/u }).count(), 0)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  await ocr.getByRole('button', { name: '收起时间线' }).click()
  await card.locator('.el-select:visible').filter({ has: page.getByRole('combobox', { name: '业务', exact: true }) }).click()
  await page.getByRole('option', { name: '审批查询', exact: true }).click()
  const inspect = record.getByRole('button', { name: '查看时间线' })
  await prepareLogAction(page, inspect)
  const beforeInspect = await page.evaluate(() => window.scrollY)
  await inspect.click()
  const timeline = card.getByRole('list', { name: '处理时间线' })
  await timeline.getByText('审批查询未完成 · HTTP 200', { exact: true }).waitFor()
  await timeline.getByText('审批详情读取失败、等待响应超时', { exact: true }).waitFor()
  const eventResult = timeline.locator('.request-diagnostics__event-result').last()
  const resultX = (await eventResult.boundingBox()).x
  const alignment = mobile ? eventResult.locator('xpath=preceding-sibling::*[1]') : record.locator('.diagnostic-browser__meta')
  assert(Math.abs(resultX - (await alignment.boundingBox()).x) <= 1)
  assert.equal(await record.getByRole('list', { name: '处理时间线' }).count(), 1)
  assert(Math.abs(await page.evaluate(() => window.scrollY) - beforeInspect) <= 2)
  assert(await timeline.locator('.el-timeline-item__node--warning').last().evaluate(node => {
    const box = node.getBoundingClientRect()
    const pane = node.closest('.el-tabs__content').getBoundingClientRect()
    return box.left >= pane.left && box.right <= pane.right
  }))
  await card.getByRole('button', { name: '复制排查摘要' }).click()
  await card.getByRole('button', { name: '复制排查摘要' }).and(card.locator('[title="已复制排查摘要"]')).waitFor()
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /审批查询未完成 · HTTP 200/u)
  await record.getByRole('button', { name: '收起时间线' }).click()
  const newerRow = requestList.locator(`[data-request-id="${newerId}"]`)
  await newerRow.getByRole('button', { name: '查看时间线' }).click()
  await newerRow.getByText('错误码 VALIDATION_ERROR', { exact: true }).waitFor()
  await prepareLogAction(page, inspect)
  const priorTop = (await inspect.boundingBox()).y
  await inspect.click()
  await record.getByRole('list', { name: '处理时间线' }).waitFor()
  const collapse = record.getByRole('button', { name: '收起时间线' })
  assert(Math.abs((await collapse.boundingBox()).y - priorTop) <= 2)
  await collapse.click()
  await record.waitFor()
  await card.locator('.el-select:visible').filter({ has: page.getByRole('combobox', { name: '业务', exact: true }) }).click()
  await page.getByRole('option', { name: '系统设置', exact: true }).click()
  await card.locator('.el-select:visible').filter({ has: page.getByRole('combobox', { name: '结果', exact: true }) }).click()
  await page.getByRole('option', { name: '全部结果', exact: true }).click()
  const successfulRow = requestList.locator(`[data-request-id="${successId}"]`)
  await successfulRow.getByText(/成功/u).waitFor()
  const logListPath = '**/api/admin/diagnostics/request-logs/list'
  const failLogRetry = Promise.withResolvers()
  const finishLogRetry = Promise.withResolvers()
  let listReads = 0
  const readLogs = localRoute(new URL(page.url()).origin, async route => {
    if (++listReads < 3) {
      if (listReads === 2) await failLogRetry.promise
      return route.fulfill(failure(504, 'SYNTHETIC_TIMEOUT', '合成日志刷新失败', `browser-list-timeout-${listReads}`))
    }
    await finishLogRetry.promise
    return route.continue()
  })
  await page.route(logListPath, readLogs)
  try {
    const viewport = page.viewportSize()
    if (viewport.width === 320) await page.setViewportSize({ ...viewport, height: 568 })
    const refresh = card.getByRole('button', { name: '刷新列表', exact: true })
    await prepareLogAction(page, refresh)
    const status = card.locator('.diagnostic-browser__feedback')
    const idle = await status.boundingBox()
    const idleText = await status.getByRole('status').boundingBox()
    assert(idle.y + idle.height <= idleText.y + idleText.height + 1)
    const refreshBox = await refresh.boundingBox()
    await refresh.click()
    const retry = card.getByRole('button', { name: '重试读取', exact: true })
    await retry.waitFor()
    const retryBox = await retry.boundingBox()
    assert.deepEqual(retryBox, refreshBox, 'The refresh button stays in place after a failed request')
    assert(await retry.evaluate(button => {
      const box = button.getBoundingClientRect()
      return [box.top + 2, box.bottom - 2].every(y =>
        button.contains(document.elementFromPoint(box.left + box.width / 2, y)))
    }), 'The entire log retry action is reachable before scrolling')
    await retry.focus()
    await page.keyboard.press('Enter')
    const pending = card.locator('.diagnostic-browser__refresh[aria-busy="true"]')
    await pending.waitFor()
    assert(await retry.evaluate(button => button === document.activeElement))
    assert.deepEqual(await retry.boundingBox(), refreshBox, 'The retry button stays in place during a request')
    await card.getByText('合成日志刷新失败', { exact: true }).waitFor()
    failLogRetry.resolve()
    await card.getByText('browser-list-timeout-2', { exact: true }).waitFor()
    assert(await retry.evaluate(button => button === document.activeElement))
    await page.keyboard.press('Enter')
    await pending.waitFor()
    finishLogRetry.resolve()
    await retry.waitFor({ state: 'hidden' })
    assert(await refresh.evaluate(button => button === document.activeElement))
    assertStablePosition(await elementTop(refresh), refreshBox.y, 'Log refresh after recovering')
    if (viewport.width === 320) await page.setViewportSize(viewport)
  } finally {
    failLogRetry.resolve()
    finishLogRetry.resolve()
    await page.unroute(logListPath, readLogs)
  }
  const employeeFilter = card.getByRole('group', { name: '员工筛选', exact: true })
  const openEmployeePicker = employeeFilter.getByRole('button', { name: '选择员工', exact: true })
  await openEmployeePicker.click()
  const employeePicker = page.getByRole('dialog', { name: '选择员工', exact: true })
  await employeePicker.getByRole('textbox', { name: '员工姓名或 userId' }).fill('mock-user')
  await waitForDialogAnimation(employeePicker)
  const searchEmployees = employeePicker.getByRole('button', { name: '搜索', exact: true })
  const cancelEmployeePicker = employeePicker.getByRole('button', { name: '取消', exact: true })
  const employeeResult = employeePicker.getByRole('button', { name: /mock-user/u })
  const searchInput = employeePicker.getByRole('textbox', { name: '员工姓名或 userId' })
  await searchEmployees.click()
  await employeeResult.waitFor()
  const employeeResults = await employeePicker.locator('.employee-directory-results').boundingBox()
  assert(employeeResults.height <= (await employeeResult.boundingBox()).height + 8)
  const resultTop = await elementTop(employeeResult)
  const inputWidth = (await searchInput.boundingBox()).width
  const searchTop = await elementTop(searchEmployees)
  const cancelTop = await elementTop(cancelEmployeePicker)
  const employeePath = '**/api/admin/diagnostics/request-logs/employees'
  await page.route(employeePath, localRoute(new URL(page.url()).origin, route =>
    route.fulfill(failure(504, 'SYNTHETIC_TIMEOUT', '合成员工查询超时', 'browser-employee-timeout'))), { times: 1 })
  await searchEmployees.click()
  const employeeError = employeePicker.locator('.actionable-alert')
  await employeeError.getByText('合成员工查询超时', { exact: true }).waitFor()
  await assertColor(employeeError.locator('.el-alert__title'), 'color', dangerTextColor)
  const retrySearch = employeeError.getByRole('button', { name: '重试查询', exact: true })
  await assertColor(retrySearch)
  const employeeRetryTop = await elementTop(retrySearch)
  assertStablePosition(await elementTop(searchEmployees), searchTop, 'Employee search after failure')
  assertStablePosition(await elementTop(employeeResult), resultTop, 'Employee result after failure')
  const finishEmployeeRetry = Promise.withResolvers()
  await page.route(employeePath, localRoute(new URL(page.url()).origin, async route => {
    await finishEmployeeRetry.promise
    await route.continue()
  }), { times: 1 })
  try {
    await retrySearch.focus()
    await retrySearch.press('Enter')
    await employeeError.locator('button[aria-busy="true"]:focus').waitFor()
    assertStablePosition(await elementTop(employeeResult), resultTop, 'Employee result while retrying')
    assertStablePosition(await elementTop(retrySearch), employeeRetryTop, 'Employee retry while loading')
    assertStablePosition((await searchInput.boundingBox()).width, inputWidth, 'Employee search width while retrying')
    finishEmployeeRetry.resolve()
    await employeeError.waitFor({ state: 'hidden' })
    assert(await searchInput.evaluate(input => document.activeElement === input))
  } finally {
    finishEmployeeRetry.resolve()
  }
  await employeeResult.waitFor()
  assertStablePosition(await elementTop(employeeResult), resultTop, 'Employee result after recovery')
  assertStablePosition(await elementTop(searchEmployees), searchTop, 'Employee search after recovery')
  assertStablePosition(await elementTop(cancelEmployeePicker), cancelTop, 'Employee cancel after recovery')
  await page.route(employeePath, localRoute(new URL(page.url()).origin, route => route.fulfill({
    json: { success: true, data: {
      items: [{ id: 'mock-user', name: '合成验收员工', departmentNames: ['合成验收部门'] }],
      warning: '暂时无法查询钉钉通讯录。当前显示本地候选。',
    } },
  })), { times: 1 })
  await searchInput.fill('合成验收员工')
  await searchEmployees.click()
  const directoryWarning = employeePicker.locator('.el-alert--warning')
  await directoryWarning.getByText(/当前显示本地候选/).waitFor()
  await assertColor(directoryWarning, 'background-color', 'rgb(253, 246, 236)')
  assert.equal(await employeePicker.getByText('上次查询', { exact: true }).count(), 0)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  const filtered = page.waitForResponse(response =>
    response.url().endsWith('/api/admin/diagnostics/request-logs/list')
      && response.request().postDataJSON()?.employeeId === 'mock-user')
  await employeeResult.waitFor()
  await employeeResult.click()
  assert.equal((await filtered).status(), 200)
  await requestList.locator(`[data-request-id="${successId}"]`).waitFor()
  await employeeFilter.getByRole('button', { name: '清除筛选', exact: true }).click()
  await employeeFilter.getByText('全部员工', { exact: true }).waitFor()
  await card.getByRole('tab', { name: '系统事件', exact: true }).click()
  const systemList = card.getByRole('list', { name: '系统事件' })
  const calendar = systemList.getByRole('listitem').filter({ hasText: /2099 年\s*节假日获取未完成/u })
  await calendar.getByText('已恢复 · 2 次', { exact: true }).waitFor()
  await calendar.getByText(/恢复时间/u).waitFor()
  assert.equal(await calendar.getByText(/年度安排可能尚未补齐/u).count(), 0)
  await systemList.getByText('OA 后台取任务失败', { exact: true }).waitFor()
  assert.equal(await page.getByRole('link', { name: '日志与排查', exact: true }).getAttribute('aria-current'), 'location')
  const pageEndGap = await card.evaluate(el =>
    document.documentElement.scrollHeight - (el.getBoundingClientRect().bottom + window.scrollY))
  assert(Math.abs(pageEndGap - 80) <= 1, `Expected 80 px below the settings card, got ${pageEndGap}`)
  await card.locator('.el-select:visible').filter({ has: page.getByRole('combobox', { name: '时间范围', exact: true }) }).click()
  const hourFilter = page.waitForResponse(response =>
    response.url().endsWith('/api/admin/diagnostics/request-logs/system-events')
      && response.request().postDataJSON()?.hours === 1)
  await page.getByRole('option', { name: '最近 1 小时', exact: true }).click()
  assert.equal((await hourFilter).status(), 200)
  await calendar.waitFor()
  await assertStableLogRefresh(page, card, systemList, 'system-events')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  await card.getByRole('tab', { name: '请求记录', exact: true }).click()
  await input.fill(requestId)
  await card.getByRole('button', { name: '查询', exact: true }).click()
  await card.getByRole('heading', { name: '处理时间线' }).waitFor()
  await timeline.getByText('错误码 VALIDATION_ERROR', { exact: true }).waitFor()
  await timeline.getByText('HTTP 422', { exact: true }).waitFor()
  const manualResult = timeline.locator('.request-diagnostics__event-result').last()
  const manualResultBox = await manualResult.boundingBox()
  if (mobile) {
    const step = await manualResult.locator('xpath=preceding-sibling::*[1]').boundingBox()
    assert(Math.abs(manualResultBox.x - step.x) <= 1 && manualResultBox.y >= step.y + step.height)
  } else {
    const block = await card.getByRole('region', { name: '排查结果' }).boundingBox()
    assert(Math.abs(manualResultBox.x - block.x - block.width / 2) <= 1)
    assert(Math.abs(manualResultBox.x - resultX) <= 1)
  }
  await assertColor(timeline.locator('time').first(), 'color', supportingTextColor)
  assert.equal(await input.inputValue(), requestId)
  assert.equal(await card.getByRole('button', { name: '复制请求编号', exact: true }).count(), 0)
  await input.fill('synthetic-absent-reference')
  await input.press('Enter')
  await card.getByText('当前可查范围内未找到该编号。', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  const back = page.getByRole('link', { name: '返回报销单', exact: true })
  assert(await back.evaluate(el => {
    const rect = el.getBoundingClientRect()
    return window.scrollY > 200 && rect.top >= 0 && rect.bottom <= 85 && rect.right <= innerWidth
  }))
  await back.click()
  await page.waitForURL(new URL(mobile ? '/m' : '/', page.url()).href)
  console.log(`PASS ${currentCase}`)
}

async function switchFromLongTimeline(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-switch-request-timeline-${page.viewportSize().width}`
  const origin = new URL(page.url()).origin
  const endpoint = origin + '/api/admin/diagnostics/request-logs/'
  const at = new Date().toISOString()
  const event = {
    id: 1, at, kind: 'http', operation: '/api/admin/settings',
    status: 503, durationMs: 3000, errorCode: 'INTERNAL_ERROR',
  }
  const short = { ...event, requestId: 'synthetic-timeline-short', category: 'settings', outcome: 'failure' }
  const login = {
    ...event, operation: '/api/auth/dingtalk', method: 'POST', status: 504, errorCode: 'DINGTALK_REQUEST_TIMEOUT',
  }
  const long = { ...login, requestId: 'synthetic-timeline-long', category: 'other', outcome: 'failure' }
  const sourceId = 'synthetic-timeline-source'
  const source = { id: 10, at, kind: 'source', operation: 'workflow_form_schema_read', sourceRequestId: sourceId }
  const updated = { ...event, id: 11, status: 504, errorCode: 'SYNTHETIC_UPDATED_ERROR' }
  let finishShort, finishRefresh
  let refreshed = false
  let failedRefresh = false
  const waitForShort = new Promise(resolve => { finishShort = resolve })
  const waitForRefresh = new Promise(resolve => { finishRefresh = resolve })
  const sendList = localRoute(origin, route => route.fulfill({
    json: { success: true, data: { items: [long, refreshed ? { ...short, ...updated } : short], nextCursor: null } },
  }))
  const sendTimeline = localRoute(origin, async route => {
    const { requestId } = route.request().postDataJSON()
    let events
    if (requestId === long.requestId) {
      events = Array.from({ length: 8 }, (_, i) => ({ ...login, id: i + 1 }))
    } else if (requestId === short.requestId) {
      await (refreshed ? waitForRefresh : waitForShort)
      if (refreshed && !failedRefresh) {
        failedRefresh = true
        return route.fulfill({ status: 503, json: { error: {
          code: 'REQUEST_LOG_UNAVAILABLE', message: '模拟详情更新失败',
        } } })
      }
      events = [source, refreshed ? updated : event]
    } else {
      assert.equal(requestId, sourceId)
      events = [{ ...event, errorCode: 'SYNTHETIC_SOURCE_ERROR' }]
    }
    return route.fulfill({
      json: { success: true, data: { requestId, latest: events.at(-1), events, nextAfterId: null } },
    })
  })
  await page.route(endpoint + 'list', sendList)
  await page.route(endpoint + 'search', sendTimeline)
  try {
    await page.goto(`${mobile ? '/m/settings' : '/admin/settings'}#request-diagnostics`)
    const [upper, lower] = [long, short].map(({ requestId }) => page.locator(`[data-request-id="${requestId}"]`))
    await upper.getByText('钉钉登录超时', { exact: true }).waitFor()
    await upper.getByRole('button', { name: '查看时间线' }).click()
    const firstTimeline = upper.getByRole('list', { name: '处理时间线' })
    await firstTimeline.waitFor()
    const button = lower.getByRole('button', { name: /^(查看|收起)时间线$/u })
    await button.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
    const originalTop = (await button.boundingBox()).y
    const originalScroll = await page.evaluate(() => window.scrollY)
    await button.click()
    await lower.getByText('正在查询…', { exact: true }).waitFor()
    assert(Math.abs((await page.evaluate(() => window.scrollY)) - originalScroll) <= 2,
      'Opening another timeline should keep the whole page in place during loading')
    assert(Math.abs((await button.boundingBox()).y - originalTop) <= 2)
    finishShort()
    const secondTimeline = lower.getByRole('list', { name: '处理时间线' })
    await secondTimeline.waitFor()
    assert(Math.abs((await page.evaluate(() => window.scrollY)) - originalScroll) <= 2)
    assert(Math.abs((await button.boundingBox()).y - originalTop) <= 2)
    assert.equal(await firstTimeline.count(), 1)
    const sourceButton = lower.getByRole('button', { name: '查看原请求' })
    await sourceButton.focus()
    const beforeSource = await page.evaluate(() => window.scrollY)
    await sourceButton.press('Enter')
    const dialog = page.getByRole('dialog', { name: `原请求 ${sourceId}` })
    await dialog.getByText('错误码 SYNTHETIC_SOURCE_ERROR', { exact: true }).waitFor()
    const sourceHeading = dialog.getByRole('heading', { name: `原请求 ${sourceId}` })
    await page.waitForFunction(el => document.activeElement === el, await sourceHeading.elementHandle())
    assert(Math.abs((await page.evaluate(() => window.scrollY)) - beforeSource) <= 2)
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    assert.equal(await secondTimeline.count(), 1)
    assert.equal(await page.getByRole('textbox', { name: '请求编号' }).inputValue(), short.requestId)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '查看原请求')
    assert(Math.abs((await page.evaluate(() => window.scrollY)) - beforeSource) <= 2)

    refreshed = true
    const card = page.getByRole('region', { name: '日志与排查' })
    await card.getByRole('button', { name: '刷新列表' }).click()
    await lower.getByText('上次查询 · HTTP 503', { exact: true }).waitFor()
    await lower.getByText('正在更新…', { exact: true }).waitFor()
    finishRefresh()
    await lower.getByText('模拟详情更新失败', { exact: true }).waitFor()
    await lower.getByRole('button', { name: '复制排查摘要' }).click()
    await lower.getByRole('button', { name: '复制排查摘要' }).and(lower.locator('[title="已复制排查摘要"]')).waitFor()
    const summary = await page.evaluate(() => navigator.clipboard.readText())
    assert.match(summary, /上次查询 · HTTP 503/u)
    assert.match(summary, /详情更新失败/u)
    await card.getByRole('button', { name: '刷新列表' }).click()
    await lower.getByText('最近记录 · HTTP 504', { exact: true }).waitFor()
    assert.equal(await firstTimeline.count(), 1)

    const collapse = lower.getByRole('button', { name: '收起时间线' })
    await collapse.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
    const beforeCollapse = await page.evaluate(() => window.scrollY)
    await collapse.click()
    assert.equal(await secondTimeline.count(), 0)
    assert.equal(await firstTimeline.count(), 1)
    assert(Math.abs((await page.evaluate(() => window.scrollY)) - beforeCollapse) <= 2)
  } finally {
    finishShort()
    finishRefresh()
    await page.unroute(endpoint + 'list', sendList)
    await page.unroute(endpoint + 'search', sendTimeline)
  }
  await page.goto(mobile ? '/m' : '/')
  console.log(`PASS ${currentCase}`)
}

async function openTimelineNeighborWhileLoading(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-open-timeline-neighbor-${page.viewportSize().width}`
  const origin = new URL(page.url()).origin
  const endpoint = origin + '/api/admin/diagnostics/request-logs/'
  const event = { id: 1, at: new Date().toISOString(), kind: 'http', operation: '/api/admin/settings', status: 503 }
  const rows = Array.from({ length: 18 }, (_, i) => ({
    ...event, id: i + 1, requestId: `synthetic-neighbor-${i}`, category: 'settings', outcome: 'failure',
  }))
  const list = localRoute(origin, route => route.fulfill({
    json: { data: { items: rows, nextCursor: null } },
  }))
  const settings = `${mobile ? '/m/settings' : '/admin/settings'}#request-diagnostics`
  await page.route(endpoint + 'list', list)
  try {
    for (const neighbor of [2, 4]) {
      let finishFirst
      const waitForFirst = new Promise(resolve => { finishFirst = resolve })
      const search = localRoute(origin, async route => {
        const { requestId } = route.request().postDataJSON()
        const first = requestId === rows[3].requestId
        if (first) await waitForFirst
        const events = Array.from({ length: first ? 14 : 4 }, (_, i) => ({ ...event, id: i + 1 }))
        return route.fulfill({ json: { data: { requestId, latest: events.at(-1), events, nextAfterId: null } } })
      })
      await page.route(endpoint + 'search', search)
      try {
        await page.goto(mobile ? '/m' : '/')
        await page.goto(settings)
        const row = index => page.locator(`[data-request-id="${rows[index].requestId}"]`)
        await row(3).getByRole('button', { name: '查看时间线' }).click()
        await row(3).getByText('正在查询…', { exact: true }).waitFor()
        const button = row(neighbor).getByRole('button', { name: /^(查看|收起)时间线$/u })
        await button.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
        const top = (await button.boundingBox()).y
        await button.click()
        await row(neighbor).getByRole('list', { name: '处理时间线' }).waitFor()
        finishFirst()
        await row(3).getByRole('list', { name: '处理时间线' }).waitFor()
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        assert(Math.abs((await button.boundingBox()).y - top) <= 2,
          `Opening row ${neighbor} should hold its position when the first request finishes`)
      } finally {
        finishFirst()
        await page.unroute(endpoint + 'search', search)
      }
    }
  } finally {
    await page.unroute(endpoint + 'list', list)
  }
  await page.goto(mobile ? '/m' : '/')
  console.log(`PASS ${currentCase}`)
}

async function longApprovalSummary(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-long-approval-summary-${page.viewportSize().width}`
  await openKind(page, 'general', false)
  if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /基本信息/ }).click()
  const section = page.getByTestId('general-approval-section')
  const path = '**/api/oa/general-approvals*'
  const duplicateCode = 'PROC-' + 'AB'.repeat(20)
  const label = '合成项目核对信息'
  const longValue = '合成审批AR20261130'.repeat(12)
  await page.route(path, localRoute(new URL(page.url()).origin, async route => {
    const response = await route.fetch()
    const envelope = await response.json()
    envelope.data?.templates?.push({ name: '合成采购申请', processCode: duplicateCode })
    const item = envelope.data?.items?.[0]
    if (item) {
      item.summaryFields = [{ label, value: longValue }]
      item.businessId = longValue
    }
    return route.fulfill({ response, json: envelope })
  }))
  try {
    await expandGeneralApprovals(section)
    await section.locator('.approval-category-filter input:not(:disabled)').waitFor()
    await section.locator('.approval-category-filter .el-select:visible').click()
    const duplicate = page.getByRole('option', { name: `合成采购申请（${duplicateCode}）`, exact: true })
    await duplicate.waitFor()
    await page.waitForFunction(() => !document.querySelector('.el-popper[class*="-enter-active"]'))
    assert(await duplicate.evaluate(el => {
      const { left, right } = el.getBoundingClientRect()
      return left >= 0 && right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1
    }))
    await page.getByRole('option', { name: '合成采购申请（PROC-SYNTHETIC-PURCHASE）', exact: true }).click()
    const field = section.getByTestId('approval-summary-fields').locator('small').filter({ hasText: label }).first()
    await field.waitFor()
    assert((await field.textContent()).includes(longValue))
    await assertColor(field, 'color', supportingTextColor)
    assert(await field.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && getComputedStyle(el).whiteSpace !== 'nowrap'))
    const number = section.locator('.travel-approval-row:not(.is-selected) .approval-business-id')
      .filter({ hasText: longValue }).first()
    await assertColor(number, 'color', 'rgb(146, 149, 155)')
    assert(await number.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  } finally {
    await page.unroute(path)
    await page.goto(mobile ? '/m' : '/')
  }
  console.log(`PASS ${currentCase}`)
}

async function paymentProofCap(page, context, mobile, draft) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-payment-proof-cap-${page.viewportSize().width}`
  const origin = new URL(page.url()).origin
  const saved = await data(await context.request.get(draft.path))
  const files = await data(await context.request.get(draft.path + '/files'))
  const proof = files.items.find(file => file.id === draft.proofId)
  const attached = Array.from({ length: 100 }, (_, index) => ({
    ...proof, id: 'synthetic-cap-' + index, name: '合成额度凭证 ' + index + '.png',
  }))
  const draftPath = origin + draft.path
  await page.route(draftPath, localRoute(origin, route => route.request().method() === 'GET'
    ? route.fulfill({ json: { data: {
      ...saved, input: {
        ...saved.input,
        items: saved.input.items.map(item => item.description === '合成打印耗材'
          ? { ...item, paymentProofFileIds: attached.map(file => file.id) } : item),
      },
    } } })
    : route.continue()))
  await page.route(draftPath + '/files', localRoute(origin, route => route.fulfill({
    json: { data: { ...files, items: [...files.items, ...attached] } },
  })))
  try {
    await page.reload()
    await openKind(page, 'travel', mobile)
    const loose = page.locator(`[data-material-file-id="${draft.proofId}"]`)
    await loose.getByRole('button', { name: '关联费用', exact: true }).click()
    const picker = page.getByRole('dialog', { name: '关联费用', exact: true })
    const choices = mobile ? picker.locator('.expense-association-option') : page.getByRole('menuitem')
    await choices.filter({ hasText: '合成原票费用' }).waitFor()
    assert.equal(await choices.filter({ hasText: '合成打印耗材' }).count(), 0)
    await page.keyboard.press('Escape')
    if (mobile) await picker.waitFor({ state: 'hidden' })
    assert.equal((await data(await context.request.get(draft.path))).revision, saved.revision)
  } finally {
    await page.unroute(draftPath)
    await page.unroute(draftPath + '/files')
    await page.goto(mobile ? '/m' : '/')
  }
  console.log(`PASS ${currentCase}`)
}

async function submissionNotices(page, mobile, draft) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-submission-notices-${page.viewportSize().width}`
  const origin = new URL(page.url()).origin
  const viewport = page.viewportSize()
  const lockedRead = Promise.withResolvers()
  const configPath = '**/api/config/public'
  const longTitle = localRoute(origin, async route => {
    const response = await route.fetch()
    const body = await response.json()
    await route.fulfill({ response, json: { ...body, data: { ...body.data, appTitle: '智能差旅费用报销管理及申请' } } })
  })
  if (mobile && viewport.width === 320) await page.route(configPath, longTitle)
  const draftPath = origin + draft.path
  const discoveryPath = `**/api/oa/reimbursements/drafts/${draft.id}/submission`
  const submissionId = 'browser-synthetic-submission'
  const progressPath = `**/api/oa/reimbursements/submissions/${submissionId}`
  const requestId = 'oa-0123456789abcdef0123456789abcdef'
  const date = new Date().toISOString()
  const record = {
    submissionId, draftId: draft.id, status: 'FAILED_RETRYABLE', statusVersion: 1,
    attemptCount: 1, processInstanceId: null, businessId: null, approvalUrl: null,
    error: { code: 'SYNTHETIC_TIMEOUT', message: '上传审批附件超时，系统将自动重试', requestId },
    pollAfterMs: 30_000, createdAt: date, updatedAt: date, submittedAt: null,
  }
  let discoveryReads = 0
  let progressReads = 0
  let finalRecord
  await page.route(draftPath, localRoute(origin, async route => {
    assert.equal(route.request().method(), 'GET')
    await lockedRead.promise
    const response = await route.fetch()
    const envelope = await response.json()
    envelope.data = { ...envelope.data, status: 'LOCKED', lockedAt: date }
    await route.fulfill({ response, json: envelope })
  }))
  await page.route(discoveryPath, localRoute(origin, route => {
    assert.equal(route.request().method(), 'GET')
    discoveryReads += 1
    return discoveryReads === 1 ? route.fulfill({ status: 504, json: {
      error: { code: 'SYNTHETIC_TIMEOUT', message: '读取提交记录超时，请稍后重试' }, requestId,
    } }) : route.fulfill({ json: { data: record } })
  }))
  await page.route(progressPath, localRoute(origin, route => {
    assert.equal(route.request().method(), 'GET')
    progressReads += 1
    return route.fulfill({ json: { data: finalRecord ?? {
      ...record, status: 'MANUAL_REVIEW', statusVersion: 2, pollAfterMs: 0,
      error: { code: 'OA_CREATE_UNCERTAIN', message: '暂时无法确认钉钉审批是否已创建', requestId },
    } } })
  }))
  const notice = page.getByTestId('submission-status')
  async function checkAction(name, type) {
    const button = notice.getByRole('button', { name, exact: true })
    await button.waitFor()
    assert.match(await button.getAttribute('class'), /\bis-link\b/)
    assert((await notice.getAttribute('class')).split(' ').includes(`el-alert--${type}`))
    const buttonBox = await button.boundingBox()
    const iconBox = await notice.locator('.el-alert__icon').boundingBox()
    const titleBox = await notice.locator('.el-alert__title').boundingBox()
    assert(buttonBox && iconBox && titleBox)
    assert.equal(await notice.locator('.el-alert__title').evaluate(element => getComputedStyle(element).fontSize), '16px')
    const noticeColor = type === 'error' ? dangerTextColor : 'rgb(230, 162, 60)'
    await assertColor(notice.locator('.el-alert__title'), 'color', noticeColor)
    await assertColor(notice.locator('.el-alert__icon'), 'color', noticeColor)
    await page.mouse.move(0, 0)
    await assertColor(button)
    assert(Math.abs(iconBox.y + iconBox.height / 2 - titleBox.y - titleBox.height / 2) <= 2)
    if (mobile) assert(buttonBox.y >= titleBox.y + titleBox.height)
    else assert(Math.abs(buttonBox.y + buttonBox.height / 2 - iconBox.y - iconBox.height / 2) <= 2)
    assert(buttonBox.x + buttonBox.width <= page.viewportSize().width)
    await button.click()
  }
  try {
    if (!mobile) await page.setViewportSize({ ...viewport, width: 320 })
    await page.goto(mobile ? '/m' : '/')
    await page.getByTestId('autosave-status').getByText('加载中', { exact: true }).waitFor()
    const kinds = page.getByRole('radiogroup', { name: '报销类型' })
    const kindsTop = await elementTop(kinds)
    lockedRead.resolve()
    await notice.getByText('读取提交记录超时', { exact: true }).waitFor()
    await page.getByTestId('workspace-status').getByText('已锁定', { exact: true }).waitFor()
    assertStablePosition(await elementTop(kinds), kindsTop, 'Workspace header after restoring a locked draft')
    await page.setViewportSize(viewport)
    await assertColor(notice.locator('.request-reference'), 'color', 'rgb(139, 140, 147)')
    await checkAction('重新查找提交记录', 'error')
    await notice.getByText('上传审批附件超时', { exact: true }).waitFor()
    await checkAction('刷新提交进度', 'warning')
    await notice.getByText('提交结果待核对', { exact: true }).waitFor()
    await notice.getByText(/我发起的/).waitFor()
    await notice.getByText(/同一笔费用请等原提交核对完成后再处理/).waitFor()
    await notice.getByText(/报销其他费用可点右上角/).waitFor()
    assert.equal(await notice.getByRole('button', { name: '刷新提交进度' }).count(), 0)
    assert.equal(await notice.locator('.request-reference').count(), 2)
    for (const reference of await notice.locator('.request-reference').all()) {
      await assertColor(reference, 'color', 'rgb(140, 141, 148)')
    }
    await notice.locator('.request-reference').filter({ hasText: requestId }).getByRole('button').click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), requestId)
    assert.equal(discoveryReads, 2)
    assert.equal(progressReads, 1)
    finalRecord = {
      ...record, status: 'FAILED_FINAL', statusVersion: 3, pollAfterMs: 0,
      recoveryAvailability: 'available',
      error: { code: 'OA_CREATE_REJECTED', message: '钉钉拒绝创建审批，请核对报销模板配置', requestId },
    }
    const recoveryPath = draftPath + '/recover'
    let recoveries = 0
    await page.route(recoveryPath, localRoute(origin, route => {
      assert.equal(route.request().method(), 'POST')
      recoveries += 1
      finalRecord = { ...finalRecord, recoveryAvailability: 'expired' }
      return route.fulfill({ status: 409, json: {
        error: { code: 'REIMBURSEMENT_DRAFT_EXPIRED', message: '保留的材料已过期，请新开报销并重新上传材料' },
        requestId: 'browser-recovery-expired',
      } })
    }))
    try {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await notice.getByText('审批未发起', { exact: true }).waitFor()
      assert.equal(progressReads, 2)
      await notice.getByText('钉钉拒绝创建审批，请核对报销模板配置', { exact: true }).waitFor()
      await checkAction('保留内容重新处理', 'error')
      await page.getByText('保留的材料已过期，请新开报销并重新上传材料', { exact: true }).waitFor()
      const expired = page.locator('.actionable-alert').filter({ hasText: 'browser-recovery-expired' })
      await expired.getByRole('button', { name: '复制请求编号' }).click()
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'browser-recovery-expired')
      assert.equal(await notice.getByRole('button', { name: '保留内容重新处理', exact: true }).count(), 0)
      assert(await page.getByRole('button', { name: '新开一笔', exact: true }).isEnabled())
      assert.equal(recoveries, 1)
      await page.reload()
      await notice.getByText('保留的材料已过期，请从右上角新开一笔并重新上传。', { exact: true }).waitFor()
      assert.equal(await notice.getByRole('button', { name: '保留内容重新处理', exact: true }).count(), 0)
      assert(await page.getByRole('button', { name: '新开一笔', exact: true }).isEnabled())
      assert.equal(recoveries, 1)
    } finally {
      await page.unroute(recoveryPath)
    }
  } finally {
    lockedRead.resolve()
    await page.setViewportSize(viewport)
    await page.unroute(configPath, longTitle)
    await page.unroute(draftPath)
    await page.unroute(discoveryPath)
    await page.unroute(progressPath)
  }
  console.log(`PASS ${currentCase}`)
}

async function departmentPickerLayout(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-department-picker-${page.viewportSize().width}`
  const viewport = page.viewportSize()
  const path = '/api/admin/directory/departments'
  const names = [
    '合成精密设备智能制造数字化技术研究有限公司区域分公司',
    '合成工业物联研发技术中心系统集成事业部',
    '合成工业物联项目交付部门',
    '合成项目交付支持小组',
  ]
  const items = names.map((name, index) => ({
    id: String(101 + index), name, parentId: index === 0 ? '1' : String(100 + index),
  }))
  items.push(...Array.from({ length: 20 }, (_, index) => ({
    id: String(201 + index), name: `合成同级部门 ${index + 1}`, parentId: '103',
  })))
  await page.goto(mobile ? '/m/settings' : '/admin/settings')
  const mock = localRoute(new URL(page.url()).origin, route => route.fulfill({
    json: { success: true, data: { items, version: 'synthetic-department-layout', syncing: false, error: null } },
  }))
  await page.route(path, mock)
  try {
    for (const section of ['admin-permissions', 'reimbursement-delegation']) {
      if (!mobile) await page.setViewportSize({ ...viewport, width: 744 })
      const field = page.locator(`#${section}`).getByRole('group', { name: '按部门授权', exact: true })
      await field.getByRole('button', { name: '选择部门', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '选择部门', exact: true })
      if (mobile) {
        const directory = dialog.locator('.department-picker-directory')
        const rootRow = directory.getByText(names[0], { exact: true })
        await rootRow.waitFor()
        assert((await directory.boundingBox()).height < 140)
      }
      for (const name of names.slice(0, -1)) {
        if (mobile) await dialog.getByRole('button', { name: `查看${name}的下级部门` }).click()
        else await dialog.getByText(name, { exact: true }).click()
      }
      const leafName = names.at(-1)
      const leaf = dialog.getByRole('checkbox', { name: mobile ? leafName : `选择${leafName}`, exact: true })
      const assertInside = async () => {
        const bounds = await dialog.locator('.el-dialog__body').evaluate(body => {
          const padding = parseFloat(getComputedStyle(body.closest('.el-dialog')).paddingInlineEnd)
          const right = body.closest('.el-dialog').getBoundingClientRect().right - padding
          const contained = [...body.querySelectorAll('.settings-picker-toolbar, .department-cascader, .department-choices')]
          return { right, controls: contained.map(control => ({
            classes: control.className, right: control.getBoundingClientRect().right,
          })) }
        })
        assert.equal(bounds.controls.length, 2)
        for (const control of bounds.controls) {
          assert(control.right <= bounds.right + 1, `${section}: ${control.classes} extends to ${control.right} past ${bounds.right}`)
        }
      }
      await assertInside()
      if (mobile) await leaf.check()
      else await leaf.locator('xpath=ancestor::label').click()
      assert(await leaf.isChecked())
      if (!mobile) {
        await page.setViewportSize(viewport)
        await assertInside()
        assert(await leaf.isChecked())
      }
      const sync = dialog.getByRole('button', { name: '同步部门', exact: true })
      const confirm = dialog.getByRole('button', { name: '确定', exact: true })
      await sync.click({ trial: true })
      const leafTop = await elementTop(leaf)
      const confirmTop = await elementTop(confirm)
      const syncTop = await elementTop(sync)
      assert.equal(await dialog.locator('.settings-picker-feedback').count(), 0)
      assert(await confirm.evaluate(button => button.getBoundingClientRect().bottom <= window.innerHeight))
      const list = dialog.locator(mobile ? '.department-choices' : '.el-cascader-menu__wrap').last()
      const lastDepartment = list.getByText('合成同级部门 20', { exact: true })
      const heldSync = Promise.withResolvers()
      const retrySync = Promise.withResolvers()
      const syncPath = `${path}/sync`
      let attempts = 0
      const syncRoute = async route => {
        if (++attempts === 1) {
          await heldSync.promise
          return route.fulfill({ status: 503, json: {
            error: { code: 'SYNTHETIC_TIMEOUT', message: '合成部门同步超时' },
          } })
        }
        await retrySync.promise
        return mock(route)
      }
      await page.route(syncPath, syncRoute)
      try {
        await sync.focus()
        await page.keyboard.press('Enter')
        const syncingButton = dialog.getByRole('button', { name: '同步中', exact: true })
        await syncingButton.waitFor()
        assert(await syncingButton.evaluate(button => button === document.activeElement))
        assertStablePosition(await elementTop(leaf), leafTop, 'Department list during sync')
        assertStablePosition(await elementTop(confirm), confirmTop, 'Confirm button during department sync')
        heldSync.resolve()
        const error = dialog.getByText('合成部门同步超时', { exact: true })
        await error.waitFor()
        assert(await sync.evaluate(button => button === document.activeElement))
        assertStablePosition(await elementTop(leaf), leafTop, 'Department list after sync failure')
        assertStablePosition(await elementTop(sync), syncTop, 'Sync button after failure')
        await confirm.click({ trial: true })
        const failedConfirmTop = await elementTop(confirm)
        const up = dialog.getByRole('button', { name: '上一级部门', exact: true })
        const upTop = mobile ? await elementTop(up) : null
        assert(await scrollListToEnd(list) > 0)
        if (upTop !== null) assertStablePosition(await elementTop(up), upTop, 'Parent navigation while scrolling departments')
        const endTop = await elementTop(lastDepartment)
        await lastDepartment.click({ trial: true })
        if (mobile) await up.click({ trial: true })
        await sync.focus()
        await page.keyboard.press('Enter')
        await syncingButton.waitFor()
        assert(await syncingButton.evaluate(button => button === document.activeElement))
        assert(await error.isVisible())
        assertStablePosition(await elementTop(lastDepartment), endTop, 'Last department during retry')
        assertStablePosition(await elementTop(confirm), failedConfirmTop, 'Confirm button during department retry')
        retrySync.resolve()
        await sync.waitFor()
        await error.waitFor({ state: 'hidden' })
        assert(await sync.evaluate(button => button === document.activeElement))
        assertStablePosition(await elementTop(lastDepartment), endTop, 'Last department after sync recovery')
        assertStablePosition(await elementTop(confirm), confirmTop, 'Confirm button after department sync')
        assert(await leaf.isChecked())
      } finally {
        heldSync.resolve()
        retrySync.resolve()
        await page.unroute(syncPath, syncRoute)
      }
      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
    }
  } finally {
    await page.unroute(path, mock)
    await page.setViewportSize(viewport)
  }
  await page.goto(mobile ? '/m' : '/')
  console.log(`PASS ${currentCase}`)
}

async function stableTemplatePicker(page, mobile) {
  currentCase = `template-picker-stability-${page.viewportSize().width}`
  const origin = new URL(page.url()).origin
  const pattern = '**/api/admin/general-approval-query-templates*'
  const first = Promise.withResolvers()
  const failed = Promise.withResolvers()
  const retry = Promise.withResolvers()
  const messages = [first, failed, retry]
  let reads = 0
  const directory = localRoute(origin, async route => {
    const index = reads++
    await messages[index]?.promise
    if (index === 1) return route.fulfill({ status: 503, json: {
      error: { code: 'SYNTHETIC_TIMEOUT', message: '合成模板目录读取超时' },
    } })
    return route.fulfill({ json: { data: { complete: true, items: Array.from({ length: 24 }, (_, i) => ({
      processCode: `SYNTHETIC-LAYOUT-${i}`, name: `合成排除模板 ${i + 1}`,
    })) } } })
  })
  await page.route(pattern, directory)
  try {
    await page.goto(mobile ? '/m/settings' : '/admin/settings')
    const profile = page.locator('.oa-travel-profile-heading').first()
    await profile.waitFor()
    await assertVerticallyAligned(profile.locator('strong, button'), 'Travel template name and delete action')
    await page.getByTestId('choose-excluded-templates').click()
    const dialog = page.getByRole('dialog', { name: '选择要排除的审批模板', exact: true })
    await dialog.getByText('正在加载模板…', { exact: true }).waitFor()
    await waitForDialogAnimation(dialog)
    const search = dialog.getByRole('textbox', { name: '搜索审批模板', exact: true })
    const save = dialog.getByTestId('save-template-exclusions')
    const refresh = dialog.getByRole('button', { name: '刷新模板', exact: true })
    const choice = dialog.getByText('合成排除模板 1', { exact: true })
    const list = dialog.getByRole('group', { name: '企业审批模板' })
    const searchTop = await elementTop(search)
    const refreshTop = await elementTop(refresh)
    const assertStable = async phase => {
      assertStablePosition(await elementTop(search), searchTop, `Template search ${phase}`)
      assertStablePosition(await elementTop(refresh), refreshTop, `Template refresh ${phase}`)
      const bounds = await save.boundingBox()
      assert(bounds.y >= 0 && bounds.y + bounds.height <= page.viewportSize().height + 1)
    }
    first.resolve()
    await choice.waitFor()
    await assertStable('after initial loading')
    assert.equal(await dialog.locator('.settings-picker-feedback').count(), 0)
    const initialHeight = (await list.boundingBox()).height
    await search.fill('没有匹配结果')
    await dialog.getByText('没有匹配的模板', { exact: true }).waitFor()
    assert((await list.boundingBox()).height < initialHeight / 2)
    await assertStable('with no matches')
    await search.fill('')
    await choice.waitFor()
    await refresh.focus()
    await page.keyboard.press('Enter')
    const focusedRefresh = dialog.locator('.settings-picker-toolbar button[aria-busy="true"]:focus')
    await focusedRefresh.waitFor()
    await assertStable('while refreshing')
    failed.resolve()
    const error = dialog.getByText('合成模板目录读取超时', { exact: true })
    await error.waitFor()
    await assertStable('after refresh failure')
    const failedSaveTop = await elementTop(save)
    const lastTemplate = list.getByText('合成排除模板 24', { exact: true })
    assert(await scrollListToEnd(list) > 0)
    const endTop = await elementTop(lastTemplate)
    await refresh.focus()
    await page.keyboard.press('Enter')
    await focusedRefresh.waitFor()
    await assertStable('while retrying')
    assertStablePosition(await elementTop(save), failedSaveTop, 'Template save control during directory retry')
    assertStablePosition(await elementTop(lastTemplate), endTop, 'Last template during retry')
    retry.resolve()
    await error.waitFor({ state: 'hidden' })
    await assertStable('after recovery')
    assert(await lastTemplate.evaluate(row => {
      const options = row.closest('.template-options').getBoundingClientRect()
      const box = row.getBoundingClientRect()
      return box.top >= options.top - 1 && box.bottom <= options.bottom + 1
    }), 'The last template remains in view when the directory recovers')
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
  } finally {
    for (const message of messages) message.resolve()
    await page.unroute(pattern, directory)
  }
  console.log(`PASS ${currentCase}`)
}

async function templateExclusions(page, context, mobile, fixture, csrfToken) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-template-exclusions`
  // First leave persists the travel editor defaults for the API-seeded draft.
  // Take both snapshots after that save, before changing any template policy.
  await page.goto(mobile ? '/m' : '/')
  await openKind(page, 'travel', false)
  await openKind(page, 'general', false)
  const headers = { 'X-CSRF-Token': csrfToken }
  const policyPath = '/api/admin/general-approval-query-policy'
  const generalPath = fixture.drafts.general.path
  const before = await data(await context.request.get(generalPath))
  const travelBefore = await data(await context.request.get(fixture.drafts.travel.path))
  await data(await context.request.put(`${generalPath}/general-approvals`, {
    headers, data: { expectedRevision: before.revision, instanceIds: ['synthetic-browser-000'] },
  }))
  try {
    await page.goto(mobile ? '/m/settings' : '/admin/settings')
    const card = page.getByTestId('approval-exclusions-card')
    const choose = card.getByTestId('choose-excluded-templates')
    await choose.click()
    const dialog = page.getByRole('dialog', { name: '选择要排除的审批模板', exact: true })
    await dialog.getByText('合成采购申请', { exact: true }).waitFor()
    const search = dialog.getByLabel('搜索审批模板', { exact: true })
    await search.fill('采购')
    // Click the actual row label to cover native checkbox activation and layout.
    await dialog.locator('.template-option-text').filter({ hasText: '合成采购申请' }).click()
    assert(await dialog.getByRole('checkbox').isChecked())
    const checkedRow = dialog.locator('.template-option.is-checked').filter({ hasText: '合成采购申请' })
    await assertColor(checkedRow.getByText('合成采购申请', { exact: true }), 'color', 'rgb(48, 49, 51)')
    const templateCode = checkedRow.getByText('PROC-SYNTHETIC-PURCHASE', { exact: true })
    assert.equal(await templateCode.evaluate(el => getComputedStyle(el).fontSize), '12px')
    await assertColor(templateCode, 'color', secondaryTextColor)
    await assertColor(checkedRow, 'background-color', 'rgb(240, 247, 255)')
    await assertColor(checkedRow.locator('.el-checkbox__inner'), 'background-color')
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual((await data(await context.request.get(policyPath))).excludedTemplates, [])
    await choose.click()
    await dialog.getByText('合成采购申请', { exact: true }).waitFor()
    for (const row of await dialog.locator('.template-option').all()) {
      if (!await row.getByRole('checkbox').isChecked()) await row.locator('.template-option-text').click()
    }
    const box = await dialog.locator('.el-dialog').boundingBox()
    assert(box && box.width <= page.viewportSize().width && box.x >= 0)
    const save = dialog.getByTestId('save-template-exclusions')
    await waitForDialogAnimation(dialog)
    const saveTop = await elementTop(save)
    const finishRetry = Promise.withResolvers()
    const policyUrl = new URL(policyPath, page.url()).href
    let failures = 0
    const failSave = localRoute(new URL(page.url()).origin, async route => {
      if (route.request().method() !== 'PUT') return route.fallback()
      if (++failures === 2) await finishRetry.promise
      await route.fulfill(failure(503, 'SYNTHETIC_TIMEOUT', '排除设置保存超时', `browser-template-save-${failures}`))
    })
    await page.route(policyUrl, failSave)
    try {
      await save.focus()
      await save.press('Enter')
      const notice = dialog.getByRole('alert').filter({ hasText: '排除设置保存超时' })
      await notice.getByText('browser-template-save-1', { exact: true }).waitFor()
      assert(await save.evaluate(button => document.activeElement === button))
      assertStablePosition(await elementTop(save), saveTop, 'Template save after failure')
      await save.press('Enter')
      await dialog.locator('[data-testid="save-template-exclusions"][aria-busy="true"]:focus').waitFor()
      assert(await notice.getByText('browser-template-save-1', { exact: true }).isVisible())
      assertStablePosition(await elementTop(save), saveTop, 'Template save while retrying')
      finishRetry.resolve()
      await notice.getByText('browser-template-save-2', { exact: true }).waitFor()
      assertStablePosition(await elementTop(save), saveTop, 'Template save after a second failure')
      assert(await save.evaluate(button => document.activeElement === button))
    } finally {
      finishRetry.resolve()
      await page.unroute(policyUrl, failSave)
    }
    const saved = page.waitForResponse(r => r.request().method() === 'PUT'
      && new URL(r.url()).pathname === policyPath)
    await save.press('Enter')
    assert((await saved).ok())
    await dialog.waitFor({ state: 'hidden' })
    assert.equal((await data(await context.request.get(policyPath))).excludedTemplates.length, 2)
    const viewport = page.viewportSize()
    const directoryPath = new URL('/api/admin/general-approval-query-templates', page.url()).href
    let releaseDirectory
    const blockedDirectory = new Promise(resolve => { releaseDirectory = resolve })
    await page.route(directoryPath, localRoute(new URL(page.url()).origin, async (route) => {
      await blockedDirectory
      await route.continue()
    }), { times: 1 })
    try {
      if (mobile) await page.setViewportSize({ ...viewport, width: 320 })
      await choose.click()
      const loadingRows = dialog.getByRole('group', { name: '企业审批模板' }).and(dialog.locator('[aria-busy="true"]'))
      const purchase = loadingRows.locator('.template-option').filter({ hasText: '合成采购申请' })
      await purchase.locator('.template-option-text').click()
      assert.equal(await purchase.getByRole('checkbox').isChecked(), false)
      releaseDirectory()
      await loadingRows.waitFor({ state: 'hidden' })
      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      assert.equal((await data(await context.request.get(policyPath))).excludedTemplates.length, 2)
    } finally {
      releaseDirectory()
      await page.setViewportSize(viewport)
    }
    await page.reload()
    await card.getByText('已排除 2 个模板', { exact: true }).waitFor()
    await choose.click()
    await dialog.getByText('合成采购申请', { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('checkbox').count(), 2)
    for (const checkbox of await dialog.getByRole('checkbox').all()) assert(await checkbox.isChecked())
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.getByRole('link', { name: '返回报销单', exact: true }).click()
    await page.waitForURL(mobile ? '**/m' : '**/')
    await openKind(page, 'general', false)
    if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /基本信息/ }).click()
    const section = page.getByTestId('general-approval-section')
    await expandGeneralApprovals(section)
    await section.getByText('管理员设置的范围内暂无可查审批类别，已有审批关联保留。', { exact: true }).waitFor()
    assert.equal(await section.getByText(/部分审批类型已排除/).count(), 0)
    await section.locator('.approval-category-filter .el-select:visible').click()
    assert.equal(await page.getByRole('option', { name: '合成采购申请', exact: true }).count(), 0)
    assert.equal(await section.locator('.travel-approval-row').count(), 1)
    assert(await section.getByRole('checkbox').isChecked())
    await section.getByText('已关联 · 不在当前查询结果中', { exact: true }).waitFor()
    const retained = await data(await context.request.get(generalPath))
    assert.deepEqual(retained.input.generalApprovalIds, ['synthetic-browser-000'])
    assert.deepEqual(retained.input.items, before.input.items)
    assert.deepEqual((await data(await context.request.get(fixture.drafts.travel.path))).input, travelBefore.input)
    assert((await data(await context.request.get('/api/oa/travel-approvals'))).items.length > 0)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  } finally {
    const policy = await data(await context.request.get(policyPath))
    await data(await context.request.put(policyPath, {
      headers, data: { expectedRevision: policy.revision, excludedProcessCodes: [] },
    }))
    const draft = await data(await context.request.get(generalPath))
    await data(await context.request.put(`${generalPath}/general-approvals`, {
      headers, data: { expectedRevision: draft.revision, instanceIds: before.input.generalApprovalIds ?? [] },
    }))
    await page.goto(mobile ? '/m' : '/')
  }
  console.log(`PASS ${currentCase}`)
}

function longProofList(origin, proofId) {
  return localRoute(origin, async route => {
    if (route.request().method() !== 'GET') return route.fallback()
    const response = await route.fetch()
    const payload = await response.json()
    const proof = payload.data.items.find(file => file.id === proofId)
    payload.data.items.push(...Array.from({ length: 24 }, (_, i) => ({
      ...proof, id: 'synthetic-proof-' + i, name: `合成付款凭证 ${i + 2}.png`,
      paymentDetails: { date: '2026-11-24', amount: '127.50' },
      materialEdits: null,
    })))
    await route.fulfill({ response, json: payload })
  })
}

async function assertUnlinkFocus(page, description) {
  try {
    await page.locator('.expense-item-card__description:focus').filter({ hasText: description }).waitFor()
  } catch (error) {
    const focus = await page.evaluate(() => {
      const active = document.activeElement
      const row = active?.closest('.expense-mobile-card, .expense-table-row')
      return {
        tag: active?.tagName, inDialog: Boolean(active?.closest('[role="dialog"]')),
        onStep: Boolean(active?.closest('.mobile-step-nav')),
        expenseIndex: row ? [...row.parentElement.children].indexOf(row) : null,
      }
    })
    console.error('Focus after unlink', focus)
    throw error
  }
}

async function associatePaymentProof(page, context, mobile, kind, draft, csrfToken) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-${kind}-proof-association`
  await openKind(page, kind, mobile)
  const before = await data(await context.request.get(draft.path))
  const filesBefore = await data(await context.request.get(`${draft.path}/files`))
  assert.deepEqual(before.input.items.map(item => item.description), ['合成打印耗材', '合成原票费用'])
  assert.deepEqual(before.input.items[0].paymentProofFileIds ?? [], [])
  const rows = page.locator(mobile ? '.expense-mobile-card:visible' : '.expense-table .expense-table-row:visible')
  const required = rows.filter({ hasText: '合成打印耗材' })
  const optional = rows.filter({ hasText: '合成原票费用' })
  const open = async () => {
    const associate = required.getByRole('button', { name: '关联付款凭证', exact: true })
    await associate.click()
    const { width, height } = await associate.boundingBox()
    assertStablePosition(width, mobile ? 112 : 96, 'Payment proof association width')
    assertStablePosition(height, mobile ? 40 : 24, 'Payment proof association height')
    const dialog = page.getByRole('dialog', { name: '关联付款凭证', exact: true })
    await dialog.waitFor()
    await waitForDialogAnimation(dialog)
    return dialog
  }
  const proofRowIn = dialog => dialog.getByTestId('proof-material-list')
    .locator('label').filter({ hasText: '合成付款凭证.png' })
  const selectProof = async row => {
    const checkbox = row.getByRole('checkbox')
    assert.equal(await checkbox.isChecked(), false)
    await row.click()
    assert(await checkbox.isChecked())
  }
  const previewAndSelect = async dialog => {
    const search = dialog.getByRole('textbox', { name: '搜索付款凭证' })
    const upload = dialog.getByRole('button', { name: '上传付款凭证', exact: true })
    const confirm = dialog.getByRole('button', { name: '确认关联', exact: true })
    const viewport = page.viewportSize()
    const buttonHeights = () => Promise.all([upload, confirm].map(button => button.evaluate(element => element.offsetHeight)))
    const height = viewport.width <= 640 && mobile ? 40 : 32
    assert.deepEqual(await buttonHeights(), [height, height])
    if (mobile && kind === 'travel' && viewport.width === 390) {
      await page.setViewportSize({ ...viewport, width: 1440 })
      assert.deepEqual(await buttonHeights(), [32, 32])
      await page.setViewportSize(viewport)
      assert.deepEqual(await buttonHeights(), [40, 40])
    }
    await confirm.hover()
    assert(await confirm.isDisabled())
    await assertColor(confirm, 'background-color', actionDisabledBlue)
    await upload.hover()
    await assertColor(upload, 'background-color', actionHoverBlue)
    const searchTop = await elementTop(search)
    await search.fill('未匹配的合成文件名')
    await assertColor(dialog.getByText('未找到匹配的付款凭证', { exact: true }), 'color', supportingTextColor)
    assertStablePosition(await elementTop(search), searchTop, 'Material search with one available file')
    await search.fill('合成付款')
    const proofRow = proofRowIn(dialog)
    assert.equal(await proofRow.getByRole('checkbox').isChecked(), false)
    assert.equal(await proofRow.locator('.proof-list-meta').count(), 0)
    const opener = dialog.getByRole('button', { name: '预览 合成付款凭证.png', exact: true })
    await opener.focus()
    await opener.press('Enter')
    const preview = page.getByRole('dialog', { name: /票据预览.*合成付款凭证/ })
    await preview.getByTestId('receipt-preview-page').waitFor()
    await page.keyboard.press('Escape')
    await waitForDialogClosed(preview)
    await opener.and(dialog.locator(':focus')).waitFor()
    await selectProof(proofRow)
    await assertColor(upload)
    await assertColor(confirm, 'background-color')
  }
  const cancel = async dialog => {
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await waitForDialogClosed(dialog)
  }
  const cancelAndReadDraft = async dialog => {
    await cancel(dialog)
    // Cover the autosave debounce window before asserting that cancellation wrote nothing.
    await delay(700)
    return data(await context.request.get(draft.path))
  }
  const saveProofChange = async (dialog, name) => {
    const [response] = await Promise.all([
      page.waitForResponse(response => response.request().method() === 'PUT'
        && new URL(response.url()).pathname === draft.path),
      dialog.getByRole('button', { name, exact: true }).click(),
    ])
    assert(response.ok())
    await waitForDialogClosed(dialog)
    await page.getByTestId('autosave-status').getByText('已保存', { exact: true }).waitFor()
  }

  let dialog = await open()
  await previewAndSelect(dialog)
  const canceled = await cancelAndReadDraft(dialog)
  assert.deepEqual(canceled.input, before.input)
  assert.equal(canceled.revision, before.revision)

  dialog = await open()
  // Reopening after cancel should discard the filter and unconfirmed selection.
  const reopenedSearch = dialog.getByRole('textbox', { name: '搜索付款凭证' })
  assert.equal(await reopenedSearch.inputValue(), '')
  assert(await dialog.getByRole('button', { name: '确认关联', exact: true }).isDisabled())
  await reopenedSearch.fill('合成付款')
  await selectProof(proofRowIn(dialog))
  await saveProofChange(dialog, '确认关联')
  const linked = await data(await context.request.get(draft.path))
  assert.deepEqual(linked.input.items[0].paymentProofFileIds, [draft.proofId])
  assert.deepEqual(linked.input.items[0].receiptAttachmentFileIds, before.input.items[0].receiptAttachmentFileIds)

  await page.reload()
  await openKind(page, kind, mobile)
  dialog = await open()
  const proofRow = proofRowIn(dialog)
  assert(await proofRow.getByRole('checkbox').isChecked())
  await proofRow.click()
  const removalCanceled = await cancelAndReadDraft(dialog)
  assert.deepEqual(removalCanceled.input, linked.input)
  assert.equal(removalCanceled.revision, linked.revision)

  const headers = { 'X-CSRF-Token': csrfToken }
  await data(await context.request.put(draft.path, {
    headers, data: { expectedRevision: linked.revision, input: {
      ...linked.input, items: linked.input.items.map(item => ({ ...item, paymentProofFileIds: [draft.proofId] })),
    } },
  }))
  const filesPath = new URL(draft.path + '/files', page.url()).href
  const listFixture = longProofList(new URL(filesPath).origin, draft.proofId)
  await page.route(filesPath, listFixture)
  await page.reload()
  await openKind(page, kind, mobile)
  const originalViewport = page.viewportSize()
  if (mobile) await page.setViewportSize({ width: 320, height: originalViewport.height })
  dialog = await open()
  const list = dialog.getByTestId('proof-material-list')
  assert.equal(await list.getByRole('checkbox').count(), 25)
  assert(await list.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth + 1))
  const search = dialog.getByRole('textbox', { name: '搜索付款凭证' })
  await search.click({ trial: true })
  const searchTop = await elementTop(search)
  const manyResults = await list.boundingBox()
  await search.fill('未匹配的合成文件名')
  await dialog.getByText('未找到匹配的付款凭证', { exact: true }).waitFor()
  assert((await list.boundingBox()).height < manyResults.height / 2)
  assertStablePosition(await elementTop(search), searchTop, 'Material search with no results')
  const unfilteredProof = list.getByRole('checkbox', { name: '合成付款凭证.png', exact: true })
  await search.fill('')
  await unfilteredProof.waitFor({ state: 'attached' })
  assertStablePosition(await elementTop(search), searchTop, 'Material search after clearing the filter')
  await search.fill('127.50')
  await unfilteredProof.waitFor({ state: 'detached' })
  assert.equal(await list.getByRole('checkbox').count(), 24)
  await list.locator('label').last().click()
  const initialUrl = page.url()
  await search.press('Enter')
  assert.equal(page.url(), initialUrl)
  assert.equal(await search.inputValue(), '127.50')
  assert(await list.locator('label').last().getByRole('checkbox').isChecked())
  await cancel(dialog)
  const pendingProof = page.locator('.receipt-row--association').filter({ hasText: '合成付款凭证 25.png' })
  await pendingProof.waitFor()
  const materialName = pendingProof.getByRole('button', { name: '预览材料 合成付款凭证 25.png', exact: true })
  assert.equal((await materialName.innerText()).trim(), '合成付款凭证 25.png')
  const actions = pendingProof.locator('.receipt-actions')
  const labels = await actions.getByRole('button').allTextContents()
  assert.deepEqual(labels.map(label => label.trim()), ['关联费用', '编辑', '删除'])
  assert(await actions.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await page.unroute(filesPath, listFixture)
  const optionalEdit = optional.getByTestId('payment-proof-group').getByTestId('edit-reimbursement-material')
  // Exercise pointer activation that leaves focus on the previous control.
  await optionalEdit.evaluate(button => button.addEventListener('mousedown', event => event.preventDefault(), { once: true }))
  await optionalEdit.click()
  const materialEditor = page.getByRole('dialog', { name: '编辑', exact: true })
  await waitForDialogAnimation(materialEditor)
  await saveProofChange(materialEditor, '解除本笔关联')
  await assertUnlinkFocus(page, /^合成原票费用$/u)
  const optionalState = await data(await context.request.get(draft.path))
  assert.deepEqual(optionalState.input.items[0].paymentProofFileIds, [draft.proofId])
  assert.deepEqual(optionalState.input.items[1].paymentProofFileIds ?? [], [])
  assert.equal(await optional.getByTestId('payment-proof-group').count(), 0)
  await optional.getByTestId('edit-expense-item').click()
  const optionalEditor = page.getByRole('dialog', { name: '编辑费用明细', exact: true })
  await waitForDialogAnimation(optionalEditor)
  await optionalEditor.getByText('选择已上传的付款凭证', { exact: true }).click()
  await clickExpenseOption(page, '合成付款凭证.png')
  await saveProofChange(optionalEditor, '保存')
  assert.deepEqual((await data(await context.request.get(draft.path))).input.items[1].paymentProofFileIds, [draft.proofId])
  await page.setViewportSize(originalViewport)
  const edit = required.getByTestId('payment-proof-group').getByTestId('edit-reimbursement-material')
  await edit.focus()
  await edit.press('Enter')
  await materialEditor.getByTestId('material-edit-filename').waitFor()
  assert.equal(await materialEditor.getByRole('textbox', { name: '文件名' }).count(), 0)
  if (!mobile) {
    const originalPane = materialEditor.getByRole('region', { name: '原件', exact: true })
    await originalPane.waitFor()
    assert.equal(await originalPane.getByRole('heading').count(), 0)
  }
  const proofAmount = materialEditor.getByRole('textbox', { name: '付款金额', exact: true })
  const correctedAmount = originalViewport.width === 320 ? '41.75' : mobile ? '41.50' : '41.25'
  await proofAmount.fill('ABC')
  await materialEditor.getByRole('button', { name: '保存', exact: true }).click()
  const validation = materialEditor.getByText('请输入非负金额，最多两位小数', { exact: true })
  await validation.waitFor()
  assert.equal(await proofAmount.getAttribute('aria-invalid'), 'true')
  const validationBox = await validation.boundingBox()
  const nextLabel = await materialEditor.locator('.el-form-item__label').filter({ hasText: /^摘要$/u }).boundingBox()
  assert(validationBox && nextLabel && validationBox.y + validationBox.height <= nextLabel.y + 1)
  await proofAmount.fill(correctedAmount.replace(/0$/, ''))
  const patchPath = `${draft.path}/files/${draft.proofId}`
  if (kind === 'travel') {
    if (mobile) await materialEditor.getByRole('tab', { name: '原件', exact: true }).click()
    const save = materialEditor.getByRole('button', { name: '保存', exact: true })
    await waitForDialogAnimation(materialEditor)
    await save.click({ trial: true })
    const saveTop = await elementTop(save)
    await page.route(new URL(patchPath, page.url()).href, localRoute(new URL(page.url()).origin, route => {
      assert.equal(route.request().method(), 'PATCH')
      return route.fulfill({ status: 503, json: {
        error: { code: 'SYNTHETIC_TIMEOUT', message: '合成材料保存失败' }, requestId: 'synthetic-material-save',
      } })
    }), { times: 1 })
    await save.focus()
    await save.press('Enter')
    const failure = materialEditor.getByRole('alert').filter({ hasText: '合成材料保存失败' })
    await failure.waitFor()
    assertStablePosition(await elementTop(save), saveTop, 'Material save control after a failed save')
    assert(await save.evaluate(button => document.activeElement === button))
    const errorBox = await failure.boundingBox()
    assert(errorBox && errorBox.y >= 0 && errorBox.y + errorBox.height < saveTop)
    const body = await materialEditor.locator('.material-review-dialog__body').boundingBox()
    assert(body.y + body.height <= errorBox.y + 1, 'Saving errors leave the form unobscured')
    await failure.getByRole('button', { name: '复制请求编号' }).click({ trial: true })
  }
  if (!mobile && kind === 'travel') {
    await page.route(new URL(patchPath, page.url()).href, localRoute(new URL(page.url()).origin, async route => {
      assert.equal(route.request().method(), 'PATCH')
      assert((await route.fetch()).ok())
      await route.abort('failed')
    }), { times: 1 })
  }
  await materialEditor.getByRole('button', { name: '保存', exact: true }).click()
  await waitForDialogClosed(materialEditor)
  const applied = await data(await context.request.get(`${draft.path}/files`))
  assert.deepEqual(applied.items.find(file => file.id === draft.proofId).materialEdits,
    { kind: 'payment_proof', amount: correctedAmount })
  await page.reload()
  await openKind(page, kind, mobile)
  await edit.focus()
  await edit.press('Enter')
  await waitForDialogAnimation(materialEditor)
  assert.equal(await proofAmount.inputValue(), correctedAmount)
  await saveProofChange(materialEditor, '解除本笔关联')
  await assertUnlinkFocus(page, /^合成打印耗材$/u)
  const unlinked = await data(await context.request.get(draft.path))
  assert.deepEqual(unlinked.input.items[0].paymentProofFileIds ?? [], [])
  assert.deepEqual(unlinked.input.items[1].paymentProofFileIds, [draft.proofId])
  assert.deepEqual(unlinked.input.items[0].receiptAttachmentFileIds, before.input.items[0].receiptAttachmentFileIds)
  assert.equal(unlinked.input.items[0].amount, before.input.items[0].amount)
  const filesAfter = await data(await context.request.get(`${draft.path}/files`))
  assert.deepEqual(filesAfter.items, applied.items)
  assert.deepEqual(filesAfter.items.find(file => file.id === draft.proofId).paymentDetails,
    filesBefore.items.find(file => file.id === draft.proofId).paymentDetails)
  await data(await context.request.put(draft.path, {
    headers, data: { expectedRevision: unlinked.revision, input: {
      ...unlinked.input, items: unlinked.input.items.map(item => ({ ...item, paymentProofFileIds: [] })),
    } },
  }))
  await page.reload()
  await openKind(page, kind, mobile)

  dialog = await open()
  const uploadSearch = dialog.getByTestId('proof-material-search')
  const uploadConfirm = dialog.getByRole('button', { name: '确认关联', exact: true })
  const uploadSearchTop = await elementTop(uploadSearch)
  assert((await dialog.locator('.material-association-feedback').evaluate(el => el.offsetHeight)) === 0)
  const assertUploadPosition = async phase => {
    assertStablePosition(await elementTop(uploadSearch), uploadSearchTop, `Association search ${phase}`)
    const confirmBox = await uploadConfirm.boundingBox()
    assert(confirmBox.y >= 0 && confirmBox.y + confirmBox.height <= page.viewportSize().height)
  }
  const image = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 360
    canvas.height = 210
    canvas.getContext('2d').fillText('Synthetic proof for this expense', 20, 32)
    return canvas.toDataURL('image/png').split(',')[1]
  })
  await page.route(`${filesPath}?*`, localRoute(new URL(page.url()).origin, route => {
    if (route.request().method() !== 'POST') return route.fallback()
    return route.fulfill({ status: 504, json: {
      error: { code: 'FILE_UPLOAD_TIMEOUT', message: '文件检查超时，请重试' }, requestId: 'browser-proof-timeout',
    } })
  }), { times: 1 })
  const chooser = page.waitForEvent('filechooser')
  const upload = dialog.getByTestId('proof-picker-upload')
  await upload.press('Enter')
  const name = '本笔费用的合成付款凭证.png'
  await (await chooser).setFiles({ name, mimeType: 'image/png', buffer: Buffer.from(image, 'base64') })
  const failure = dialog.locator('.association-upload-status').filter({ hasText: '文件检查超时' })
  const retryUpload = failure.getByRole('button', { name: '重试上传', exact: true })
  await retryUpload.waitFor()
  assert(await upload.evaluate(button => button === document.activeElement))
  assert(await retryUpload.evaluate(button => {
    const feedback = button.closest('.material-association-feedback')
    return button.getBoundingClientRect().bottom <= feedback.getBoundingClientRect().bottom + 1
  }))
  await failure.getByRole('button', { name: '复制请求编号' }).click()
  await assertUploadPosition('after upload failure')
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'browser-proof-timeout')
  assert.match(await failure.getByRole('button', { name: '移除', exact: true }).getAttribute('class'), /is-plain/)
  let committedFileId
  const finishProofRetry = Promise.withResolvers()
  await page.route(`${filesPath}?*`, localRoute(new URL(page.url()).origin, async route => {
    if (route.request().method() !== 'POST') return route.fallback()
    await finishProofRetry.promise
    const uploaded = await data(await route.fetch())
    committedFileId = uploaded.file.id
    return route.abort('failed')
  }), { times: 1 })
  const retryTop = await elementTop(retryUpload)
  try {
    await retryUpload.focus()
    await retryUpload.press('Enter')
    await failure.locator('button[aria-busy="true"]:focus').waitFor()
    assertStablePosition(await elementTop(retryUpload), retryTop, 'Upload retry while loading')
    assert(await failure.getByText('文件检查超时', { exact: true }).isVisible())
  } finally { finishProofRetry.resolve() }
  const newRow = dialog.getByTestId('proof-material-list').locator('label').filter({ hasText: name })
  await newRow.waitFor()
  await assertUploadPosition('after upload retry')
  assert(await newRow.getByRole('checkbox').isChecked())
  await dialog.locator('.material-association-footer button.el-button--primary:focus').waitFor()
  const afterCanceledUpload = await cancelAndReadDraft(dialog)
  const allFiles = await data(await context.request.get(`${draft.path}/files`))
  const proof = allFiles.items.find(file => file.name === name)
  assert(proof)
  assert.equal(proof.id, committedFileId)
  assert.deepEqual(afterCanceledUpload.input.items[0].paymentProofFileIds ?? [], [])

  await page.reload()
  await openKind(page, kind, mobile)
  dialog = await open()
  assert.equal(await newRow.getByRole('checkbox').isChecked(), false)
  await newRow.click()
  await saveProofChange(dialog, '确认关联')
  const unlinkedUpload = await data(await context.request.get(draft.path))
  assert.deepEqual(unlinkedUpload.input.items[0].paymentProofFileIds, [proof.id])
  assert((await data(await context.request.get(`${draft.path}/files`))).items.some(file => file.id === proof.id))
  await data(await context.request.delete(`${draft.path}/files/${proof.id}?expectedRevision=${unlinkedUpload.revision}`, {
    headers: { 'X-CSRF-Token': csrfToken },
  }))
  await page.reload()
  console.log(`PASS ${currentCase}`)
}

async function retiredBudgetRecovery(page, context, mobile, draft, csrfToken, approvalLimited = false) {
  currentCase = `retired-budget-recovery-${page.viewportSize().width}`
  const before = await data(await context.request.get(draft.path))
  const headers = { 'X-CSRF-Token': csrfToken }
  const files = await data(await context.request.get(`${draft.path}/files`))
  const sourceId = before.input.items.find(item => item.sourceFileId)?.sourceFileId
  let revision = before.revision
  if (files.items.find(file => file.id === sourceId)?.ocrStatus === 'NOT_REQUESTED') {
    const recognized = await data(await context.request.post(`${draft.path}/files/${sourceId}/ocr`, {
      headers, data: { expectedRevision: revision },
    }))
    revision = recognized.revision
  }
  if (before.input.items.some(item => Number(item.amount) > 500 && !item.paymentProofFileIds?.length)) {
    await data(await context.request.put(draft.path, { headers, data: {
      expectedRevision: revision,
      input: { ...before.input, items: before.input.items.map(item => Number(item.amount) > 500
        ? { ...item, paymentProofFileIds: [draft.proofId] } : item) },
    } }))
  }
  const origin = new URL(page.url()).origin
  const review = origin + draft.path + '/review'
  const options = '**/api/oa/reimbursements/options?*'
  const config = '**/api/config/public'
  const replacement = { value: 'synthetic-new-budget', label: '合成可用预算代码', key: null }
  let rejectedReview = false
  let storedReads = 0
  let liveReads = 0
  await page.route(config, localRoute(origin, async route => {
    const response = await route.fetch()
    const payload = await response.json()
    payload.data.oaSubmissionEnabled = true
    return route.fulfill({ response, json: payload })
  }))
  await page.route(review, localRoute(origin, route => {
    rejectedReview = true
    return route.fulfill(approvalLimited
      ? failure(429, 'DINGTALK_RATE_LIMITED', '关联审批读取限流，请稍后重试')
      : failure(422, 'REIMBURSEMENT_BUDGET_OPTION_INVALID', '预算代码已停用，请重新选择'))
  }))
  await page.route(options, localRoute(origin, async route => {
    if (!rejectedReview) return route.fallback()
    if (new URL(route.request().url()).searchParams.get('storedOnly') !== 'true') {
      liveReads += 1
      return route.fulfill(failure(429, 'DINGTALK_API_QUOTA_EXCEEDED', '合成钉钉调用额度已用完'))
    }
    storedReads += 1
    const response = await route.fetch()
    const payload = await response.json()
    payload.data.budgetCodeOptions = [replacement]
    return route.fulfill({ response, json: payload })
  }))
  try {
    await page.goto(mobile ? '/m' : '/')
    await openKind(page, 'general', mobile)
    if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /核对提交/ }).click()
    await page.getByRole('button', { name: '提交 OA', exact: true }).click()
    await page.getByRole('button', { name: '确认提交', exact: true }).click()
    await page.getByText('原预算代码已停用，请重新选择', { exact: true }).first().waitFor({ state: 'attached' })
    if (mobile) await page.locator('.mobile-step-nav button').first().click()
    const budget = page.getByRole('combobox', { name: '预算代码', exact: true })
    assert.equal(await budget.getAttribute('aria-invalid'), 'true')
    const descriptions = await budget.evaluate(input =>
      (input.getAttribute('aria-describedby') ?? '').split(/\s+/).map(id => document.getElementById(id)?.textContent.trim()))
    assert(descriptions.includes('原预算代码已停用，请重新选择'))
    await budget.click()
    await page.getByRole('option', { name: replacement.label, exact: true }).click({ trial: true })
    await page.keyboard.press('Escape')
    if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /费用材料/ }).click()
    await page.getByTestId('edit-expense-item').filter({ visible: true }).first().click({ trial: true })
    assert.equal(storedReads, 1)
    assert.equal(liveReads, 0)
  } finally {
    await page.unroute(review)
    await page.unroute(options)
    await page.unroute(config)
    const current = await data(await context.request.get(draft.path))
    if (current.revision !== before.revision) {
      await data(await context.request.put(draft.path, {
        headers, data: { expectedRevision: current.revision, input: before.input },
      }))
    }
    await page.goto(mobile ? '/m' : '/')
  }
  console.log(`PASS ${currentCase}`)
}

async function saveBeforeLeaving(page, context, mobile, kind, draft) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-${kind}-save-navigation`
  await openKind(page, kind, mobile)
  const edit = async () => {
    const rows = page.locator(mobile ? '.expense-mobile-card:visible' : '.expense-table .expense-table-row:visible')
    await rows.first().getByTestId('edit-expense-item').click()
    const dialog = page.getByRole('dialog', { name: '编辑费用明细' })
    await dialog.waitFor()
    return dialog
  }
  let dialog = await edit()
  const original = await dialog.getByLabel('金额（元）', { exact: true }).inputValue()
  const changed = (Number(original) + 0.01).toFixed(2)
  let markStarted
  let failStarted
  let release
  const started = new Promise((resolve, reject) => { markStarted = resolve; failStarted = reject })
  void started.catch(() => {})
  const gate = new Promise(resolve => { release = resolve })
  const pattern = '**/api/reimbursements/drafts/*'
  let delayed = false
  await page.route(pattern, localRoute(new URL(page.url()).origin, async route => {
    if (route.request().method() !== 'PUT' || delayed || new URL(route.request().url()).pathname !== draft.path) {
      return route.fallback()
    }
    delayed = true
    try {
      const response = await route.fetch()
      assert(response.ok())
      markStarted()
      await gate
      await route.fulfill({ response })
    } catch (error) {
      failStarted(error)
      await route.abort().catch(() => {})
    }
  }))
  try {
    await dialog.getByLabel('金额（元）', { exact: true }).fill(changed)
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    const navigation = page.getByRole('link', { name: '系统设置', exact: true }).click()
    void navigation.catch(() => {})
    await Promise.race([started, delay(15_000, undefined, { ref: false }).then(() => {
      throw new Error('Expected a local save before entering settings')
    })])
    assert.equal(new URL(page.url()).pathname, mobile ? '/m' : '/')
    release()
    await navigation
    await page.waitForURL(`**${mobile ? '/m/settings' : '/admin/settings'}`)
    await page.getByRole('heading', { name: '系统设置', exact: true }).waitFor()
    // Calendar initialization shares the settings leave guard with calendar edits.
    await page.getByTestId('attendance-calendar-settings').locator('button:enabled')
      .filter({ hasText: '手动填写' }).waitFor()
    await page.getByRole('link', { name: '返回报销单', exact: true }).click()
    await page.waitForURL(mobile ? '**/m' : '**/')
    await openKind(page, kind, mobile)
    dialog = await edit()
    assert.equal(await dialog.getByLabel('金额（元）', { exact: true }).inputValue(), changed)
    const saved = await data(await context.request.get(draft.path))
    await dialog.getByLabel('金额（元）', { exact: true }).fill((Number(changed) + 7).toFixed(2))
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await delay(700)
    const canceled = await data(await context.request.get(draft.path))
    assert.deepEqual(canceled.input, saved.input)
    assert.equal(canceled.revision, saved.revision)
    dialog = await edit()
    await dialog.getByLabel('金额（元）', { exact: true }).fill(original)
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.getByTestId('autosave-status').getByText('已保存', { exact: true }).waitFor()
  } finally { release(); await page.unroute(pattern) }
  console.log(`PASS ${currentCase}`)
}

async function proofRetryKeyboardRecovery(page, draft, png) {
  currentCase = 'proof-retry-and-remove-keyboard-320'
  await page.goto('/m')
  const viewport = page.viewportSize()
  const origin = new URL(page.url()).origin
  const listPath = new URL(`${draft.path}/files`, origin).href
  const listFixture = longProofList(origin, draft.proofId)
  await page.route(listPath, listFixture)
  await page.reload()
  await openKind(page, 'travel', true)
  await page.getByRole('button', { name: '关联付款凭证', exact: true }).first().click()
  const dialog = page.getByRole('dialog', { name: '关联付款凭证', exact: true })
  const upload = dialog.getByTestId('proof-picker-upload')
  const confirm = dialog.getByRole('button', { name: '确认关联', exact: true })
  const files = `**${draft.path}/files?*`
  const finishCandidateRetry = Promise.withResolvers()
  let attempts = 0
  const respond = localRoute(origin, async route => {
    if (route.request().method() !== 'POST') return route.fallback()
    attempts++
    if (attempts === 4) await finishCandidateRetry.promise
    if (attempts === 2 || attempts === 4) return route.fulfill(failure(409, 'REIMBURSEMENT_FILE_DUPLICATE', '该文件已上传'))
    return route.fulfill(failure(504, 'FILE_UPLOAD_TIMEOUT', '合成上传超时，请重试'))
  })
  await page.route(files, respond)
  const select = async names => {
    const chooser = page.waitForEvent('filechooser')
    await upload.press('Enter')
    await (await chooser).setFiles(names.map(name => ({ name, mimeType: 'image/png', buffer: png })))
  }
  try {
    await select(['合成重复凭证.png'])
    const retry = dialog.getByRole('button', { name: '重试上传', exact: true })
    await retry.press('Enter')
    await dialog.getByText('已跳过 1 份重复文件', { exact: true }).waitFor()
    assert(await confirm.isDisabled())
    await upload.and(dialog.locator(':focus')).waitFor()
    await page.keyboard.press('Tab')
    assert(await dialog.evaluate(element => element.contains(document.activeElement)))

    await page.setViewportSize({ width: 320, height: 480 })
    await select(['合成滚动中重复凭证.png'])
    await retry.focus()
    await retry.press('Enter')
    await retry.and(dialog.locator('[aria-busy="true"]')).waitFor()
    const candidates = dialog.locator('.material-association-content')
    const summary = await dialog.getByTestId('proof-picker-summary').boundingBox()
    await page.mouse.move(summary.x + summary.width / 2, summary.y + summary.height / 2)
    await page.mouse.wheel(0, 420)
    await page.waitForFunction(() => document.querySelector('.material-association-content').scrollTop > 20)
    const readingPosition = await candidates.evaluate(element => element.scrollTop)
    assert(await retry.evaluate(element => document.activeElement === element))
    finishCandidateRetry.resolve()
    await retry.waitFor({ state: 'hidden' })
    await candidates.locator(':focus').waitFor()
    assert(await confirm.isDisabled())
    const afterRetry = await candidates.evaluate(element => ({ top: element.scrollTop, max: element.scrollHeight - element.clientHeight }))
    assertStablePosition(afterRetry.top, Math.min(readingPosition, afterRetry.max), 'Proof candidate reading position after a duplicate retry')
    await page.setViewportSize(viewport)

    const names = Array.from({ length: 4 }, (_, i) => `合成超时凭证-${i + 1}.png`)
    await select(names)
    const feedback = dialog.getByRole('group', { name: '材料操作结果' })
    const rowFor = name => feedback.getByRole('group', { name, exact: true })
    await rowFor(names[3]).waitFor()
    for (const index of [3, 2, 1]) {
      const remove = rowFor(names[index]).getByRole('button', { name: '移除', exact: true })
      await remove.focus()
      await remove.evaluate(button => {
        const list = button.closest('.material-association-feedback')
        list.scrollTop += button.getBoundingClientRect().top - list.getBoundingClientRect().top - 8
      })
      await page.keyboard.press('Enter')
      await rowFor(names[index]).waitFor({ state: 'hidden' })
      const next = rowFor(names[index - 1])
      await next.and(feedback.locator(':focus')).waitFor()
      assert(await next.evaluate(row => {
        const label = row.querySelector('.batch-file-name').getBoundingClientRect()
        const list = row.closest('.material-association-feedback').getBoundingClientRect()
        return label.top >= list.top - 1 && label.bottom <= list.bottom + 1
      }), 'The focused filename must be visible inside the feedback list')
    }
    await rowFor(names[0]).getByRole('button', { name: '移除', exact: true }).press('Enter')
    await upload.and(dialog.locator(':focus')).waitFor()
  } finally {
    finishCandidateRetry.resolve()
    await page.unroute(files, respond)
    await page.unroute(listPath, listFixture)
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.setViewportSize(viewport)
  }
  console.log(`PASS ${currentCase}`)
}

async function manualRetryKeepsReadingPosition(page, draft, png, csrfToken) {
  currentCase = 'manual-retry-preserves-reading-position-320'
  await page.goto('/m')
  await openKind(page, 'travel', true)
  const files = `**${draft.path}/files?*`
  const finishRetry = Promise.withResolvers()
  let attempts = 0
  let uploaded
  const respond = localRoute(new URL(page.url()).origin, async route => {
    if (route.request().method() !== 'POST') return route.fallback()
    if (++attempts === 1) return route.fulfill(failure(504, 'FILE_UPLOAD_TIMEOUT', '合成上传超时，请重试'))
    await finishRetry.promise
    const response = await route.fetch()
    uploaded = (await data(response)).file.id
    return route.fulfill({ response })
  })
  await page.route(files, respond)
  await page.getByRole('button', { name: '手动添加', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '新增费用明细', exact: true })
  try {
    const upload = dialog.getByTestId('manual-receipt-upload')
    const chooser = page.waitForEvent('filechooser')
    await upload.click()
    await (await chooser).setFiles({ name: '合成手工票据.png', mimeType: 'image/png', buffer: Buffer.concat([png, Buffer.from(currentCase)]) })
    const retry = dialog.getByRole('button', { name: '重试上传', exact: true })
    await retry.focus()
    await retry.press('Enter')
    await retry.and(dialog.locator('[aria-busy="true"]')).waitFor()
    const body = dialog.locator('.el-dialog__body')
    const frame = await body.boundingBox()
    await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2)
    await page.mouse.wheel(0, -frame.height * 4)
    await page.waitForFunction(() => document.querySelector('.expense-item-editor .el-dialog__body').scrollTop === 0)
    assert(await retry.evaluate(button => document.activeElement === button))
    finishRetry.resolve()
    await dialog.getByText('已上传 1 份', { exact: true }).waitFor()
    await body.locator(':focus').waitFor()
    assert.equal(await body.evaluate(element => element.scrollTop), 0)
    await page.keyboard.press('Tab')
    assert(await body.evaluate(element => element.contains(document.activeElement) && element.scrollTop === 0))
  } finally {
    finishRetry.resolve()
    await page.unroute(files, respond)
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    if (uploaded) {
      const latest = await data(await page.request.get(draft.path))
      await data(await page.request.delete(`${draft.path}/files/${uploaded}?expectedRevision=${latest.revision}`, {
        headers: { 'X-CSRF-Token': csrfToken },
      }))
    }
  }
  console.log(`PASS ${currentCase}`)
}

async function associatePendingWaybill(page, context, mobile, draft, csrfToken) {
  currentCase = `courier-waybill-association-${page.viewportSize().width}`
  const headers = { 'X-CSRF-Token': csrfToken }
  const before = await data(await context.request.get(draft.path))
  const [first, ...remaining] = before.input.items
  const courier = { ...first, category: 'employee_welfare', welfareType: 'express', description: '已附发票的合成快递' }
  assert(courier.receiptAttachmentFileIds?.length)
  const invoiceMissing = { ...courier, receiptAttachmentFileIds: [], description: '缺少发票的合成快递' }
  const save = (expectedRevision, input) => context.request.put(draft.path, {
    headers, data: { expectedRevision, input },
  }).then(data)
  const formatted = await save(before.revision, { ...before.input, items: [courier, ...remaining, invoiceMissing] })
  const image = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 180
    canvas.height = 100
    canvas.getContext('2d').fillText('Synthetic courier attachment', 10, 20)
    return canvas.toDataURL('image/png').split(',')[1]
  })
  const uploaded = await data(await context.request.post(draft.path + '/files', {
    headers,
    params: { expectedRevision: formatted.revision, role: 'ATTACHMENT_ONLY', attachmentKind: 'waybill' },
    multipart: { 'files[]': { name: '合成快递运单.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64') } },
  }))
  try {
    await page.reload()
    await openKind(page, 'travel', mobile)
    assert.equal(await page.getByRole('button', { name: /^已计入 \d+ 笔$/u }).count(), 0)
    const pending = page.locator(`[data-material-file-id="${uploaded.file.id}"]`)
    await pending.getByText(/运单明细须关联到已附对应发票的快递费用/).waitFor()
    await page.mouse.move(0, 0)
    await assertColor(pending.getByRole('button', { name: '删除', exact: true }), 'border-top-color', 'rgb(250, 182, 182)')
    await assertColor(pending.locator('.el-tag--warning'), 'background-color', 'rgb(253, 246, 236)')
    await assertColor(pending.locator('.el-tag--warning'), 'color', 'rgb(230, 162, 60)')
    await pending.getByRole('button', { name: '关联费用', exact: true }).click()
    const picker = page.getByRole('dialog', { name: '关联费用', exact: true })
    const choices = mobile ? picker.locator('.expense-association-option') : page.getByRole('menuitem')
    const target = choices.filter({ hasText: courier.description })
    await target.waitFor()
    assert.equal(await choices.filter({ hasText: invoiceMissing.description }).count(), 0)
    if (mobile) {
      const search = picker.getByRole('textbox', { name: '搜索费用', exact: true })
      await search.fill('无匹配的快递费用')
      await picker.getByText('未找到匹配的费用', { exact: true }).waitFor()
      await search.fill(courier.description)
      assert.equal(await choices.count(), 1)
      await waitForDialogAnimation(picker)
      const box = await picker.locator('.expense-association-dialog').boundingBox()
      assert(box && box.width >= page.viewportSize().width - 25)
      assert(box.y >= 0 && box.y + box.height <= page.viewportSize().height + 1)
    }
    const saving = page.waitForResponse(response => response.request().method() === 'PUT'
      && new URL(response.url()).pathname === draft.path)
    void saving.catch(() => {})
    await target.click()
    assert((await saving).ok())
    await pending.waitFor({ state: 'hidden' })
    if (mobile) {
      await picker.waitFor({ state: 'hidden' })
      await page.getByTestId('autosave-status').getByText('已保存', { exact: true }).waitFor()
      await page.waitForFunction(() => {
        const focused = document.activeElement
        if (!(focused instanceof HTMLElement) || !focused.closest('.reimbursement-card')
          || (focused.tabIndex < 0 && !focused.matches('[data-testid="expense-items-group"]'))) return false
        const box = focused.getBoundingClientRect()
        const nav = document.querySelector('.mobile-step-nav')?.getBoundingClientRect()
        const footer = document.querySelector('.mobile-step-footer-dock')?.getBoundingClientRect()
        return box.top >= (nav?.bottom ?? 0) && box.bottom <= (footer?.top ?? innerHeight)
      })
      const scroll = await page.evaluate(() => scrollY)
      await page.keyboard.press('Tab')
      assert(await page.evaluate(position => Math.abs(scrollY - position) <= 1, scroll))
    }
    const after = await data(await context.request.get(draft.path))
    assert.deepEqual(after.input.items.find(item => item.description === courier.description).waybillFileIds, [uploaded.file.id])
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  } finally {
    const latest = await data(await context.request.get(draft.path))
    const deleted = await data(await context.request.delete(
      `${draft.path}/files/${uploaded.file.id}?expectedRevision=${latest.revision}`, { headers },
    ))
    await save(deleted.revision, before.input)
  }
  console.log(`PASS ${currentCase}`)
}

async function legacySubsidyDetailsRecovery(page, path, csrfToken) {
  currentCase = `legacy-subsidy-details-recovery-${page.viewportSize().width}`
  const original = await data(await page.request.get(path))
  const approval = original.relatedApprovals[0]
  const trip = {
    tripType: approval.subsidyTripType ?? 'short_term_project',
    startDate: approval.startDate, endDate: approval.endDate, startTime: '18:00', endTime: '09:00',
  }
  const save = (revision, input) => page.request.put(path, {
    headers: { 'X-CSRF-Token': csrfToken }, data: { expectedRevision: revision, input },
  }).then(data)
  await save(original.revision, { ...original.input, trip: null, trips: [],
    editingState: { includeSubsidy: true, legacySubsidyReviewRequired: true, trip, trips: [] } })
  const chunk = '**/assets/SubsidyRecoveryDetails-*.js'
  const reject = localRoute(new URL(page.url()).origin, route => route.abort())
  const card = page.getByTestId('mobile-subsidy-step')
  const reset = card.getByTestId('restart-legacy-subsidy')
  const showSubsidy = async () => {
    await openKind(page, 'travel', false)
    if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /出差补助/ }).click()
  }
  try {
    await page.route(chunk, reject)
    await page.goto(mobile ? '/m' : '/')
    await showSubsidy()
    await card.getByText('原补助记录加载失败。请等报销保存后刷新页面。', { exact: true }).waitFor()
    assert.equal(await reset.count(), 0)
    const retained = await data(await page.request.get(path))
    assert.equal(retained.input.editingState.legacySubsidyReviewRequired, true)
    assert.equal(retained.input.editingState.trip.startTime, trip.startTime)

    await page.unroute(chunk, reject)
    await page.reload()
    await showSubsidy()
    await card.getByText(`原行程为 ${approval.startDate} 下午 至 ${approval.endDate} 上午`, { exact: true }).waitFor()
    await reset.waitFor()
    assert(await reset.isEnabled())
  } finally {
    await page.unroute(chunk, reject)
    const latest = await data(await page.request.get(path))
    await save(latest.revision, original.input)
    await page.reload()
  }
  console.log(`PASS ${currentCase}`)
}

async function recoverLegacyTripAndUnlinkApprovals(context, originalPath, csrfToken) {
  currentCase = `recover-legacy-trip-and-unlink-approvals-${initialViewport.width}`
  const headers = { 'X-CSRF-Token': csrfToken }
  const original = await data(await context.request.get(originalPath))
  const query = await data(await context.request.get('/api/oa/travel-approvals', {
    headers: { 'X-Request-ID': 'synthetic-travel-recovery' },
  }))
  const first = query.items.find(item => item.processInstanceId === 'travel-instance-1')
  const second = query.items.find(item => item.processInstanceId === 'travel-instance-2')
  assert(first && second)
  assert.deepEqual([second.startDate, second.endDate], [first.startDate, first.endDate])
  const trip = {
    tripType: first.subsidyTripType ?? 'short_term_project',
    startDate: first.startDate, endDate: first.endDate, startTime: '18:00', endTime: '09:00',
  }
  // The remaining browser cases have already finished with the original draft.
  const legacy = await data(await context.request.post('/api/reimbursements/drafts', {
    headers, data: { kind: 'travel', expectedRevision: 0, replacesDraftId: original.id,
      replacesDraftRevision: original.revision, input: { trip, items: [] } },
  }))
  const path = `/api/reimbursements/drafts/${legacy.id}`
  const selectionUrl = `${path}/related-approvals`
  const page = await context.newPage()
  const section = page.getByTestId('travel-approval-section')
  const count = section.locator('.travel-approval-count')
  const approvals = async () => {
    await openKind(page, 'travel', false)
    if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /关联审批/ }).click()
  }
  const select = async (title, checked) => {
    const row = section.locator('.travel-approval-row').filter({
      has: page.getByText(title, { exact: true }),
    })
    await row.locator('input:not(:disabled)').waitFor({ state: 'attached' })
    const checkbox = row.getByRole('checkbox')
    assert.notEqual(await checkbox.isChecked(), checked)
    const [response] = await Promise.all([
      page.waitForResponse(result =>
        result.url().endsWith(selectionUrl) && result.request().method() === 'PUT'),
      row.locator(checked ? '.travel-approval-dates' : '.approval-business-id').click(),
    ])
    if (checked) await checkbox.and(row.locator('input:checked')).waitFor()
    return data(response)
  }
  try {
    await page.goto(mobile ? '/m' : '/')
    await approvals()
    const fieldOffset = () => page.getByTestId('derived-accounting-summary').evaluate(summary =>
      summary.querySelector('dl').getBoundingClientRect().top - summary.getBoundingClientRect().top)
    const initialOffset = await fieldOffset()
    const linked = await select(first.title, true)
    assertStablePosition(await fieldOffset(), initialOffset, 'Approval fields after selecting')
    assert.equal(linked.input.editingState.legacySubsidyReviewRequired, true)
    assert.equal(linked.totals.subsidyTotal, '0.00')
    if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /出差补助/ }).click()
    const card = page.getByTestId('mobile-subsidy-step')
    await card.getByText(`原行程为 ${trip.startDate} 下午 至 ${trip.endDate} 上午`, { exact: true }).waitFor()
    await card.getByTestId('restart-legacy-subsidy').waitFor()
    await page.getByTestId('autosave-status').getByText('已保存', { exact: true }).waitFor()

    const current = await data(await context.request.get(path))
    await data(await context.request.put(selectionUrl, {
      headers: { ...headers, 'X-Request-ID': 'synthetic-travel-recovery' },
      data: { expectedRevision: current.revision, selections: [first, second].map(item => ({
        processInstanceId: item.processInstanceId, profileKey: item.profileKey,
        queryWindow: { from: query.queryWindow.from, to: query.queryWindow.to },
      })) },
    }))
    await page.reload()
    await approvals()
    await count.getByText('已选 2 张', { exact: true }).waitFor()
    await page.route(`**${selectionUrl}`, localRoute(new URL(page.url()).origin, route => route.continue({
      headers: { ...route.request().headers(), 'X-Request-ID': 'synthetic-travel-recovery-unmapped' },
    })))
    const partiallyRemoved = await select(first.title, false)
    assert.deepEqual(partiallyRemoved.relatedApprovals.map(row => row.processInstanceId), [second.processInstanceId])
    assert.equal(partiallyRemoved.input.accountingSourceVerified, false)
    await count.getByText('已选 1 张', { exact: true }).waitFor()
    await page.getByText('重新确认出差审批', { exact: true }).first().waitFor()
    const cleared = await select(second.title, false)
    assert.equal(cleared.input.editingState.includeSubsidy, false)
    assert.equal(cleared.totals.subsidyTotal, '0.00')
    await count.getByText('已选 0 张', { exact: true }).waitFor()
    assertStablePosition(await fieldOffset(), initialOffset, 'Approval fields after clearing')
    if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /出差补助/ }).click()
    assert.equal(await card.getByRole('switch', { name: '申请出差补助' }).getAttribute('aria-checked'), 'false')
  } finally {
    await page.close()
  }
  console.log(`PASS ${currentCase}`)
}

async function checkSubsidyCalculationMask(page, preview, change, amount) {
  const totals = '**/api/calculate/totals'
  const result = Promise.withResolvers()
  const pause = localRoute(new URL(page.url()).origin, async route => {
    await result.promise
    await route.fallback()
  })
  const mask = preview.locator('.el-loading-mask')
  const height = (await preview.boundingBox()).height
  await page.route(totals, pause)
  try {
    await change()
    await mask.waitFor()
    await mask.locator('svg.circular').waitFor()
    assert.equal(await preview.getAttribute('aria-busy'), 'true')
    assert.equal(await mask.locator('.el-loading-text').count(), 0)
    assertStablePosition((await preview.boundingBox()).height, height, 'Subsidy preview height during calculation')
    result.resolve()
    await preview.getByText(amount, { exact: true }).waitFor()
    await mask.waitFor({ state: 'hidden' })
    assert.equal(await preview.getAttribute('aria-busy'), 'false')
    assertStablePosition((await preview.boundingBox()).height, height, 'Subsidy preview height after calculation')
  } finally {
    result.resolve()
    await page.unroute(totals, pause)
  }
}

async function checkSubsidyCalculationHelp(page, card) {
  const button = card.getByRole('button', { name: '补助计算说明', exact: true })
  await page.mouse.move(0, 0)
  await assertColor(button)
  await assertColor(button.locator('svg'))
  const firstPeriod = card.locator('.subsidy-item').first()
  const documentTop = () => firstPeriod.evaluate(el => el.getBoundingClientRect().top + window.scrollY)
  const before = await documentTop()
  await button.press('Enter')
  const panel = mobile ? card.locator('.subsidy-help') : page.getByRole('dialog', { name: '补助计算说明', exact: true })
  await panel.getByText('跨日出差', { exact: true }).waitFor()
  if (mobile) {
    await card.getByRole('radiogroup', { name: '补助 1 出发时段', exact: true })
      .getByRole('radio', { name: '上午', exact: true }).focus()
  } else {
    assertStablePosition(await documentTop(), before, 'First subsidy when opening the calculation popover')
    await page.waitForFunction(() => document.activeElement?.classList.contains('subsidy-help-panel'))
  }
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'hidden' })
  assert(await button.evaluate(el => el === document.activeElement))
  assertStablePosition(await documentTop(), before, 'First subsidy after closing the calculation help')
}

async function subsidyRecalculationMask(page, path, csrfToken) {
  currentCase = `subsidy-recalculation-mask-${page.viewportSize().width}`
  const original = await data(await page.request.get(path))
  const approval = original.relatedApprovals[0]
  const day = new Date(Date.parse(approval.startDate) + 86_400_000).toISOString().slice(0, 10)
  const trip = {
    relatedApprovalId: approval.processInstanceId, tripType: 'short_term_project',
    startDate: approval.startDate, endDate: approval.endDate, startTime: '09:00', endTime: '18:00',
    excludedPeriods: [{ startDate: day, endDate: approval.endDate, startTime: '09:00', endTime: '09:00' }],
  }
  const save = (revision, input) => page.request.put(path, {
    headers: { 'X-CSRF-Token': csrfToken }, data: { expectedRevision: revision, input },
  }).then(data)
  await save(original.revision, { ...original.input, trip: null, trips: [trip],
    editingState: { includeSubsidy: true, trip, trips: [trip] } })
  try {
    await page.goto(mobile ? '/m' : '/')
    await openKind(page, 'travel', false)
    if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /出差补助/ }).click()
    const card = page.getByTestId('mobile-subsidy-step')
    const preview = card.locator('.subsidy-preview')
    await preview.getByText('补助 ¥250.00', { exact: true }).waitFor()
    await checkSubsidyCalculationHelp(page, card)
    await checkSubsidyCalculationMask(page, preview, () => card
      .getByRole('radiogroup', { name: '补助 1 出发时段', exact: true })
      .locator('input[value="afternoon"]').press('Space'), '补助 ¥200.00')
    await checkSubsidyCalculationMask(page, preview, () => card
      .getByRole('button', { name: '补助 1 删除非补助时段 1', exact: true }).click(), '补助 ¥250.00')
    await page.getByTestId('autosave-status').getByText('已保存', { exact: true }).waitFor()
  } finally {
    const latest = await data(await page.request.get(path))
    await save(latest.revision, original.input)
    await page.reload()
  }
  console.log(`PASS ${currentCase}`)
}

async function restoredSubsidyFieldErrors(page, path, csrfToken) {
  currentCase = 'restored-subsidy-field-errors-320'
  const original = await data(await page.request.get(path))
  const approval = original.relatedApprovals[0]
  const trip = {
    relatedApprovalId: approval.processInstanceId, tripType: 'short_term_project',
    startDate: approval.startDate, endDate: approval.endDate, startTime: '09:00', endTime: '18:00',
    excludedPeriods: [
      { startDate: approval.startDate, endDate: approval.startDate, startTime: '', endTime: '09:00' },
      { startDate: '', endDate: '', startTime: '09:00', endTime: '09:00' },
      { startDate: approval.endDate, endDate: approval.endDate, startTime: '09:00', endTime: '18:00' },
      { startDate: approval.startDate, endDate: approval.startDate, startTime: '09:00', endTime: '18:00' },
    ],
  }
  const save = (revision, input) => page.request.put(path, {
    headers: { 'X-CSRF-Token': csrfToken }, data: { expectedRevision: revision, input },
  }).then(data)
  await save(original.revision, { ...original.input, trip: null, trips: [],
    editingState: { includeSubsidy: true, trip, trips: [trip] } })
  try {
    await page.goto('/m')
    await openKind(page, 'travel', false)
    await page.locator('.mobile-step-nav').getByRole('button', { name: /出差补助/ }).click()
    await checkSubsidyCalculationHelp(page, page.getByTestId('mobile-subsidy-step'))
    const rows = page.locator('.excluded-period')
    const describedBy = inputs => inputs.map(input =>
      document.getElementById(input.getAttribute('aria-describedby'))?.textContent.trim())
    const periods = rows.first().getByRole('radiogroup', { name: /离开时段/ }).locator('input')
    const dates = rows.nth(1).getByRole('combobox', { name: /日期范围/ })
    await rows.first().getByText('请选择离开时段', { exact: true }).waitFor()
    await rows.nth(1).getByText('请选择离开和返回日期', { exact: true }).waitFor()
    assert.deepEqual(await periods.evaluateAll(describedBy), ['请选择离开时段', '请选择离开时段'])
    assert.deepEqual(await dates.evaluateAll(describedBy), ['请选择离开和返回日期', '请选择离开和返回日期'])
    const subsidyDeparture = page.getByRole('radiogroup', { name: '补助 1 出发时段', exact: true })
    await subsidyDeparture.locator('input[value="afternoon"]').focus()
    await page.keyboard.press('Space')
    const sameDay = rows.nth(3)
    const repair = sameDay.getByRole('radiogroup', { name: /离开时段/ }).locator('input[value="afternoon"]')
    const periodError = sameDay.getByText('超出补助时段，请修改', { exact: true })
    await periodError.waitFor()
    await repair.focus()
    assert.deepEqual(await repair.evaluateAll(describedBy), ['超出补助时段，请修改'])
    await page.keyboard.press('Space')
    await periodError.waitFor({ state: 'hidden' })
    assert.deepEqual(await repair.evaluateAll(describedBy), [undefined])
    await subsidyDeparture.locator('input[value="morning"]').focus()
    await page.keyboard.press('Space')
    const completed = rows.nth(2).getByRole('combobox', { name: /日期范围/ })
    assert.deepEqual(await completed.evaluateAll(describedBy), [undefined, undefined])
    await page.locator('.subsidy-date-editor').first().getByRole('combobox', { name: /日期范围/ }).first().click()
    const day = Number(approval.startDate.slice(-2))
    const cell = page.locator('.subsidy-range-popper:visible td.available:not(.prev-month):not(.next-month)')
      .filter({ hasText: new RegExp(`^${day}$`) })
    await cell.click()
    await cell.click()
    await rows.nth(2).getByText('超出补助时段，请修改', { exact: true }).waitFor()
    assert.deepEqual(await completed.evaluateAll(describedBy), ['超出补助时段，请修改', '超出补助时段，请修改'])

    const removeAction = { name: /删除非补助时段/ }
    await rows.first().getByRole('button', removeAction).click()
    await rows.first().getByRole('button', removeAction).click()
    await rows.last().getByRole('button', removeAction).click()
    await rows.first().getByText('超出补助时段，请修改', { exact: true }).waitFor()
    await page.getByTestId('autosave-status').getByText('已保存', { exact: true }).waitFor()

    const remove = rows.first().getByRole('button', removeAction)
    const preview = page.locator('.subsidy-preview').first()
    const footer = page.locator('.mobile-step-footer-dock')
    await remove.evaluate(button => button.scrollIntoView({ block: 'center', behavior: 'instant' }))
    const before = await page.evaluate(() => scrollY)
    const footerHeight = (await footer.boundingBox()).height
    await checkSubsidyCalculationMask(page, preview, async () => {
      await remove.click()
      await rows.first().waitFor({ state: 'hidden' })
    }, '补助 ¥100.00')
    assertStablePosition((await footer.boundingBox()).height, footerHeight, 'Mobile footer height after recalculation')
    assertStablePosition(await page.evaluate(() => scrollY), before, 'Reading position after subsidy recalculation')
    await page.getByTestId('autosave-status').getByText('已保存', { exact: true }).waitFor()
    assertStablePosition(await page.evaluate(() => scrollY), before, 'Reading position after removing the last absence row')
  } finally {
    const latest = await data(await page.request.get(path))
    await save(latest.revision, original.input)
  }
  console.log(`PASS ${currentCase}`)
}

async function runSettingsCases(page, context, csrfToken) {
  await settingsReloadPosition(page, mobile)
  await loadVisibleRequestRecords(page, mobile)
  await settingsErrors(page, mobile)
  await requestDiagnostics(page, context, mobile, csrfToken)
  await switchFromLongTimeline(page, mobile)
  await openTimelineNeighborWhileLoading(page, mobile)
  await attendanceSyncControls(page, mobile)
  await calendarDateAlignment(page, mobile)
  await departmentPickerLayout(page, mobile)
  await stableTemplatePicker(page, mobile)
  currentCase = `reimbursement-statistics-${page.viewportSize().width}`
  await page.goto((mobile ? '/m/settings' : '/admin/settings') + '#reimbursement-statistics')
  const card = page.getByRole('region', { name: '报销统计', exact: true })
  const month = card.getByLabel('统计月份')
  const year = (await month.inputValue()).slice(0, 4)
  await month.click()
  const panel = page.locator('.statistics-month-picker .el-date-picker')
  const box = await panel.boundingBox()
  assert(box && box.x >= 0 && box.x + box.width <= page.viewportSize().width)
  const january = panel.locator('.el-month-table td').first()
  assert.equal((await january.innerText()).trim(), '一月')
  await january.click()
  await panel.waitFor({ state: 'hidden' })
  assert.equal(await month.inputValue(), year + ' 年 1 月')
  await card.getByRole('button', { name: '查询', exact: true }).click()
  const table = card.getByRole('table', { name: year + '-01 报销统计' })
  await table.waitFor()
  assert.deepEqual(await table.locator('td').allTextContents(), ['0', '0', '0', '0', '0', '0'])
  assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth))
  console.log(`PASS ${currentCase}`)

  currentCase = `keyword-remove-${page.viewportSize().width}`
  await page.getByRole('link', { name: '票据分类关键词', exact: true }).click()
  const edit = page.getByRole('button', { name: /^修改关键词 / }).first()
  const remove = page.getByRole('button', { name: /^删除关键词 / }).first()
  assert.equal(await edit.evaluate(button => getComputedStyle(button).textDecorationLine), 'none')
  await page.mouse.move(0, 0)
  await assertColor(edit, 'color', actionBlue)
  await assertColor(remove, 'color', actionBlue)
  if (mobile) {
    const size = await remove.boundingBox()
    assert(size && size.width >= 44 && size.height >= 44)
  }
  await remove.hover()
  await assertColor(remove, 'color', actionBlue)
  await remove.click()
  const confirm = page.getByRole('dialog', { name: '删除分类关键词', exact: true })
  await confirm.getByRole('button', { name: '取消', exact: true }).click()
  await confirm.waitFor({ state: 'hidden' })
  await remove.waitFor()
  console.log(`PASS ${currentCase}`)
}

async function runStandardCases(page, context, fixture, session, reportStage) {
  await unknownRoute(page, mobile)
  await settingsEntryRecovery(page, mobile)
  await stableReimbursementHeader(page, mobile, fixture.drafts.travel.path)
  await keyboardReimbursementKinds(page)
  await generalApprovalFirstLoad(context, new URL(page.url()).origin)
  await historyFirstLoad(context, new URL(page.url()).origin, fixture.drafts.travel.path)
  await historyPreservesOpenEditor(context, new URL(page.url()).origin)
  await subsidyRecalculationMask(page, fixture.drafts.travel.path, session.csrfToken)
  await legacySubsidyDetailsRecovery(page, fixture.drafts.travel.path, session.csrfToken)
  await stableDelegationOnReload(page)
  if (!mobile) await concurrentWorkspaceNotices(page, fixture.drafts.travel.path)
  await stableReturnToPersonal(page, mobile)
  await inlineReimbursementFeedback(page, mobile, fixture.png)
  reportStage('workspace-and-subsidy')
  for (const kind of ['travel', 'general']) await previewMaterials(page, mobile, kind, fixture.png)
  await reviewSourceReceipt(page, mobile)
  await railwayPaymentProof(page, mobile)
  await resizeItineraryEditor(page, context, mobile, fixture.drafts.travel, session.csrfToken, fixture.png)
  reportStage('materials-preview')
  await approvalSelection(page, mobile)
  if (!mobile) await travelApprovalClickKeepsScroll(page)
  await travelApprovalFiltering(page, mobile)
  reportStage('approval-selection')
  await page.goto(mobile ? '/m' : '/')
  for (const kind of ['travel', 'general']) {
    await associatePaymentProof(page, context, mobile, kind, fixture.drafts[kind], session.csrfToken)
    reportStage(`payment-proof-${kind}`)
    await saveBeforeLeaving(page, context, mobile, kind, fixture.drafts[kind])
    reportStage(`save-and-navigation-${kind}`)
  }
  await retiredBudgetRecovery(page, context, mobile, fixture.drafts.general, session.csrfToken)
  await focusUploadIssue(page, mobile, fixture.png)
  await longApprovalSummary(page, mobile)
  await paymentProofCap(page, context, mobile, fixture.drafts.travel)
  await associatePendingWaybill(page, context, mobile, fixture.drafts.travel, session.csrfToken)
  await submissionNotices(page, mobile, fixture.drafts.travel)
  reportStage('recovery-and-review')
}

async function runNarrowCases(page, context, fixture, session) {
  await unknownRoute(page, true)
  await groupedMaterialActionsRemainVisible(page, fixture.drafts.travel)
  await restoredSubsidyFieldErrors(page, fixture.drafts.travel.path, session.csrfToken)
  await stableReimbursementHeader(page, true, fixture.drafts.travel.path)
  await keyboardReimbursementKinds(page)
  await generalApprovalFirstLoad(context, new URL(page.url()).origin)
  await historyPreservesOpenEditor(context, new URL(page.url()).origin)
  await legacySubsidyDetailsRecovery(page, fixture.drafts.travel.path, session.csrfToken)
  await inlineReimbursementFeedback(page, true, fixture.png)
  await railwayPaymentProof(page, true)
  await delegationSearchAndSwitchFailure(page, true)
  await concurrentWorkspaceNotices(page, fixture.drafts.travel.path, true)
  await page.setViewportSize({ width: 320, height: 844 })
  await stableDelegationOnReload(page)
  await stableReturnToPersonal(page, true)
  await runSettingsCases(page, context, session.csrfToken)
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/m')
  await associatePaymentProof(page, context, true, 'travel', fixture.drafts.travel, session.csrfToken)
  await proofRetryKeyboardRecovery(page, fixture.drafts.travel, fixture.png)
  await manualRetryKeepsReadingPosition(page, fixture.drafts.travel, fixture.png, session.csrfToken)
  await focusUploadIssue(page, true, fixture.png)
  await page.setViewportSize({ width: 320, height: 844 })
  await longApprovalSummary(page, true)
  await paymentProofCap(page, context, true, fixture.drafts.travel)
  await page.setViewportSize({ width: 320, height: 568 })
  await focusAfterLastUploadRetry(page, fixture.png, fixture.drafts.travel, session.csrfToken)
  await associatePendingWaybill(page, context, true, fixture.drafts.travel, session.csrfToken)
  await retiredBudgetRecovery(page, context, true, fixture.drafts.general, session.csrfToken, true)
  await page.setViewportSize({ width: 320, height: 844 })
  await submissionNotices(page, true, fixture.drafts.travel)
}

async function run(signal) {
  let stageStartedAt = performance.now()
  const reportStage = (stage) => {
    const now = performance.now()
    console.log(`TIMING ${initialViewport.width}px ${settingsOnly ? 'settings-' : ''}${stage} ${Math.round(now - stageStartedAt)}ms`)
    stageStartedAt = now
  }
  const { origin, date } = await originWhenReady(signal)
  signal.throwIfAborted()
  const executablePath = process.env.BROWSER_SMOKE_EXECUTABLE_PATH
  launchingBrowser = chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  const browser = await launchingBrowser
  signal.throwIfAborted()
  const bootstrap = await browser.newContext({ baseURL: origin })
  let fixture
  try { fixture = await seed(bootstrap, date) } finally { await bootstrap.close() }
  const errors = []
  const unexpectedNetwork = []
  async function guardedContext() {
    const context = await browser.newContext({ baseURL: origin, serviceWorkers: 'block', viewport: initialViewport })
    context.on('weberror', event => errors.push(`${currentCase}: ${event.error().message}`))
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      if (!['http:', 'https:'].includes(url.protocol) || url.origin === origin) return route.continue()
      unexpectedNetwork.push(url.hostname)
      return route.abort('blockedbyclient')
    })
    return context
  }
  const context = await guardedContext()
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
  const page = await context.newPage()
  if (mode !== 'narrow') page.setDefaultTimeout(15_000)
  try {
    const session = await data(await context.request.post('/api/auth/mock'))
    reportStage('startup')
    if (settingsOnly) {
      await settingsNavigation(page, mobile, origin)
      await runSettingsCases(page, context, session.csrfToken)
      await templateExclusions(page, context, mobile, fixture, session.csrfToken)
      reportStage('cases')
    } else if (mode === 'narrow') {
      await runNarrowCases(page, context, fixture, session)
      reportStage('narrow-cases')
    } else await runStandardCases(page, context, fixture, session, reportStage)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    assert.deepEqual(errors, [])
  } catch (error) {
    await page.screenshot({ path: join(root, `${currentCase}.private.png`), animations: 'disabled' }).catch(() => {})
    throw error
  } finally { await context.close() }
  if (!settingsOnly) {
    const attachmentContext = await guardedContext()
    try {
      const session = await data(await attachmentContext.request.post('/api/auth/mock'))
      await previewGeneratedAttachments(attachmentContext, fixture, session.csrfToken)
      reportStage('generated-attachments')
      await recoverLegacyTripAndUnlinkApprovals(attachmentContext, fixture.drafts.travel.path, session.csrfToken)
      reportStage('legacy-trip-recovery')
    } finally { await attachmentContext.close() }
  }
  assert.deepEqual(errors, [])
  assert.deepEqual(unexpectedNetwork, [])
}

const controller = new AbortController()
try {
  const interrupted = new Promise((_, reject) => {
    function stop(message) {
      const error = new Error(message)
      reject(error)
      controller.abort(error)
    }
    process.once('SIGINT', () => stop('Browser smoke interrupted'))
    process.once('SIGTERM', () => stop('Browser smoke terminated'))
    deadline = setTimeout(() => stop(`Browser smoke timed out during ${currentCase}`), 360_000)
  })
  await Promise.race([run(controller.signal), interrupted])
  succeeded = true
  console.log(`PASS ${worker} browser smoke worker`)
} catch (error) {
  log.write(`${error.stack}\n`)
  console.error(`FAIL ${worker} / ${currentCase}: ${error.message}\nPrivate artifacts: ${root}`)
  process.exitCode = 1
} finally {
  clearTimeout(deadline)
  await launchingBrowser?.then(browser => browser.close()).catch(() => {})
  await ownedServer.stop()
  await new Promise(resolve => log.end(resolve))
  if (succeeded) await rm(root, { recursive: true, force: true })
}
