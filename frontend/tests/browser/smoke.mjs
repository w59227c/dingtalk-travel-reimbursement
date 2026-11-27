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
  'run', '--frozen', '--extra', 'dev', 'python', 'tests/browser_smoke_server.py', '--root', root,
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
  await page.getByRole('button', { name: '核对票据', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '编辑费用明细', exact: true })
  const image = dialog.getByTestId('receipt-preview-page')
  await image.waitFor()
  assert(await image.evaluate(async element => {
    await element.decode()
    return element.naturalWidth > 0
  }))
  if (mobile) await dialog.getByRole('tab', { name: '费用明细' }).click()
  else await dialog.locator('.expense-review-splitter').waitFor()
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
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  assert.equal(await dialog.getByTestId('receipt-preview-page').count(), 0)
  assert.equal(await dialog.getByLabel('金额（元）', { exact: true }).inputValue(), '586.50')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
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
    if (mobile) {
      const client = dialog.getByTestId('client-pdf-preview')
      await client.getByText('第 1 / 2 页').waitFor()
      await client.getByRole('button', { name: '下一页', exact: true }).click()
      await client.getByText('第 2 / 2 页').waitFor()
      assert.equal(await dialog.locator('iframe').count(), 0)
    } else {
      await dialog.locator('iframe').waitFor()
      assert((await dialog.locator('iframe').getAttribute('src')).startsWith('blob:'))
    }
    await dialog.getByRole('button', { name: '无法显示？使用兼容预览' }).click()
    await dialog.getByTestId('pdf-preview-page-status').getByText('第 1 / 2 页').waitFor()
    await dialog.getByRole('button', { name: '下一页', exact: true }).click()
    await dialog.getByRole('button', { name: '重试预览' }).waitFor()
    await dialog.getByRole('button', { name: '重试预览' }).click()
    await dialog.getByTestId('pdf-preview-page-status').getByText('第 2 / 2 页').waitFor()
    assert.equal(pageRequests, 4)
    await dialog.getByRole('button', { name: '返回快速预览' }).click()
    await dialog.locator(mobile ? 'canvas[aria-label="PDF 页面"]:visible' : 'iframe').waitFor()
    await dialog.locator('.el-dialog__headerbtn').click()
    await source.dispatchEvent('click')
    await dialog.waitFor()
    await delay(400)
    assert(await dialog.isVisible())
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.locator('.material-preview:visible').filter({ hasText: '合成凭据.png' }).first().click()
    const imageDialog = page.getByRole('dialog', { name: '票据预览：合成凭据.png' })
    await imageDialog.getByTestId('receipt-preview-page').waitFor()
    await page.waitForFunction(() => {
      const image = document.querySelector('.el-dialog img')
      return image && image.complete && image.naturalWidth > 0
    })
    await imageDialog.getByRole('button', { name: '关闭', exact: true }).click()
    await imageDialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => window.smokePreviewUrls.size === 0)
  } finally { await page.unroute(routePattern) }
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
    const beforeKeyword = reads.length
    if (mobile) await section.getByRole('button', { name: '筛选审批', exact: true }).click()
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

