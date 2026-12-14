import { chromium, expect } from '@playwright/test'
import { preview } from 'vite'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
const server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
const base = `http://127.0.0.1:${server.httpServer.address().port}`
const browser = await chromium.launch({ channel: 'msedge', headless: true })
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' })
const writes = [], errors = [], jobs = []
const book = { id: 'search-book', name: '检索研究', paper_count: 0, papers: [] }
await context.route('https://**', route => route.abort())
await context.route('**/api/**', async route => {
  const path = new URL(route.request().url()).pathname.replace('/api', '')
  const request = route.request()
  let body = null
  if (request.method() === 'POST') {
    if (path === '/imports/pdf') {
      const form = await new Response(request.postDataBuffer(), { headers: { 'content-type': request.headers()['content-type'] } }).formData()
      body = { filename: form.get('file').name, knowledge_id: form.get('knowledge_id') }
    } else body = request.postDataJSON()
  }
  if (body) writes.push({ path, body })
  let value = { items: [] }, status = 200
  if (path === '/auth/me') value = { id: 'reader', display_name: 'Reader', csrf: 'fixture', workspace: { name: 'Workspace', daily_limit: 24 } }
  else if (path === '/papers') value = { items: [], total: 0 }
  else if (path === '/knowledge-bases') value = { items: [book] }
  else if (path === '/knowledge-bases/search-book') value = book
  else if (path === '/search') {
    if (body.query === 'error') { status = 503; value = { detail: '检索暂不可用' } }
    else {
      const titles = body.query === 'empty' ? [] : body.query === 'batch' ? ['One', 'Two', 'Three'] : [body.query]
      value = { sources: { crossref: { available: true } }, papers: titles.map(title => ({ id: title, title, authors: ['Researcher'], year: 2026, url: `https://example.test/${encodeURIComponent(title)}.pdf`, abstract: 'Research evidence.' })) }
    }
  } else if (path.startsWith('/imports/')) {
    if (body.url?.endsWith('/retry') && writes.filter(w => w.body?.url === body.url).length === 1) {
      return route.fulfill({ status: 503, json: {detail: '暂时无法提交'} })
    }
    value = { id: `job-${jobs.length}`, kind: path.endsWith('pdf') ? 'import_pdf' : 'import_url', state: 'queued', result: {
      deduplicated: body.filename === 'duplicate.pdf', awaiting_file: body.url?.endsWith('/metadata'),
    } }
    jobs.push(value)
  }
  else if (path === '/jobs') value = { items: jobs.map(job => ({ ...job, state: 'succeeded' })) }
  await route.fulfill({ status, json: value })
})
try {
  const page = await context.newPage(); page.on('pageerror', e => errors.push(e.message))
  await page.goto(base)
  await page.getByRole('button', { name: '搜索论文', exact: true }).click()
  const search = page.getByRole('region', { name: '搜索论文', exact: true })
  await expect(search).toBeVisible(); await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(search.getByLabel('搜索结果导入知识库')).toHaveValue('')
  const query = search.getByLabel('搜索公开论文')
  await query.fill('Grounded retrieval'); await query.press('Enter')
  await expect(search.getByRole('heading', { name: 'Grounded retrieval', exact: true })).toBeVisible()
  await query.fill('empty'); await query.press('Enter'); await expect(search.getByText('没有找到匹配的论文，试试其他标题、DOI 或关键词。')).toBeVisible()
  await query.fill('error'); await query.press('Enter'); await expect(search.getByRole('alert')).toHaveText('检索暂不可用')
  await query.fill('Recoverable search'); await query.press('Enter')
  await expect(search.getByRole('heading', { name: 'Recoverable search' })).toBeVisible()
  await search.getByRole('button', { name: '返回阅读', exact: true }).click()
  await page.getByRole('navigation', { name: '知识库目录' }).getByRole('button', { name: '检索研究' }).click()
  await page.getByRole('button', { name: '搜索论文', exact: true }).click()
  await expect(search.getByLabel('搜索结果导入知识库')).toHaveValue('search-book')
  await query.fill('Knowledge search'); await query.press('Enter')
  await search.getByRole('button', { name: '导入这篇论文', exact: true }).click()
  await expect(search.getByRole('button', { name: '已导入', exact: true })).toBeDisabled({ timeout: 10000 })
  assert.equal(writes.filter(write => write.path === '/imports/url').length, 1)
  assert.equal(writes.find(write => write.path === '/imports/url').body.knowledge_id, 'search-book')
  await query.fill('batch'); await query.press('Enter')
  await search.getByLabel('全选当前页').check()
  await search.getByLabel('选择《Two》').uncheck()
  await search.getByRole('button', {name: '导入选中论文（2）'}).click()
  await expect(search.getByText('已处理 3 / 3 篇')).toBeVisible({timeout: 10000})
  assert.deepEqual(writes.filter(w => w.path === '/imports/url').slice(1).map(w => [w.body.title, w.body.knowledge_id]), [['One', 'search-book'], ['Three', 'search-book']])
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await mkdir('test-results/search', { recursive: true })
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 1000 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.screenshot({ path: `test-results/search/search-${width}.png` })
  }
  await search.getByRole('button', { name: '返回阅读', exact: true }).click()
  await expect(search).toHaveCount(0)
  await expect(page.getByRole('button', { name: '搜索论文', exact: true })).toBeVisible()
  assert.match(page.url(), /book=search-book/)
  await page.getByRole('button', {name:'添加资料', exact:true}).click()
  const add = page.getByRole('dialog', {name:'添加资料'})
  await expect(add.getByLabel('添加资料目标知识库')).toHaveValue('search-book')
  await add.getByText('选择或拖入多个 PDF').evaluate(label => {
    const files = new DataTransfer()
    for (const name of ['drag-1.pdf', 'drag-2.pdf']) files.items.add(new File(['%PDF-1.4'], name, {type:'application/pdf'}))
    label.dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:files}))
  })
  await expect(add.getByLabel('文件预览').getByRole('listitem')).toHaveCount(2)
  await add.getByRole('button', {name:'导入所列论文（2）'}).click()
  await expect(add.getByText('已处理 2 / 2 篇')).toBeVisible({timeout:10000})
  await page.goto(base)
  await page.getByRole('button', {name: '导入论文', exact: true}).click()
  const dialog = page.getByRole('dialog', {name: '导入论文'})
  await dialog.getByLabel('导入知识库').selectOption('search-book')
  await dialog.getByRole('textbox', {name: /论文链接/}).fill('https://example.test/retry\nhttps://example.test/metadata')
  await dialog.getByLabel('上传 PDF').setInputFiles(['first.pdf', 'duplicate.pdf'].map(name => ({
    name, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 fixture'),
  })))
  await expect(dialog.getByLabel('链接预览').getByRole('listitem')).toHaveCount(2)
  await expect(dialog.getByLabel('文件预览').getByRole('listitem')).toHaveCount(2)
  await dialog.getByRole('button', {name: '导入所列论文（4）'}).click()
  const progress = dialog.getByRole('region', {name: '导入进度'})
  await expect(progress.getByText('已处理 4 / 4 篇')).toBeVisible({timeout: 10000})
  await expect(progress.getByText(/first.pdf · 已导入/)).toBeVisible()
  await expect(progress.getByText(/duplicate.pdf · 重复跳过/)).toBeVisible()
  await expect(progress.getByText(/metadata · 待上传 PDF/)).toBeVisible()
  await expect(progress.getByText(/retry · 失败/)).toBeVisible()
  await progress.getByRole('button', {name: '重试'}).click()
  await expect(progress.getByText(/retry · 已导入/)).toBeVisible({timeout: 10000})
  assert.equal(writes.filter(w => w.path === '/imports/pdf').length, 4)
  assert.equal(writes.filter(w => w.body?.url?.endsWith('/metadata')).length, 1)
  assert.equal(writes.filter(w => w.body?.url?.endsWith('/retry')).length, 2)
  assert.ok(writes.filter(w => w.path.startsWith('/imports/')).every(w => w.body.knowledge_id === 'search-book'))
  assert.deepEqual(errors, [])
  console.log('PASS search, batch selection, multi-PDF and link preview, knowledge target, independent results and retry, return and responsive layouts')
} finally { await context.close(); await browser.close(); await new Promise(resolve => server.httpServer.close(resolve)) }
