import assert from 'node:assert/strict'
import { createWriteStream } from 'node:fs'
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { localRoute, ownedProcess } from './runner-support.mjs'

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const backend = join(repository, 'backend')
const root = await mkdtemp(join(tmpdir(), 'expense-browser-smoke-'))
await chmod(root, 0o700)
const log = createWriteStream(join(root, 'server.private.log'), { mode: 0o600 })
const ownedServer = ownedProcess('uv', [
  'run', '--frozen', '--extra', 'dev', '--extra', 'ocr',
  'python', 'tests/browser_smoke_server.py', '--root', root,
], {
  cwd: backend,
  env: { ...process.env, PYTHONPATH: [backend, join(backend, 'tests')].join(delimiter) },
  stdio: ['ignore', 'pipe', 'pipe'],
})
const server = ownedServer.child
server.stdout.pipe(log, { end: false })
server.stderr.pipe(log, { end: false })
let startupError
server.on('error', error => { startupError = error })
let browser
let succeeded = false
let deadline
let currentCase = 'startup'
const unexpectedNetwork = []

async function assertTextContrast(reference, expectedColor, minimum = 3) {
  await reference.waitFor()
  const colors = await reference.evaluate(element => {
    const foreground = getComputedStyle(element).color
    for (let surface = element; surface; surface = surface.parentElement) {
      const background = getComputedStyle(surface).backgroundColor
      if (background !== 'rgba(0, 0, 0, 0)') return { foreground, background }
    }
    throw new Error('Text has no visible background')
  })
  const luminance = color => {
    const [r, g, b] = color.match(/[0-9]+/gu).map(Number).map(channel => {
      const value = channel / 255
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  if (expectedColor) assert.equal(colors.foreground, expectedColor)
  const ratio = (luminance(colors.background) + 0.05) / (luminance(colors.foreground) + 0.05)
  assert(ratio >= minimum, `Text contrast ${ratio.toFixed(3)} for ${colors.foreground} on ${colors.background}`)
}

async function originWhenReady() {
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
    await delay(150)
  }
  throw new Error('Synthetic server did not become ready within 30 seconds')
}

async function data(response) {
  assert(response.ok(), `Local API failed with HTTP ${response.status()}`)
  return (await response.json()).data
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

async function openKind(page, kind, mobile) {
  await page.getByRole('button', { name: kind === 'general' ? '普通费用报销' : '差旅报销', exact: true }).click()
  await page.getByTestId('autosave-status').getByText('已保存', { exact: true }).waitFor()
  if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /费用材料/ }).click()
}

async function reviewSourceReceipt(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-review-source-receipt`
  await openKind(page, 'travel', mobile)

  const viewport = page.viewportSize()
  await page.getByRole('button', { name: '报销记录', exact: true }).click()
  const history = page.getByRole('dialog', { name: '报销记录', exact: true })
  await history.waitFor()
  if (mobile) {
    await page.waitForFunction(() => {
      const drawer = document.querySelector('.reimbursement-history-drawer')
      return drawer && getComputedStyle(drawer).position === 'absolute'
        && Math.abs(drawer.getBoundingClientRect().bottom - innerHeight) <= 1
    })
  }
  await history.locator('.el-dialog__headerbtn,.el-drawer__close-btn').click()
  await history.waitFor({ state: 'hidden' })

  const tableRows = page.locator('.expense-table .el-table__row:visible')
  const cards = page.locator('.expense-mobile-card:visible')
  const rows = mobile ? cards : tableRows
  await rows.filter({ hasText: '合成原票.png' }).waitFor()
  const count = await rows.count()
  for (const width of [690, 850, 320, viewport.width]) {
    await page.setViewportSize({ width, height: viewport.height })
    const cardsOnly = mobile || width <= 690
    assert.equal(await tableRows.count(), cardsOnly ? 0 : count)
    assert.equal(await cards.count(), cardsOnly ? count : 0)
    const sourceRow = (cardsOnly ? cards : tableRows).filter({ hasText: '合成原票.png' })
    if (cardsOnly) {
      const titleFontSize = await sourceRow.getByText('报销材料', { exact: true })
        .evaluate(title => getComputedStyle(title).fontSize)
      assert.equal(titleFontSize, '13px')
      await assertTextContrast(sourceRow.locator('.mobile-expense-meta'), 'rgb(102, 112, 133)', 4.5)
    } else {
      await page.waitForFunction(() => {
        const body = document.querySelector('.expense-table .el-table__body-wrapper .el-scrollbar__wrap')
        return body && body.scrollWidth <= body.clientWidth + 1
      })
      await assertTextContrast(sourceRow.locator('.expense-summary-cell > span'), 'rgb(102, 112, 133)', 4.5)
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
  await materialEdit.press('Enter')
  const materialDialog = page.getByTestId('material-edit-dialog')
  await materialDialog.waitFor()
  await page.setViewportSize({ width: 320, height: viewport.height })
  await page.keyboard.press('Escape')
  await materialDialog.waitFor({ state: 'hidden' })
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
  await dialog.waitFor({ state: 'hidden' })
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
    await preview.getByRole('button', { name: '关闭', exact: true }).click()
    await preview.waitFor({ state: 'hidden' })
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
  await page.getByRole('option', { name: '市内交通费', exact: true }).click()
  const transport = dialog.locator('.el-select__wrapper').filter({
    has: page.getByRole('combobox', { name: '打车类型', exact: true }),
  })
  await transport.click()
  await page.getByRole('option', { name: '网约车', exact: true }).click()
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
  const uploadPattern = '**/api/reimbursements/drafts/*/files?*'
  const requestId = 'upload-77a09b03f487c52ac91dfa496b2de53ab12cd987fe0034a1ef6a0a003'
  let uploadAttempts = 0
  await page.route(uploadPattern, localRoute(new URL(page.url()).origin, route => {
    if (route.request().method() !== 'POST') return route.fallback()
    uploadAttempts += 1
    return route.fulfill({ status: 504, json: {
      error: { code: 'FILE_UPLOAD_TIMEOUT', message: '文件检查超时，请重试' }, requestId,
    } })
  }))
  try {
    const chooser = page.waitForEvent('filechooser')
    await itineraryUpload.click()
    await (await chooser).setFiles({ name: '合成行程单.png', mimeType: 'image/png', buffer: await readFile(join(root, 'synthetic.png')) })
    const failure = dialog.locator('.expense-upload-batch__file, .itinerary-upload-error')
    await failure.getByText('合成行程单.png', { exact: true }).waitFor()
    await failure.getByText(requestId, { exact: true }).waitFor()
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await failure.getByRole('button', { name: '复制请求编号' }).click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), requestId)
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
    await failure.getByText(requestId, { exact: true }).waitFor()
    assert.equal(uploadAttempts, 2)
    await remove.click()
    await failure.waitFor({ state: 'hidden' })
  } finally {
    await page.unroute(uploadPattern)
    await page.setViewportSize(originalViewport)
  }
  await transport.click()
  await page.getByRole('option', { name: '出租车', exact: true }).click()
  await itineraryUpload.waitFor({ state: 'hidden' })
  await basics.locator('.el-select__wrapper').click()
  await page.getByRole('option', { name: '福利费', exact: true }).click()
  const welfare = dialog.getByRole('radiogroup', { name: '福利费细分', exact: true })
  await welfare.getByText('其他', { exact: true }).click()
  assert.deepEqual(await welfare.locator('.el-radio-button__inner').evaluateAll(segments => [
    getComputedStyle(segments[0]).borderLeftWidth,
    getComputedStyle(segments.at(-1)).borderRightWidth,
  ]), ['1px', '1px'])
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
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
  try {
    await page.goto(route)
    await openKind(page, 'travel', mobile)
    const edit = page.locator(mobile ? '.expense-mobile-card:visible' : '.expense-table .el-table__row:visible')
      .filter({ hasText: '合成原票.png' }).getByTestId('edit-expense-item')
    const dialog = page.getByRole('dialog', { name: '编辑费用明细', exact: true })
    const showItineraries = async () => {
      await edit.click()
      await dialog.locator('.expense-editor-basics .el-select__wrapper').click()
      await page.getByRole('option', { name: '市内交通费', exact: true }).click()
      await dialog.locator('.el-select__wrapper').filter({
        has: page.getByRole('combobox', { name: '打车类型', exact: true }),
      }).click()
      await page.getByRole('option', { name: '网约车', exact: true }).click()
    }
    const search = dialog.getByRole('textbox', { name: '搜索行程单', exact: true })
    const checkbox = dialog.getByRole('checkbox', { name, exact: true })
    await showItineraries()
    await search.fill('合成响应式')
    await dialog.getByTestId('proof-material-list').locator('label').filter({ hasText: name }).click()
    for (const width of [690, 320, viewport.width]) {
      await page.setViewportSize({ ...viewport, width })
      const tabbed = mobile || width <= 690
      if (tabbed) await dialog.getByRole('tab', { name: '费用明细', exact: true }).waitFor()
      else await dialog.getByRole('region', { name: '费用明细', exact: true }).waitFor()
      assert.equal(await search.inputValue(), '合成响应式')
      assert(await checkbox.isChecked())
    }
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await showItineraries()
    assert.equal(await search.inputValue(), '')
    assert.equal(await checkbox.isChecked(), false)
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
  } finally {
    const latest = await data(await context.request.get(draft.path))
    await data(await context.request.delete(`${draft.path}/files/${file.id}?expectedRevision=${latest.revision}`, { headers }))
    await page.setViewportSize(viewport)
    await page.goto(route)
  }
  console.log(`PASS ${currentCase}`)
}

async function previewMaterials(page, mobile, kind, png) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-${kind}-preview`
  await openKind(page, kind, mobile)
  await page.evaluate(() => {
    const active = new Set()
    const create = URL.createObjectURL.bind(URL)
    const revoke = URL.revokeObjectURL.bind(URL)
    window.smokePreviewUrls = active
    URL.createObjectURL = blob => { const url = create(blob); active.add(url); return url }
    URL.revokeObjectURL = url => { active.delete(url); revoke(url) }
  })
  let pageRequests = 0
  let failSecondPage = true
  const routePattern = '**/files/*/preview/pages/*'
  await page.route(routePattern, localRoute(new URL(page.url()).origin, async route => {
    const pageNumber = Number(new URL(route.request().url()).pathname.split('/').at(-1))
    pageRequests++
    // Inject bounded failures and synthetic pages; this smoke needs no OCR renderer/model.
    if (pageRequests === 1 || (pageNumber === 2 && failSecondPage)) {
      if (pageNumber === 2) failSecondPage = false
      return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({
        error: { code: pageRequests === 1 ? 'PDF_PREVIEW_RESOURCE_LIMIT' : 'SYNTHETIC_PAGE_UNAVAILABLE',
          message: '合成页面暂时无法读取' },
      }) })
    }
    await route.fulfill({ status: 200, contentType: 'image/png', body: png,
      headers: { 'x-pdf-page-number': String(pageNumber), 'x-pdf-page-count': '2' } })
  }))
  try {
    const source = page.locator('.material-preview:visible').filter({ hasText: '合成票据.pdf' }).first()
    await source.click()
    const dialog = page.getByRole('dialog', { name: '票据预览：合成票据.pdf' })
    const client = dialog.getByTestId('client-pdf-preview')
    await client.getByText('第 1 / 2 页').waitFor()
    const viewport = page.viewportSize()
    for (const width of mobile ? [viewport.width, 320] : [viewport.width]) {
      await page.setViewportSize({ width, height: viewport.height })
      const canvas = client.locator('canvas')
      const surface = client.locator('.client-pdf-preview__surface[aria-busy="false"]')
      await surface.waitFor()
      await page.waitForFunction(() => {
        const el = document.querySelector('.client-pdf-preview__surface canvas')
        return el?.parentElement && Math.abs(parseFloat(el.style.width) - (el.parentElement.clientWidth - 24)) <= 1
      })
      const initial = await canvas.evaluate(el => {
        const rect = el.getBoundingClientRect()
        assertCanvasRatio(rect, el)
        return rect.width
        function assertCanvasRatio(box, bitmap) {
          if (Math.abs(box.height - box.width * bitmap.height / bitmap.width) > 2) throw new Error('PDF aspect ratio is distorted')
        }
      })
      await client.getByRole('button', { name: '放大票据' }).click()
      await client.getByText('125%', { exact: true }).waitFor()
      await surface.waitFor()
      assert(Math.abs((await canvas.boundingBox()).width - initial * 1.25) < 2)
      await client.getByRole('button', { name: '恢复 100%', exact: true }).click()
      await surface.waitFor()
    }
    await page.setViewportSize(viewport)
    if (kind === 'travel') {
      await client.locator('.client-pdf-preview__surface[aria-busy="false"]').waitFor()
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      await page.evaluate(() => {
        const getContext = HTMLCanvasElement.prototype.getContext
        HTMLCanvasElement.prototype.getContext = function (...args) {
          if (args[0] === '2d' && !this.isConnected) {
            HTMLCanvasElement.prototype.getContext = getContext
            return null
          }
          return getContext.apply(this, args)
        }
      })
      await client.getByRole('button', { name: '下一页', exact: true }).click()
      await client.getByText('无法显示请求的 PDF 页面，当前页面已保留', { exact: true }).waitFor()
      await client.getByText('第 1 / 2 页', { exact: true }).waitFor()
      await client.getByRole('button', { name: '重试预览', exact: true }).click()
    } else {
      await client.getByRole('button', { name: '下一页', exact: true }).click()
    }
    await client.getByText('第 2 / 2 页').waitFor()
    assert.equal(await dialog.locator('iframe').count(), 0)
    await dialog.getByRole('button', { name: '用图片预览' }).click()
    await dialog.getByTestId('pdf-preview-page-status').getByText('第 1 / 2 页').waitFor()
    await dialog.getByRole('button', { name: '放大票据', exact: true }).click()
    await dialog.getByText('125%', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '下一页', exact: true }).click()
    await dialog.getByRole('button', { name: '重试预览' }).waitFor()
    await dialog.getByTestId('receipt-preview-page').waitFor()
    await dialog.getByTestId('pdf-preview-page-status').getByText('第 1 / 2 页').waitFor()
    await dialog.getByText('125%', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '重试预览' }).click()
    await dialog.getByTestId('pdf-preview-page-status').getByText('第 2 / 2 页').waitFor()
    await dialog.getByText('125%', { exact: true }).waitFor()
    assert.equal(pageRequests, 4)
    await dialog.getByRole('button', { name: '用 PDF 预览' }).click()
    await client.locator('.client-pdf-preview__surface[aria-busy="false"] canvas').waitFor()
    await dialog.locator('.el-dialog__headerbtn').click()
    await source.dispatchEvent('click')
    await dialog.waitFor()
    await delay(400)
    assert(await dialog.isVisible())
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    const contents = '**/files/*/content'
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
    await page.locator('.material-preview:visible').filter({ hasText: '合成凭据.png' }).first().click()
    const imageDialog = page.getByRole('dialog', { name: '票据预览：合成凭据.png' })
    const previewError = imageDialog.locator('.receipt-preview-error')
    await previewError.getByText('票据读取超时', { exact: true }).waitFor()
    await previewError.getByRole('button', { name: '复制请求编号' }).waitFor()
    assert.match(await previewError.locator('.request-reference').innerText(), /synthetic-preview-smoke/)
    assert.equal(await imageDialog.locator('.receipt-preview-surface').count(), 0)
    await previewError.getByRole('button', { name: '重试预览' }).click()
    const image = imageDialog.getByTestId('receipt-preview-page')
    await image.waitFor()
    assert.equal(await previewError.count(), 0)
    await image.evaluate(element => element.decode())
    const initialWidth = (await image.boundingBox()).width
    for (const [action, percentage] of [['缩小票据', 75], ['放大票据', 100], ['放大票据', 125]]) {
      await imageDialog.getByRole('button', { name: action, exact: true }).click()
      await imageDialog.getByText(`${percentage}%`, { exact: true }).waitFor()
      const width = (await image.boundingBox()).width
      assert(Math.abs(width - initialWidth * percentage / 100) < 2, `${percentage}% rendered at ${width}px from ${initialWidth}px`)
    }
    await imageDialog.getByRole('button', { name: '关闭', exact: true }).click()
    await imageDialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => window.smokePreviewUrls.size === 0)
  } finally { await page.unroute(routePattern) }
  console.log(`PASS ${currentCase}`)
}