async function travelApprovalFiltering(page, mobile) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-travel-approval-filtering`
  await openKind(page, 'travel', false)
  if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /关联审批/ }).click()
  const section = page.getByTestId('travel-approval-section')
  if (mobile) await section.getByRole('button', { name: '筛选审批', exact: true }).click()
  const refresh = section.getByRole('button', { name: '刷新审批', exact: true })
  await refresh.waitFor()
  const calls = []
  const isTravelQuery = request => new URL(request.url()).pathname === '/api/oa/travel-approvals'
  const onRequest = request => { if (isTravelQuery(request)) calls.push(new URL(request.url())) }
  page.on('request', onRequest)
  try {
    const keyword = section.getByRole('textbox', { name: '搜索出差审批' })
    await keyword.fill('没有匹配的合成关键词')
    await keyword.press('Enter')
    await section.locator('.travel-approval-row.is-selected').waitFor()
    assert.equal(calls.length, 0)
    const response = page.waitForResponse(result => isTravelQuery(result.request()))
    await refresh.click()
    assert.equal((await response).ok(), true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].searchParams.has('q'), false)
    assert.equal(await keyword.inputValue(), '没有匹配的合成关键词')
  } finally { page.off('request', onRequest) }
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
    await page.reload()
    await card.getByText('已排除 2 个模板', { exact: true }).waitFor()
    await choose.click()
    await dialog.getByText('合成采购申请', { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('checkbox').count(), 2)
    for (const checkbox of await dialog.getByRole('checkbox').all()) assert(await checkbox.isChecked())
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.getByRole('link', { name: '报销单', exact: true }).click()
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

async function associatePaymentProof(page, context, mobile, kind, draft) {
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
    await dialog.getByRole('textbox', { name: '搜索付款凭证' }).fill('合成付款')
    const proofRow = dialog.getByTestId('proof-material-list').locator('label').filter({ hasText: '合成付款凭证.png' })
    await proofRow.click()
    assert(await proofRow.getByRole('checkbox').isChecked())
    await dialog.locator('.association-selected-files').getByRole('button', { name: '合成付款凭证.png · 预览', exact: true }).waitFor()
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
  assert.equal(await dialog.locator('.association-selected-files').count(), 0)
  await choose(dialog)
  await confirm(dialog)
  const linked = await data(await context.request.get(draft.path))
  assert.deepEqual(linked.input.items[0].paymentProofFileIds, [draft.proofId])
  assert.deepEqual(linked.input.items[0].receiptAttachmentFileIds, before.input.items[0].receiptAttachmentFileIds)

  await page.reload()
  await openKind(page, kind, mobile)
  dialog = await open()
  await dialog.locator('.association-selected-files').getByRole('button', { name: '合成付款凭证.png · 预览', exact: true }).waitFor()
  await dialog.getByRole('button', { name: '移除选择', exact: true }).click()
  await cancel(dialog)
  const removalCanceled = await data(await context.request.get(draft.path))
  assert.deepEqual(removalCanceled.input, linked.input)
  assert.equal(removalCanceled.revision, linked.revision)

  dialog = await open()
  await dialog.getByRole('button', { name: '移除选择', exact: true }).click()
  await confirm(dialog)
  const unlinked = await data(await context.request.get(draft.path))
  assert.deepEqual(unlinked.input.items[0].paymentProofFileIds ?? [], [])
  assert.deepEqual(unlinked.input.items[0].receiptAttachmentFileIds, before.input.items[0].receiptAttachmentFileIds)
  assert.equal(unlinked.input.items[0].amount, before.input.items[0].amount)
  const filesAfter = await data(await context.request.get(`${draft.path}/files`))
  assert.deepEqual(filesAfter.items, filesBefore.items)
  console.log(`PASS ${currentCase}`)
}

async function saveBeforeLeaving(page, context, mobile, kind, draft) {
  currentCase = `${mobile ? 'mobile' : 'desktop'}-${kind}-save-navigation`
  await openKind(page, kind, mobile)
  const edit = async () => {
    if (mobile) await page.locator('.mobile-step-nav').getByRole('button', { name: /费用材料/ }).click()
    const rows = page.locator(mobile ? '.expense-mobile-card:visible' : '.expense-table .el-table__row:visible')
    await rows.first().getByRole('button', { name: '编辑', exact: true }).click()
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
    await page.getByRole('link', { name: '报销单', exact: true }).click()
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
      await page.goto(mobile ? '/m' : '/')
      for (const kind of ['travel', 'general']) await previewMaterials(page, mobile, kind, fixture.png)
      await reviewSourceReceipt(page, mobile)
      await approvalSelection(page, mobile)
      await travelApprovalFiltering(page, mobile)
      await templateExclusions(page, context, mobile, fixture, session.csrfToken)
      for (const kind of ['travel', 'general']) {
        await associatePaymentProof(page, context, mobile, kind, fixture.drafts[kind])
        await saveBeforeLeaving(page, context, mobile, kind, fixture.drafts[kind])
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
    deadline = setTimeout(() => reject(new Error(`Browser smoke timed out during ${currentCase}`)), 180_000)
  })
  await Promise.race([run(), interrupted])
  succeeded = true
  console.log('PASS all 20 desktop/mobile browser smoke scenarios')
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
