import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { chromium, expect } from '@playwright/test'

// Run against a disposable local Go server and worker with the built frontend.
const target = new URL(process.env.FASTREAD_TEST_BASE_URL || 'http://127.0.0.1:13015')
assert.equal(target.hostname, '127.0.0.1')
const email = process.env.FASTREAD_TEST_EMAIL
const password = process.env.FASTREAD_TEST_PASSWORD
assert.ok(email && password, 'Set the disposable test account credentials')
const prefix = '/read/'
const proxy = createServer((req, res) => {
  if (!req.url.startsWith(prefix)) {
    res.writeHead(404).end()
    return
  }
  const upstream = request(
    {
      hostname: target.hostname,
      port: target.port,
      path: '/' + req.url.slice(prefix.length),
      method: req.method,
      headers: req.headers,
    },
    response => {
      res.writeHead(response.statusCode, response.headers)
      response.pipe(res)
    }
  )
  upstream.on('error', () => res.writeHead(502).end())
  req.pipe(upstream)
})
proxy.listen(0, '127.0.0.1')
await once(proxy, 'listening')
const browser = await chromium.launch({ channel: 'msedge' })
try {
  const base = `http://127.0.0.1:${proxy.address().port}${prefix}`
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  const errors = [],
    requests = []
  page.on('pageerror', e => errors.push(e.message))
  context.on('request', req => requests.push(new URL(req.url()).pathname))
  const fixture = await context.newPage()
  await fixture.setContent(
    '<article style="break-after:page">First page of the reader acceptance paper. This document has searchable text.</article><article>Second page of the reader acceptance paper.</article>'
  )
  const buffer = await fixture.pdf()
  await fixture.close()

  await page.goto(base)
  await page.getByLabel('邮箱', { exact: true }).fill(email)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await page.getByRole('button', { name: '确认', exact: true }).click()
  await expect(page.getByRole('tab', { name: '论文库', exact: true })).toBeVisible()
  const me = await (await context.request.get(base + 'api/auth/me')).json()
  const receipt = await context.request.post(base + 'api/integrations/fastnews/intake', {
    headers: { 'X-CSRF-Token': me.csrf },
    data: {
      title: 'Reader acceptance paper',
      external_id: crypto.randomUUID(),
      authors: ['Sample Author'],
    },
  })
  assert.ok(receipt.ok(), await receipt.text())
  const { id } = await receipt.json()
  const url = base + '?paper=' + id
  await page.goto(url)
  await expect(page.getByText('尚未上传 PDF', { exact: true })).toBeVisible()
  await expect(page.getByText('Sample Author', { exact: true })).toBeVisible()
  assert.equal(
    requests.some(path => path.endsWith('/file') || path.includes('/vendor/pdfjs/')),
    false
  )

  const upload = page.getByLabel('上传这篇论文的 PDF')
  await upload.setInputFiles({
    name: 'invalid.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('invalid'),
  })
  await expect(page.getByText('文件不是 PDF')).toBeVisible()
  await upload.setInputFiles({ name: 'acceptance.pdf', mimeType: 'application/pdf', buffer })
  const first = page.locator('[data-page="1"][data-ready="true"] canvas')
  await expect(first).toBeVisible({ timeout: 60000 })
  const paper = await (await context.request.get(base + 'api/papers/' + id)).json()
  assert.equal(paper.title, 'Reader acceptance paper')
  assert.equal(paper.versions.length, 1)
  assert.equal(paper.versions[0].page_count, 2)
  await page.getByRole('button', { name: '下一页' }).click()
  await expect(page.getByLabel('PDF 页码')).toHaveValue('2')
  await expect(page.locator('[data-page="2"] .textLayer')).toContainText('Second page')
  for (const file of ['pdf.js', 'pdf.worker.js']) {
    assert.ok(requests.includes(prefix + 'vendor/pdfjs/' + file), file)
  }
  assert.ok(requests.every(path => !path.includes('/read/read/')))

  await page.route('**/file?*', route => route.fulfill({ status: 503, body: 'unavailable' }), {
    times: 1,
  })
  await page.reload()
  await expect(page.getByText(/PDF 加载失败/)).toBeVisible()
  await expect(page.getByText('正在载入 PDF…')).toHaveCount(0)
  await page.getByRole('button', { name: '重新加载 PDF' }).click()
  await expect(first).toBeVisible()
  await page.goto(target.href + '?paper=' + id)
  // Go uses a host cookie, so the same authenticated context also exercises the root mount.
  await expect(first).toBeVisible()
  await page.getByRole('button', { name: '下一页' }).click()
  await expect(page.getByLabel('PDF 页码')).toHaveValue('2')
  await page.getByRole('button', { name: '上一页' }).click()
  await expect(page.getByLabel('PDF 页码')).toHaveValue('1')
  for (const file of ['pdf.js', 'pdf.worker.js'])
    assert.ok(requests.includes('/vendor/pdfjs/' + file))
  assert.deepEqual(errors, [])
  console.log(
    'PASS: authenticated PDF rendering at / and /read/, pagination, metadata-only upload, and retry after HTTP 503.'
  )
} finally {
  await browser.close()
  proxy.close()
}