async function focusUploadIssue(page, mobile, png) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-upload-issue-focus`
  const files = '**/api/reimbursements/drafts/*/files*'
  let pending = false
  await page.route(files, localRoute(new URL(page.url()).origin, async route => {
    if (!new URL(route.request().url()).pathname.endsWith('/files')) return route.fallback()
    if (route.request().method() === 'POST') {
      pending = true
      return route.fulfill({ status: 504, json: {
        error: { code: 'SYNTHETIC_TIMEOUT', message: '材料上传超时，请重试' },
        requestId: 'synthetic-upload-timeout',
      } })
    }
    if (!pending) return route.fallback()
    const response = await route.fetch()
    const payload = await response.json()
    payload.data.pendingUploads = [{ id: 'synthetic-pending', name: '合成未完成文件.png', status: 'WRITING' }]
    return route.fulfill({ response, json: payload })
  }))
  try {
    await page.goto(mobile ? '/m' : '/')
    await openKind(page, 'travel', mobile)
    const upload = page.getByRole('button', { name: '上传报销材料', exact: true })
    await upload.focus()
    await page.keyboard.press('Tab')
    assert(await page.evaluate(() => !document.activeElement?.matches('input[type="file"]')))
    const chooser = page.waitForEvent('filechooser')
    await upload.click()
    await (await chooser).setFiles({ name: '合成失败文件.png', mimeType: 'image/png', buffer: png })
    const batch = page.getByTestId('batch-progress')
    const waiting = page.locator('[data-pending-uploads]')
    const retry = batch.getByRole('button', { name: '重试上传', exact: true })
    await retry.waitFor()
    await assertTextContrast(batch.locator('.request-reference'), 'rgb(146, 149, 155)')
    const retryBox = await retry.boundingBox()
    const removeBox = await batch.getByRole('button', { name: '移除', exact: true }).boundingBox()
    assert(retryBox && removeBox)
    assert.deepEqual([retryBox.width, retryBox.height], [removeBox.width, removeBox.height])
    await waiting.waitFor()
    const checklist = page.getByTestId('material-checklist')
    for (const [action, target] of [['去处理失败文件', batch], ['去查看上传进度', waiting]]) {
      if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /核对提交/ }).click()
      await checklist.getByRole('button', { name: action, exact: true }).click()
      assert(await target.evaluate(element => element === document.activeElement), action)
    }
    pending = false
    const options = '**/api/oa/reimbursements/options?*'
    await page.clock.install()
    await page.clock.fastForward(31_000)
    await page.route(options, localRoute(new URL(page.url()).origin, route => route.fulfill({
      status: 409,
      json: { error: { code: 'OA_TEMPLATE_SCHEMA_CHANGED', message: '合成 OA 模板字段变化' } },
    })), { times: 1 })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    const settings = page.getByRole('button', { name: '前往系统设置确认表单', exact: true })
    await settings.waitFor()
    assert(await retry.isDisabled())
    const confirmation = page.locator('.el-message-box:visible')
    await settings.click()
    await confirmation.getByText(/舍弃本页未上传成功的文件/).waitFor()
    await confirmation.getByRole('button', { name: '保留本页', exact: true }).click()
    await confirmation.waitFor({ state: 'hidden' })
    assert.equal(new URL(page.url()).pathname, mobile ? '/m' : '/')
    await batch.getByText('合成失败文件.png', { exact: true }).waitFor()
    await settings.click()
    await confirmation.getByRole('button', { name: '舍弃本页修改并前往设置', exact: true }).click()
    await page.waitForURL(mobile ? '/m/settings#oa-template-catalog' : '/admin/settings#oa-template-catalog')
  } finally {
    await page.unroute(files)
    await page.goto(mobile ? '/m' : '/')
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
      if (await section.getByRole('switch').getAttribute('aria-checked') !== 'true') {
        await section.locator('.el-switch:visible').click()
      }
      await section.locator('.approval-category-filter input:not(:disabled)').waitFor()
    }
    const choose = async name => {
      await section.locator('.approval-category-filter .el-select:visible').click()
      assert.equal(await page.getByRole('option', { name: '全部审批单', exact: true }).count(), 0)
      await page.getByRole('option', { name, exact: true }).click()
      await section.getByTestId('general-approval-query-complete').waitFor()
    }
    const save = async row => {
      const response = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().includes('/general-approvals'))
      await row.locator('.el-checkbox:visible').click()
      assert((await response).ok())
    }
    await expand()
    await section.getByText('请选择审批类别', { exact: true }).waitFor()
    assert.equal(reads.length, 1)
    assert.equal(reads[0].code, null)
    assert.deepEqual((await reads[0].data).items, [])
    await choose('合成采购申请')
    const purchaseReads = reads.slice(1)
    assert(purchaseReads.length >= 2, 'The browser must follow the signed continuation automatically')
    assert.equal(new Set(purchaseReads.map(read => read.code)).size, 1)
    assert(purchaseReads.every(read => read.code))
    const items = (await Promise.all(purchaseReads.map(read => read.data))).flatMap(read => read.items)
    assert.equal(new Set(items.map(item => item.processInstanceId)).size, 121)
    assert(items.some(item => item.status === 'RUNNING'))
    assert(items.some(item => item.status === 'TERMINATED'))
    assert(items.some(item => item.result === 'refuse'))
    const contrasts = await section.locator('.approval-row-status').evaluateAll(statuses => {
      const luminance = (color) => {
        const [red, green, blue] = color.match(/[\d.]+/g).slice(0, 3).map(component => {
          const value = Number(component) / 255
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
        })
        return red * 0.2126 + green * 0.7152 + blue * 0.0722
      }
      const selectedBackground = getComputedStyle(statuses[0]).getPropertyValue('--el-color-primary-light-9').trim()
      const normalized = document.createElement('span')
      normalized.style.color = selectedBackground
      statuses[0].append(normalized)
      const backgrounds = ['rgb(255, 255, 255)', getComputedStyle(normalized).color]
      normalized.remove()
      return statuses.flatMap(status => backgrounds.map(background => ({
        label: status.textContent,
        ratio: (luminance(background) + 0.05) / (luminance(getComputedStyle(status).color) + 0.05),
      })))
    })
    assert(contrasts.length > 0)
    assert.deepEqual(contrasts.filter(({ ratio }) => ratio < 4.5), [])
    const beforeKeyword = reads.length
    if (mobile) await section.getByRole('button', { name: '筛选审批', exact: true }).click()
    await section.getByText(/默认最近 30 天，单次最多 30 天/).waitFor()
    const keyword = section.getByLabel('搜索本人审批', { exact: true })
    await keyword.fill('synthetic-search-042')
    await keyword.press('Enter')
    assert.equal(await section.locator('.travel-approval-row').count(), 1)
    assert.equal(reads.length, beforeKeyword)
    await keyword.fill('')
    const beforeRefresh = reads.length
    const firstTitle = await section.locator('.travel-approval-row strong').first().innerText()
    refreshFailure = { reasons: ['detail', 'timeout'], requestId: 'synthetic-refresh-timeout' }
    await section.getByRole('button', { name: '刷新审批', exact: true }).click()
    await section.getByText(/请求编号 synthetic-refresh-timeout/).waitFor()
    assert(await section.getByText(firstTitle, { exact: true }).isVisible())
    assert.equal(reads[beforeRefresh].refresh, 'true')
    await section.getByRole('button', { name: '重试查询', exact: true }).click()
    await section.getByTestId('general-approval-query-complete').waitFor()
    assert.equal(reads[beforeRefresh + 1].refresh, null)
    assert(await section.getByText(firstTitle, { exact: true }).isVisible())

    const approvalReads = async () => {
      const response = await page.request.get('/__browser_smoke__')
      assert(response.ok())
      return (await response.json()).approvalReads
    }
    const beforeDetailFailure = await approvalReads()
    failApprovalDetail = true
    await section.getByRole('button', { name: '刷新审批', exact: true }).click()
    await section.getByText(/请求编号 synthetic-browser-detail-timeout/).waitFor()
    assert(await section.getByText(firstTitle, { exact: true }).isVisible())
    const afterDetailFailure = await approvalReads()
    assert.equal(afterDetailFailure.lists - beforeDetailFailure.lists, 7)
    assert.equal(afterDetailFailure.details - beforeDetailFailure.details, 122)
    await section.getByRole('button', { name: '重试查询', exact: true }).click()
    await section.getByTestId('general-approval-query-complete').waitFor()
    await section.getByTestId('general-approval-reused').waitFor()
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
    await section.getByRole('button', { name: '刷新审批', exact: true }).click()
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
    await section.getByRole('button', { name: '刷新审批', exact: true }).click()
    await section.getByTestId('general-approval-query-complete').waitFor()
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
    await save(restored)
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
  if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /关联审批/ }).click()
  const section = page.getByTestId('travel-approval-section')
  if (mobile) await section.getByRole('button', { name: '筛选审批', exact: true }).click()
  await section.getByText(/默认最近 30 天，单次最多 30 天/).waitFor()
  const refresh = section.getByRole('button', { name: '刷新审批', exact: true })
  await refresh.waitFor()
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
    await assertTextContrast(
      section.locator('.travel-approval-row.is-selected .approval-business-id'), 'rgb(140, 141, 148)',
    )
    assert.equal(calls.length, 0)
    const response = page.waitForResponse(result => isTravelQuery(result.request()))
    await refresh.click()
    const queryResult = await response
    assert.equal(queryResult.ok(), true)
    const { data: { queryWindow } } = await queryResult.json()
    assert.equal((Date.parse(queryWindow.to) - Date.parse(queryWindow.from)) / 86_400_000, 29)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].searchParams.has('q'), false)
    assert.equal(await keyword.inputValue(), '没有匹配的合成关键词')
    await keyword.fill('')
    await assertTextContrast(section.locator('.approval-unavailable-reason')
      .filter({ hasText: '所属公司与已选审批不同' }).first(), 'rgb(102, 112, 133)', 4.5)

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
    assert.match(await dayCell(calendars.last(), firstDisallowed).getAttribute('class'), /\bdisabled\b/)
    assert(!String(await dayCell(calendars.last(), lastAllowed).getAttribute('class')).includes('disabled'))
    await keyword.click()
    await popper.waitFor({ state: 'hidden' })
    assert.deepEqual(await dates.evaluateAll(inputs => inputs.map(input => input.value)), [queryWindow.from, queryWindow.to])
    assert.equal(calls.length, 1)

    await openCalendar()
    await dayCell(calendars.last(), lastAllowed).click()
    await popper.waitFor({ state: 'hidden' })
    assert.equal(calls.length, 1)
    const customResponse = page.waitForResponse(result => isTravelQuery(result.request()))
    await section.getByRole('button', { name: '查询审批', exact: true }).click()
    assert((await customResponse).ok())
    assert.equal(calls[1].searchParams.get('from'), first.toISOString().slice(0, 10))
    assert.equal(calls[1].searchParams.get('to'), lastAllowed.toISOString().slice(0, 10))

    await picker.hover()
    await picker.locator('.el-range__close-icon').click()
    assert.deepEqual(await dates.evaluateAll(inputs => inputs.map(input => input.value)), [queryWindow.from, queryWindow.to])
    assert.equal(calls.length, 2)
  } finally {
    page.off('request', onRequest)
    await page.unroute(browse, routeUnavailable)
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

async function stableReimbursementHeader(page, mobile) {
  currentCase = `reimbursement-header-stability-${page.viewportSize().width}`
  const readiness = '**/api/ready'
  let releaseCheck
  const holdCheck = new Promise(resolve => { releaseCheck = resolve })
  let checks = 0
  const readinessRoute = localRoute(new URL(page.url()).origin, async route => {
    if (++checks > 1) return route.continue()
    await holdCheck
    return route.fulfill({ status: 503, json: {
      success: false, error: { code: 'SERVICE_UNAVAILABLE', message: '合成服务未就绪' },
    } })
  })
  await page.route(readiness, readinessRoute)
  try {
    await page.goto(mobile ? '/m' : '/')
    await page.getByText('正在连接服务…', { exact: true }).waitFor()
    const actions = page.locator('.hero-links').filter({ hasText: '系统设置' })
    await actions.getByRole('button', { name: '报销记录', exact: true }).waitFor()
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
    const retry = page.getByRole('button', { name: '重新检查服务', exact: true })
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    assert.equal(checks, 2)
    await assertStable('ready')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  } finally {
    releaseCheck()
    await page.unroute(readiness, readinessRoute)
  }
  console.log(`PASS ${currentCase}`)
}

async function settingsNavigation(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-settings-navigation`
  const origin = new URL(page.url()).origin
  const settings = mobile ? '/m/settings' : '/admin/settings'
  const reimbursement = mobile ? '/m' : '/'
  const calendarPath = '**/api/admin/attendance-calendars'
  let releaseRead, observeRead
  const held = new Promise(resolve => { releaseRead = resolve })
  const observed = new Promise(resolve => { observeRead = resolve })
  await page.route(calendarPath, localRoute(origin, async route => {
    observeRead()
    await held
    await route.continue().catch(() => {})
  }))
  const back = page.getByRole('link', { name: '返回报销单', exact: true })
  if (!mobile) {
    const original = page.viewportSize()
    try {
      await page.setViewportSize({ width: 320, height: 480 })
      await page.goto(settings + '#approval-diagnostics')
      await page.waitForFunction(() => window.scrollY > 200)
      const panel = await page.locator('.settings-navigation-panel').boundingBox()
      assert(panel && panel.y >= 0 && panel.y + panel.height < 85)
      await back.click()
      await page.waitForURL(origin + reimbursement)
    } finally { await page.setViewportSize(original) }
  }
  try {
    await page.goto(settings)
    await observed
    await back.click()
    await page.waitForURL(origin + reimbursement)
  } finally {
    releaseRead()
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
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await templateError.getByRole('button', { name: '复制请求编号' }).click()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'browser-template-timeout')
  await inspect.click()
  await generalTemplate.getByText(/已核对字段/).waitFor()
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
  await note.fill('合成核对说明')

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
  currentCase = mobile ? 'mobile-attendance-sync-controls' : 'desktop-attendance-sync-controls'
  const origin = new URL(page.url()).origin
  const path = '**/api/admin/attendance-calendars/sync'
  let reads = 0
  let checks = 0
  await page.route(path, localRoute(origin, route => {
    if (route.request().method() === 'POST') {
      const { year } = route.request().postDataJSON()
      const failed = checks++ === 0
      const attempt = failed ? {
        year, outcome: 'failed', errorCode: 'CALENDAR_SYNC_STORAGE',
        message: '保存节假日安排失败，可稍后重试或手动录入。', requestId: 'browser-calendar-storage',
      } : { year, outcome: 'deferred' }
      return route.fulfill({ status: failed ? 200 : 202, json: { data: {
        enabled: false, startMonth: 11, intervalDays: 5, source: 'holiday_cn', attempt,
        items: [{ year, status: 'running', lastAttemptAt: null, nextAttemptAt: null, completedAt: null, errorCode: '', message: '' }],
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
  const originalViewport = page.viewportSize()
  if (mobile) await page.setViewportSize({ width: 320, height: originalViewport.height })
  try {
    await page.goto((mobile ? '/m/settings' : '/admin/settings') + '#attendance-calendar')
    const calendar = page.getByTestId('attendance-calendar-settings')
    const refresh = calendar.getByRole('button', { name: '刷新状态', exact: true })
    await calendar.getByText('读取失败', { exact: true }).waitFor()
    await calendar.getByText('browser-calendar-timeout', { exact: true }).waitFor()
    await assertTextContrast(calendar.locator('.request-reference'), 'rgb(140, 141, 148)')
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
    const current = Number(await year.inputValue())
    const alternate = current % 10 === 9 ? current - 1 : current + 1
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
    assert.equal(await year.inputValue(), String(alternate))
    await getYear.click()
    await calendar.getByText('保存节假日安排失败，可稍后重试或手动录入。', { exact: true }).waitFor()
    await calendar.getByText('browser-calendar-storage', { exact: true }).waitFor()
    await calendar.getByText('获取任务尚未结束', { exact: true }).waitFor()
    await getYear.click()
    await calendar.getByText(`${alternate} 年获取尚未完成，请稍后刷新状态。`, { exact: true }).waitFor()
    assert.equal(checks, 2)
  } finally {
    await page.unroute(path)
    await page.setViewportSize(originalViewport)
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
  const failure = (status, code, message, requestId) => ({ status, json: { error: { code, message }, requestId } })
  let saves = 0
  let failInitialRead = true
  let failReload = false
  await page.route(path, localRoute(origin, route => {
    if (route.request().method() === 'PUT') {
      saves += 1
      return saves === 1
        ? route.fulfill(failure(504, 'SYNTHETIC_TIMEOUT', '合成设置保存超时', 'settings-save-timeout'))
        : route.fulfill(failure(409, 'SETTINGS_REVISION_CONFLICT', '合成设置版本冲突', 'settings-save-conflict'))
    }
    if (failInitialRead) {
      failInitialRead = false
      return route.fulfill(failure(503, 'SYNTHETIC_TIMEOUT', '合成系统设置读取失败', 'settings-initial-timeout'))
    }
    if (failReload) {
      failReload = false
      return route.fulfill(failure(504, 'SYNTHETIC_TIMEOUT', '合成冲突重新加载失败', 'settings-reload-timeout'))
    }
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
    await assertTextContrast(reference)
    await reference.getByRole('button', { name: '复制请求编号' }).click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), id)
  }
  try {
    await page.goto(settings)
    const initial = page.getByTestId('settings-load-error')
    await initial.getByText('合成系统设置读取失败', { exact: true }).waitFor()
    assert.equal(await page.getByText('合成系统设置读取失败', { exact: true }).count(), 1)
    await copy(initial, 'settings-initial-timeout')
    await initial.getByRole('button', { name: '重新加载设置', exact: true }).click()
    await initial.waitFor({ state: 'hidden' })
    const app = page.locator('#app-display')
    const title = app.getByRole('textbox', { name: '页面标题', exact: true })
    const save = app.getByRole('button', { name: '保存应用显示', exact: true })
    await title.waitFor()
    const original = await title.inputValue()
    await title.fill('合成未保存标题')
    await save.click()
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
    }
    const reload = conflict.getByRole('button', { name: '重新加载设置', exact: true })
    const confirmation = page.getByRole('dialog', { name: '重新加载设置', exact: true })
    await reload.click()
    await confirmation.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(await title.inputValue(), '合成未保存标题')
    failReload = true
    await reload.click()
    await confirmation.getByRole('button', { name: '重新加载', exact: true }).click()
    await copy(conflict, 'settings-reload-timeout')
    assert.equal(await page.getByText('合成冲突重新加载失败', { exact: true }).count(), 1)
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
    await page.unroute(path)
    await page.unroute(recoveryPath)
  }
  await page.goto(mobile ? '/m' : '/')
  console.log(`PASS ${currentCase}`)
}

async function assertStableLogRefresh(page, card, list, endpoint) {
  const button = card.getByRole('button', { name: '刷新列表', exact: true })
  await button.scrollIntoViewIfNeeded()
  const originalY = await page.evaluate(() => window.scrollY)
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
    await button.click()
    await requestStarted
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert(await list.isVisible(), 'Current rows remain visible during refresh')
    assert(Math.abs(await page.evaluate(() => window.scrollY) - originalY) <= 2)
  } finally {
    release()
    if (started) await routeFinished
    await page.unroute(path, handler)
  }
  await card.locator('.diagnostic-browser__refresh.is-loading:visible').waitFor({ state: 'hidden' })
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
  await assertStableLogRefresh(page, card, requestList, 'list')
  await assertTextContrast(record.getByRole('button', { name: '查看时间线' }), 'rgb(22, 106, 219)', 4.5)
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
  await inspect.scrollIntoViewIfNeeded()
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
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await card.getByRole('button', { name: '复制排查摘要' }).click()
  await card.getByRole('button', { name: '复制排查摘要' }).and(card.locator('[title="已复制排查摘要"]')).waitFor()
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /审批查询未完成 · HTTP 200/u)
  await record.getByRole('button', { name: '收起时间线' }).click()
  const newerRow = requestList.locator(`[data-request-id="${newerId}"]`)
  await newerRow.getByRole('button', { name: '查看时间线' }).click()
  await newerRow.getByText('错误码 VALIDATION_ERROR', { exact: true }).waitFor()
  await inspect.scrollIntoViewIfNeeded()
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
  await requestList.locator(`[data-request-id="${successId}"]`).getByText(/成功/u).waitFor()
  const employeeFilter = card.getByRole('group', { name: '员工筛选', exact: true })
  const openEmployeePicker = employeeFilter.getByRole('button', { name: '选择员工', exact: true })
  await openEmployeePicker.click()
  const employeePicker = page.getByRole('dialog', { name: '选择员工', exact: true })
  await employeePicker.getByRole('textbox', { name: '员工姓名或 userId' }).fill('mock-user')
  const employeeLookup = page.waitForResponse(response =>
    response.url().endsWith('/api/admin/diagnostics/request-logs/employees'))
  await employeePicker.getByRole('button', { name: '搜索', exact: true }).click()
  assert.equal((await employeeLookup).status(), 200)
  const filtered = page.waitForResponse(response =>
    response.url().endsWith('/api/admin/diagnostics/request-logs/list')
      && response.request().postDataJSON()?.employeeId === 'mock-user')
  await employeePicker.getByRole('button', { name: /mock-user/u }).click()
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
  await page.getByRole('option', { name: '最近 1 小时', exact: true }).click()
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
  await assertTextContrast(timeline.locator('time').first(), 'rgb(102, 112, 133)', 4.5)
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
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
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
  if (await section.getByRole('switch').getAttribute('aria-checked') !== 'true') {
    await section.locator('.el-switch:visible').click()
  }
  const path = '**/api/oa/general-approvals?*'
  const label = '合成项目核对信息'
  const longValue = '合成审批AR20261130'.repeat(12)
  await page.route(path, localRoute(new URL(page.url()).origin, async route => {
    const response = await route.fetch()
    const envelope = await response.json()
    const item = envelope.data?.items?.[0]
    if (item) {
      item.summaryFields = [{ label, value: longValue }]
      item.businessId = longValue
    }
    return route.fulfill({ response, json: envelope })
  }))
  try {
    await section.locator('.approval-category-filter .el-select:visible').click()
    await page.getByRole('option', { name: '合成采购申请', exact: true }).click()
    const field = section.getByTestId('approval-summary-fields').locator('small').filter({ hasText: label }).first()
    await field.waitFor()
    assert((await field.textContent()).includes(longValue))
    await assertTextContrast(field, 'rgb(102, 112, 133)', 4.5)
    assert(await field.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && getComputedStyle(el).whiteSpace !== 'nowrap'))
    const number = section.locator('.travel-approval-row:not(.is-selected) .approval-business-id')
      .filter({ hasText: longValue }).first()
    await assertTextContrast(number, 'rgb(146, 149, 155)')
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
    await page.getByRole('menuitem').filter({ hasText: '合成原票费用' }).waitFor()
    assert.equal(await page.getByRole('menuitem').filter({ hasText: '合成打印耗材' }).count(), 0)
    await page.keyboard.press('Escape')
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
    assert(Math.abs(iconBox.y + iconBox.height / 2 - titleBox.y - titleBox.height / 2) <= 2)
    if (mobile) assert(buttonBox.y >= titleBox.y + titleBox.height)
    else assert(Math.abs(buttonBox.y + buttonBox.height / 2 - iconBox.y - iconBox.height / 2) <= 2)
    assert(buttonBox.x + buttonBox.width <= page.viewportSize().width)
    await button.click()
  }
  try {
    await page.goto(mobile ? '/m' : '/')
    await notice.getByText('读取提交记录超时', { exact: true }).waitFor()
    await assertTextContrast(notice.locator('.request-reference'), 'rgb(139, 140, 147)')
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
      await assertTextContrast(reference, 'rgb(140, 141, 148)')
    }
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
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

async function templateExclusions(page, context, mobile, fixture, csrfToken) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-template-exclusions`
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
    const saved = page.waitForResponse(r => r.request().method() === 'PUT'
      && new URL(r.url()).pathname === policyPath)
    await dialog.getByTestId('save-template-exclusions').click()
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
    if (await section.getByRole('switch').getAttribute('aria-checked') !== 'true') {
      await section.locator('.el-switch:visible').click()
    }
    await section.getByTestId('general-approval-policy-help').waitFor()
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

async function associatePaymentProof(page, context, mobile, kind, draft, csrfToken) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-${kind}-proof-association`
  await openKind(page, kind, mobile)
  const before = await data(await context.request.get(draft.path))
  const filesBefore = await data(await context.request.get(`${draft.path}/files`))
  assert.deepEqual(before.input.items[0].paymentProofFileIds ?? [], [])
  const open = async () => {
    await page.getByRole('button', { name: '关联付款凭证', exact: true }).first().click()
    const dialog = page.getByRole('dialog', { name: '关联付款凭证', exact: true })
    await dialog.waitFor()
    return dialog
  }
  const choose = async dialog => {
    const search = dialog.getByRole('textbox', { name: '搜索付款凭证' })
    await search.fill('未匹配的合成文件名')
    await assertTextContrast(dialog.getByText('未找到匹配的付款凭证', { exact: true }), 'rgb(102, 112, 133)', 4.5)
    await search.fill('合成付款')
    const proofRow = dialog.getByTestId('proof-material-list').locator('label').filter({ hasText: '合成付款凭证.png' })
    const checkbox = proofRow.getByRole('checkbox')
    assert.equal(await checkbox.isChecked(), false)
    await assertTextContrast(proofRow.locator('.proof-list-meta'), 'rgb(102, 112, 133)', 4.5)
    const opener = dialog.getByRole('button', { name: '预览 合成付款凭证.png', exact: true })
    await opener.focus()
    await opener.press('Enter')
    const preview = page.getByRole('dialog', { name: /票据预览.*合成付款凭证/ })
    await preview.waitFor()
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'hidden' })
    await page.waitForFunction(label => document.activeElement?.getAttribute('aria-label') === label,
      '预览 合成付款凭证.png')
    assert.equal(await checkbox.isChecked(), false)
    await proofRow.click()
    assert(await checkbox.isChecked())
    await assertTextContrast(proofRow.locator('.proof-list-meta'), 'rgb(102, 112, 133)', 4.5)
  }
  const cancel = async dialog => {
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    // Cover the autosave debounce window before asserting that cancellation wrote nothing.
    await delay(700)
  }
  const confirm = async dialog => {
    const saved = page.waitForResponse(response => response.request().method() === 'PUT'
      && new URL(response.url()).pathname === draft.path)
    void saved.catch(() => {})
    await dialog.getByRole('button', { name: '确认关联', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    assert((await saved).ok())
    await page.getByTestId('autosave-status').getByText('已保存', { exact: true }).waitFor()
  }

  let dialog = await open()
  await choose(dialog)
  await cancel(dialog)
  const canceled = await data(await context.request.get(draft.path))
  assert.deepEqual(canceled.input, before.input)
  assert.equal(canceled.revision, before.revision)

  dialog = await open()
  await choose(dialog)
  await confirm(dialog)
  const linked = await data(await context.request.get(draft.path))
  assert.deepEqual(linked.input.items[0].paymentProofFileIds, [draft.proofId])
  assert.deepEqual(linked.input.items[0].receiptAttachmentFileIds, before.input.items[0].receiptAttachmentFileIds)

  await page.reload()
  await openKind(page, kind, mobile)
  dialog = await open()
  const proofRow = dialog.getByTestId('proof-material-list').locator('label').filter({ hasText: '合成付款凭证.png' })
  assert(await proofRow.getByRole('checkbox').isChecked())
  await proofRow.click()
  await cancel(dialog)
  const removalCanceled = await data(await context.request.get(draft.path))
  assert.deepEqual(removalCanceled.input, linked.input)
  assert.equal(removalCanceled.revision, linked.revision)

  const headers = { 'X-CSRF-Token': csrfToken }
  await data(await context.request.put(draft.path, {
    headers, data: { expectedRevision: linked.revision, input: {
      ...linked.input, items: linked.input.items.map(item => ({ ...item, paymentProofFileIds: [draft.proofId] })),
    } },
  }))
  const filesPath = new URL(draft.path + '/files', page.url()).href
  const listFixture = localRoute(new URL(page.url()).origin, async route => {
    if (route.request().method() !== 'GET') return route.fallback()
    const response = await route.fetch()
    const payload = await response.json()
    const proof = payload.data.items.find(file => file.id === draft.proofId)
    payload.data.items.push(...Array.from({ length: 24 }, (_, i) => ({
      ...proof, id: 'synthetic-proof-' + i, name: `合成付款凭证 ${i + 2}.png`,
      paymentDetails: { date: '2026-11-24', amount: '127.50' },
      materialEdits: null,
    })))
    await route.fulfill({ response, json: payload })
  })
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
  await search.fill('127.50')
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="proof-material-list"] input[type=checkbox]').length === 24)
  await list.locator('label').last().click()
  const initialUrl = page.url()
  await search.press('Enter')
  assert.equal(page.url(), initialUrl)
  assert.equal(await search.inputValue(), '127.50')
  assert(await list.locator('label').last().getByRole('checkbox').isChecked())
  await cancel(dialog)
  const pendingProof = page.locator('.receipt-row--association').filter({ hasText: '合成付款凭证 25.png' })
  const recording = pendingProof.getByTestId('record-payment-expense')
  await recording.waitFor()
  const actions = pendingProof.locator('.receipt-actions')
  const labels = await actions.getByRole('button').allTextContents()
  assert.deepEqual(labels.map(label => label.trim()), ['根据此付款凭证录入费用', '关联费用', '编辑', '删除'])
  assert(await actions.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await page.unroute(filesPath, listFixture)
  const optional = page.locator(mobile ? '.expense-mobile-card:visible' : '.expense-table .el-table__row:visible')
    .filter({ hasText: '合成原票费用' })
  await optional.getByTestId('payment-proof-group').getByTestId('edit-reimbursement-material').click()
  const materialEditor = page.getByRole('dialog', { name: '编辑', exact: true })
  await materialEditor.getByRole('button', { name: '解除本笔关联', exact: true }).waitFor()
  const optionalUnlink = page.waitForResponse(response => response.request().method() === 'PUT'
    && new URL(response.url()).pathname === draft.path)
  void optionalUnlink.catch(() => {})
  await materialEditor.getByRole('button', { name: '解除本笔关联', exact: true }).click()
  assert((await optionalUnlink).ok())
  const optionalState = await data(await context.request.get(draft.path))
  assert.deepEqual(optionalState.input.items[0].paymentProofFileIds, [draft.proofId])
  assert.deepEqual(optionalState.input.items[1].paymentProofFileIds ?? [], [])
  await optional.getByRole('button', { name: '关联付款凭证', exact: true }).click()
  await dialog.waitFor()
  await choose(dialog)
  await confirm(dialog)
  assert.deepEqual((await data(await context.request.get(draft.path))).input.items[1].paymentProofFileIds, [draft.proofId])
  await page.setViewportSize(originalViewport)
  const edit = page.locator(mobile ? '.expense-mobile-card:visible' : '.expense-table .el-table__row:visible')
    .getByTestId('payment-proof-group').getByTestId('edit-reimbursement-material').first()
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
  if (!mobile && kind === 'travel') {
    await page.route(new URL(patchPath, page.url()).href, localRoute(new URL(page.url()).origin, async route => {
      assert.equal(route.request().method(), 'PATCH')
      assert((await route.fetch()).ok())
      await route.abort('failed')
    }), { times: 1 })
  }
  await materialEditor.getByRole('button', { name: '保存', exact: true }).click()
  await materialEditor.waitFor({ state: 'hidden' })
  const applied = await data(await context.request.get(`${draft.path}/files`))
  assert.deepEqual(applied.items.find(file => file.id === draft.proofId).materialEdits,
    { kind: 'payment_proof', amount: correctedAmount })
  await page.reload()
  await openKind(page, kind, mobile)
  await edit.focus()
  await edit.press('Enter')
  assert.equal(await proofAmount.inputValue(), correctedAmount)
  const unlinkSave = page.waitForResponse(response => response.request().method() === 'PUT'
    && new URL(response.url()).pathname === draft.path)
  void unlinkSave.catch(() => {})
  await materialEditor.getByRole('button', { name: '解除本笔关联', exact: true }).click()
  assert((await unlinkSave).ok())
  await page.waitForFunction(() => document.activeElement?.matches('.expense-item-card__description')
    && document.activeElement.textContent.includes('合成打印耗材'))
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
  await dialog.getByTestId('proof-picker-upload').click()
  const name = '本笔费用的合成付款凭证.png'
  await (await chooser).setFiles({ name, mimeType: 'image/png', buffer: Buffer.from(image, 'base64') })
  const failure = dialog.locator('.association-upload-status').filter({ hasText: '文件检查超时' })
  await failure.getByRole('button', { name: '复制请求编号' }).click()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'browser-proof-timeout')
  assert.match(await failure.getByRole('button', { name: '移除', exact: true }).getAttribute('class'), /is-plain/)
  let committedFileId
  await page.route(`${filesPath}?*`, localRoute(new URL(page.url()).origin, async route => {
    if (route.request().method() !== 'POST') return route.fallback()
    const uploaded = await data(await route.fetch())
    committedFileId = uploaded.file.id
    return route.abort('failed')
  }), { times: 1 })
  await failure.getByRole('button', { name: '重试上传', exact: true }).click()
  const newRow = dialog.getByTestId('proof-material-list').locator('label').filter({ hasText: name })
  await newRow.waitFor()
  assert(await newRow.getByRole('checkbox').isChecked())
  await cancel(dialog)
  const afterCanceledUpload = await data(await context.request.get(draft.path))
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
  await confirm(dialog)
  const unlinkedUpload = await data(await context.request.get(draft.path))
  assert.deepEqual(unlinkedUpload.input.items[0].paymentProofFileIds, [proof.id])
  assert((await data(await context.request.get(`${draft.path}/files`))).items.some(file => file.id === proof.id))
  await data(await context.request.delete(`${draft.path}/files/${proof.id}?expectedRevision=${unlinkedUpload.revision}`, {
    headers: { 'X-CSRF-Token': csrfToken },
  }))
  await page.reload()
  console.log(`PASS ${currentCase}`)
}

async function saveBeforeLeaving(page, context, mobile, kind, draft) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-${kind}-save-navigation`
  await openKind(page, kind, mobile)
  const edit = async () => {
    if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /费用材料/ }).click()
    const rows = page.locator(mobile ? '.expense-mobile-card:visible' : '.expense-table .el-table__row:visible')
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

async function run() {
  const { origin, date } = await originWhenReady()
  const executablePath = process.env.BROWSER_SMOKE_EXECUTABLE_PATH
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  const bootstrap = await browser.newContext({ baseURL: origin })
  let fixture
  try { fixture = await seed(bootstrap, date) } finally { await bootstrap.close() }
  for (const mobile of [false, true]) {
    const context = await browser.newContext({ baseURL: origin, serviceWorkers: 'block',
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1100 } })
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      if (!['http:', 'https:'].includes(url.protocol)) return route.continue()
      if (url.origin === origin) return route.continue()
      unexpectedNetwork.push(url.hostname)
      return route.abort('blockedbyclient')
    })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    try {
      const session = await data(await context.request.post('/api/auth/mock'))
      await unknownRoute(page, mobile)
      await stableReimbursementHeader(page, mobile)
      for (const kind of ['travel', 'general']) await previewMaterials(page, mobile, kind, fixture.png)
      await reviewSourceReceipt(page, mobile)
      await resizeItineraryEditor(page, context, mobile, fixture.drafts.travel, session.csrfToken, fixture.png)
      await approvalSelection(page, mobile)
      if (!mobile) await travelApprovalClickKeepsScroll(page)
      await travelApprovalFiltering(page, mobile)
      await settingsNavigation(page, mobile)
      await settingsReloadPosition(page, mobile)
      await loadVisibleRequestRecords(page, mobile)
      await settingsErrors(page, mobile)
      await requestDiagnostics(page, context, mobile, session.csrfToken)
      await switchFromLongTimeline(page, mobile)
      await openTimelineNeighborWhileLoading(page, mobile)
      await attendanceSyncControls(page, mobile)
      await departmentPickerLayout(page, mobile)
      await templateExclusions(page, context, mobile, fixture, session.csrfToken)
      for (const kind of ['travel', 'general']) {
        await associatePaymentProof(page, context, mobile, kind, fixture.drafts[kind], session.csrfToken)
        await saveBeforeLeaving(page, context, mobile, kind, fixture.drafts[kind])
      }
      await focusUploadIssue(page, mobile, fixture.png)
      await longApprovalSummary(page, mobile)
      await paymentProofCap(page, context, mobile, fixture.drafts.travel)
      await submissionNotices(page, mobile, fixture.drafts.travel)
      if (mobile) {
        const narrow = await context.newPage()
        narrow.on('pageerror', error => errors.push(error.message))
        try {
          await narrow.setViewportSize({ width: 320, height: 844 })
          await unknownRoute(narrow, true)
          await stableReimbursementHeader(narrow, true)
          await settingsReloadPosition(narrow, true)
          await loadVisibleRequestRecords(narrow, true)
          await settingsErrors(narrow, true)
          await requestDiagnostics(narrow, context, true, session.csrfToken)
          await switchFromLongTimeline(narrow, true)
          await openTimelineNeighborWhileLoading(narrow, true)
          await departmentPickerLayout(narrow, true)
          await associatePaymentProof(narrow, context, true, 'travel', fixture.drafts.travel, session.csrfToken)
          await focusUploadIssue(narrow, true, fixture.png)
          await longApprovalSummary(narrow, true)
          await paymentProofCap(narrow, context, true, fixture.drafts.travel)
          await submissionNotices(narrow, true, fixture.drafts.travel)
          assert.equal(await narrow.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
        } finally { await narrow.close() }
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      assert.deepEqual(errors, [])
    } catch (error) {
      await page.screenshot({ path: join(root, `${currentCase}.private.png`), animations: 'disabled' }).catch(() => {})
      throw error
    } finally { await context.close() }
  }
  assert.deepEqual(unexpectedNetwork, [])
}

try {
  const interrupted = new Promise((_, reject) => {
    process.once('SIGINT', () => reject(new Error('Browser smoke interrupted')))
    process.once('SIGTERM', () => reject(new Error('Browser smoke terminated')))
    deadline = setTimeout(() => reject(new Error(`Browser smoke timed out during ${currentCase}`)), 300_000)
  })
  await Promise.race([run(), interrupted])
  succeeded = true
  console.log('PASS desktop/mobile browser smoke suite')
} catch (error) {
  log.write(`${error.stack}\n`)
  console.error(`FAIL ${currentCase}: ${error.message}\nPrivate artifacts: ${root}`)
  process.exitCode = 1
} finally {
  clearTimeout(deadline)
  await browser?.close().catch(() => {})
  await ownedServer.stop()
  await new Promise(resolve => log.end(resolve))
  if (succeeded) await rm(root, { recursive: true, force: true })
}
