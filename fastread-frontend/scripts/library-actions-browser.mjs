import assert from 'node:assert/strict'
import { chromium, expect } from '@playwright/test'

const base = process.env.FASTREAD_TEST_BASE_URL
const email = process.env.FASTREAD_TEST_EMAIL
const password = process.env.FASTREAD_TEST_PASSWORD
if (!base || !['127.0.0.1', 'localhost'].includes(new URL(base).hostname) || !email || !password) {
  throw new Error('Set a local FASTREAD_TEST_BASE_URL and disposable test email/password.')
}
const browser = await chromium.launch({ channel: 'msedge', headless: true })
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(15000)
  await page.goto(base)
  await page.getByLabel('邮箱', { exact: true }).fill(email)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await page.getByRole('button', { name: '确认', exact: true }).click()
  await expect(page.getByRole('tab', { name: '论文库', exact: true })).toBeVisible()
  const session = await (await context.request.get(base + '/api/auth/me')).json()
  async function api(path, method = 'GET', data) {
    const response = await context.request.fetch(base + '/api' + path, {
      method,
      data,
      headers: { 'X-CSRF-Token': session.csrf },
    })
    assert.ok(response.ok(), method + ' ' + path + ' ' + (await response.text()))
    return response.json()
  }
  const stamp = Date.now()
  const a = await api('/knowledge-bases', 'POST', {
    name: '集合 A ' + stamp,
    description: '原始问题',
  })
  const b = await api('/knowledge-bases', 'POST', {
    name: '集合 B ' + stamp,
    description: '保留集合',
  })
  const papers = []
  for (const code of ['A', 'B']) {
    papers.push(
      await api('/integrations/fastnews/intake', 'POST', { title: '资料 ' + code + ' ' + stamp })
    )
  }
  for (const book of [a, b]) {
    await api('/knowledge-bases/' + book.id + '/papers', 'POST', {
      paper_ids: papers.map(p => p.id),
    })
  }
  await api('/workspace-notes', 'POST', {
    scope: 'paper',
    scope_id: papers[0].id,
    content: '保留论文笔记',
  })
  await page.reload()
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  async function selectPapers() {
    for (const p of papers)
      await page.getByRole('checkbox', { name: '选择论文 ' + p.title, exact: true }).check()
  }
  async function finish(dialog, count) {
    await expect(dialog.getByRole('status')).toHaveText('已完成 ' + count + ' / ' + count + ' 篇')
    await button('关闭', dialog).click()
  }

  await selectPapers()
  // Inject one transient response to exercise the per-item retry affordance.
  let requests = 0
  await page.route('**/api/papers/' + papers[0].id, async route => {
    if (route.request().method() === 'DELETE' && ++requests === 1) {
      await route.fulfill({ status: 409, json: { detail: '测试中的活动任务' } })
    } else await route.continue()
  })
  await button('归档所选论文').click()
  let dialog = page.getByRole('dialog', { name: '归档', exact: true })
  await button('确认归档', dialog).click()
  await expect(dialog.getByRole('alert')).toContainText(papers[0].title)
  await expect(dialog.getByRole('status')).toHaveText('已完成 1 / 2 篇')
  await button('重试此项', dialog).click()
  await finish(dialog, 2)
  assert.equal(requests, 2)
  await button('归档论文').click()
  await selectPapers()
  await button('恢复所选论文').click()
  dialog = page.getByRole('dialog', { name: '恢复到资料库', exact: true })
  await button('确认恢复到资料库', dialog).click()
  await finish(dialog, 2)
  console.log('PASS bulk archive, partial failure and individual retry, archive list bulk restore')

  await page.goto(base + '/?book=' + a.id)
  await button('编辑描述').click()
  dialog = page.getByRole('dialog', { name: '编辑知识库描述' })
  await dialog.getByLabel('关注的问题').fill('新的研究问题')
  await button('保存描述', dialog).click()
  await expect(page.getByText('新的研究问题', { exact: true })).toBeVisible()
  const list = await api('/knowledge-bases')
  assert.equal(list.items.find(item => item.id === a.id).description, '新的研究问题')
  await expect(
    page.getByRole('checkbox', { name: '问答参考 ' + papers[0].title, exact: true })
  ).toBeChecked()
  await expect(button('移出当前知识库')).toHaveCount(0)
  await button('管理资料').click()
  await expect(
    page.getByRole('checkbox', { name: '管理资料 ' + papers[0].title, exact: true })
  ).not.toBeChecked()
  await expect(button('移出当前知识库')).toHaveCount(0)
  await page.getByRole('checkbox', { name: '选择全部可见资料', exact: true }).check()
  await button('移出当前知识库').click()
  dialog = page.getByRole('dialog', { name: '移出当前知识库' })
  await button('确认移出当前知识库', dialog).click()
  await finish(dialog, 2)
  assert.equal((await api('/knowledge-bases/' + a.id)).papers.length, 0)
  assert.equal((await api('/knowledge-bases/' + b.id)).papers.length, 2)
  await api('/knowledge-bases/' + a.id + '/papers', 'POST', { paper_ids: [papers[0].id] })
  await page.reload()
  await button('删除知识库').click()
  dialog = page.getByRole('dialog', { name: '删除知识库' })
  await expect(dialog).toContainText(a.name)
  await expect(dialog).toContainText('1 篇论文')
  await button('确认删除知识库', dialog).click()
  await expect(page.getByRole('heading', { name: '论文库', exact: true })).toBeVisible()
  assert.ok(!(await api('/knowledge-bases')).items.some(item => item.id === a.id))
  assert.equal((await api('/knowledge-bases/' + b.id)).papers.length, 2)
  assert.equal((await api('/workspace-notes?scope=paper&scope_id=' + papers[0].id)).items.length, 1)
  console.log(
    'PASS collection description, membership removal, collection deletion, other collection and paper note preserved'
  )

  await selectPapers()
  await button('从论文库删除').click()
  dialog = page.getByRole('dialog', { name: '从论文库删除' })
  await expect(dialog).toContainText('2 篇论文')
  await expect(dialog).toContainText(b.name)
  await expect(dialog).toContainText('笔记')
  await button('确认从论文库删除', dialog).click()
  await finish(dialog, 2)
  for (const p of papers)
    assert.equal((await context.request.get(base + '/api/papers/' + p.id)).status(), 404)
  assert.equal((await api('/knowledge-bases/' + b.id)).papers.length, 0)
  await api('/knowledge-bases/' + b.id, 'DELETE')
  assert.deepEqual(errors, [])
  console.log('PASS confirmed permanent deletion, affected collection count, no page errors')
} finally {
  await browser.close()
}
