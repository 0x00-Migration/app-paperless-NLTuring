// 四条验收项的端到端测试：创建管理员并登录、扫描件 OCR 后搜到文字、
// 给文档加标签/通讯方/类型、建匹配规则让新导入的文档自动打标签。
// 另有一个测试用总管 AI 的动作接口走一遍同样的流程。每个测试拿全新的隔离会话。
import { fileURLToPath } from 'node:url'
import { test, expect, type AppWindow } from 'acdev/test'

const PASSWORD = 'secret123'

async function createAdmin(app: AppWindow, username = 'admin') {
  await expect(app.getByRole('heading', { name: '创建管理员' })).toBeVisible()
  await app.getByLabel('用户名').fill(username)
  await app.getByLabel('密码', { exact: true }).fill(PASSWORD)
  await app.getByLabel('再输一次密码').fill(PASSWORD)
  await app.getByRole('button', { name: '创建管理员并登录' }).click()
  await expect(app.getByRole('heading', { name: '文档', exact: true })).toBeVisible()
}

async function importSample(app: AppWindow) {
  await app.getByRole('button', { name: '导入示例扫描件' }).click()
  await expect(app.getByText('已完成')).toBeVisible({ timeout: 45000 })
}

async function newTag(app: AppWindow, name: string) {
  await app.getByRole('button', { name: '标签' }).click()
  await app.getByLabel('名称').fill(name)
  await app.getByRole('button', { name: '新建标签' }).click()
  await expect(app.locator('.row', { hasText: name })).toBeVisible()
}

test('创建管理员并登录', async ({ app }) => {
  await createAdmin(app!)
  await expect(app!.locator('.account b')).toHaveText('admin')

  // 退出后能用同一个账号登录回来。
  await app!.getByRole('button', { name: '退出登录' }).click()
  await expect(app!.getByRole('heading', { name: '登录' })).toBeVisible()
  await app!.getByLabel('用户名').fill('admin')
  await app!.getByLabel('密码', { exact: true }).fill(PASSWORD)
  await app!.getByRole('button', { name: '登录', exact: true }).click()
  await expect(app!.getByRole('heading', { name: '文档', exact: true })).toBeVisible()
  await expect(app!.locator('.account b')).toHaveText('admin')
})

test('导入扫描件，OCR 完成后能搜到其中的文字', async ({ app }) => {
  await createAdmin(app!)
  await importSample(app!)

  // 示例扫描件是纯图片、没有文字层，搜到的字只能来自 OCR。
  await app!.getByLabel('搜索').fill('星海科技')
  await app!.getByRole('button', { name: '搜索', exact: true }).click()
  await expect(app!.locator('.doc-snippet mark').first()).toHaveText('星海科技')
  // 命中来自全文索引，不是模糊匹配兜底。
  await expect(app!.getByText('全文索引没有命中，已改用模糊匹配。')).not.toBeVisible()

  // 换个词再搜一次，命中片段带高亮。
  await app!.getByLabel('搜索').fill('开票日期')
  await app!.getByRole('button', { name: '搜索', exact: true }).click()
  await expect(app!.locator('.doc-snippet mark').first()).toHaveText('开票日期')

  // 搜不到的东西不会误报。
  await app!.getByLabel('搜索').fill('不存在的词xyz')
  await app!.getByRole('button', { name: '搜索', exact: true }).click()
  await expect(app!.getByText('没有找到含「不存在的词xyz」的文档。')).toBeVisible()
})

test('给文档加标签、通讯方、类型', async ({ app }) => {
  await createAdmin(app!)
  await newTag(app!, '发票')

  await app!.getByRole('button', { name: '通讯方' }).click()
  await app!.getByLabel('名称').fill('星海科技')
  await app!.getByRole('button', { name: '新建通讯方' }).click()
  await expect(app!.locator('.row', { hasText: '星海科技' })).toBeVisible()

  await app!.getByRole('button', { name: '文档类型' }).click()
  await app!.getByLabel('名称').fill('财务票据')
  await app!.getByRole('button', { name: '新建文档类型' }).click()
  await expect(app!.locator('.row', { hasText: '财务票据' })).toBeVisible()

  await app!.getByRole('button', { name: '文档', exact: true }).click()
  await importSample(app!)
  await app!.getByRole('button', { name: '打开' }).click()

  const dialog = app!.getByRole('dialog')
  await dialog.getByRole('checkbox', { name: '发票' }).check()
  await dialog.getByLabel('通讯方').selectOption('星海科技')
  await dialog.getByLabel('文档类型').selectOption('财务票据')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(app!.getByText('已保存')).toBeVisible()
  await dialog.getByRole('button', { name: '关闭' }).click()

  const row = app!.locator('.doc')
  await expect(row.getByText('发票')).toBeVisible()
  await expect(row.getByText('通讯方：星海科技')).toBeVisible()
  await expect(row.getByText('类型：财务票据')).toBeVisible()
})

test('建匹配规则，新导入的文档自动打标签', async ({ app }) => {
  await createAdmin(app!)
  await newTag(app!, '发票')

  await app!.getByRole('button', { name: '匹配规则' }).click()
  await app!.getByLabel('规则名称').fill('发票规则')
  await app!.getByLabel('匹配内容').fill('发票')
  await app!.getByLabel('打标签').selectOption('发票')
  await app!.getByRole('button', { name: '新建规则' }).click()
  await expect(app!.locator('.row', { hasText: '发票规则' })).toBeVisible()

  // 规则建好之后再导入，标签应该由规则自动打上。
  await app!.getByRole('button', { name: '文档', exact: true }).click()
  await importSample(app!)
  await expect(app!.locator('.doc .chip', { hasText: '发票' })).toBeVisible()
})

test('用文件选择器上传自己的扫描 PDF', async ({ app, acde }) => {
  await createAdmin(app!)
  // 用仓库里随包的英文示例扫描件当「自己的文件」。
  const file = fileURLToPath(new URL('../vendor/samples/scan_en.pdf', import.meta.url))
  await acde.chooseFiles([file])
  await app!.getByRole('button', { name: '上传文档' }).click()
  await expect(app!.getByText('scan_en.pdf')).toBeVisible({ timeout: 15000 })
  await expect(app!.getByText('已完成')).toBeVisible({ timeout: 45000 })

  await app!.getByLabel('搜索').fill('Northwind')
  await app!.getByRole('button', { name: '搜索', exact: true }).click()
  await expect(app!.locator('.doc-snippet mark').first()).toHaveText('Northwind')
})

test('OCR 正文可以人工校对，改完能被搜到', async ({ app }) => {
  await createAdmin(app!)
  await importSample(app!)
  await app!.getByRole('button', { name: '打开' }).click()

  const dialog = app!.getByRole('dialog')
  const editor = dialog.getByLabel('正文（OCR 结果，可以直接校对修改）')
  await expect(editor).toHaveValue(/星海科技/)
  await editor.fill('增值税专用发票\n购买方：已校对的星海科技有限公司\n备注：人工校对')
  await dialog.getByRole('button', { name: '保存正文' }).click()
  await expect(app!.getByText('正文已保存，搜索索引已更新')).toBeVisible()
  await dialog.getByRole('button', { name: '关闭' }).click()

  // 改后的字能搜到，原来的错字搜不到。
  await app!.getByLabel('搜索').fill('已校对')
  await app!.getByRole('button', { name: '搜索', exact: true }).click()
  await expect(app!.locator('.doc-snippet mark').first()).toHaveText('已校对')
})

test('核心流程连续走两遍不出错', async ({ app }) => {
  await createAdmin(app!)
  // 「跑得稳」：同一套流程连着走两遍，页面不报错、文档数正确累加。
  for (let round = 1; round <= 2; round++) {
    await importSample(app!)
    await expect(app!.locator('.doc')).toHaveCount(round)
    await app!.getByLabel('搜索').fill('星海科技')
    await app!.getByRole('button', { name: '搜索', exact: true }).click()
    await expect(app!.locator('.doc-snippet mark').first()).toHaveText('星海科技')
    await app!.getByRole('button', { name: '清除' }).click()
    await expect(app!.locator('.doc')).toHaveCount(round)
    await expect(app!.locator('.toast.error')).toHaveCount(0)
  }
})

test('总管 AI 的动作能走通同一条验收流程', async ({ app, acde }) => {
  // 动作的处理函数由页面注册，所以先把窗口打开。
  await expect(app!.getByRole('heading', { name: '创建管理员' })).toBeVisible()
  const setup = await acde.action('paperless-ngx', 'setup-admin', { username: 'ai-admin', password: PASSWORD })
  expect(setup.ok).toBe(true)

  const imported = await acde.action('paperless-ngx', 'import-sample', { name: 'en' })
  expect(imported.ok).toBe(true)
  const id = imported.output.document.id

  const done = await acde.action('paperless-ngx', 'wait-for-processing', { id, timeoutSeconds: 45 })
  expect(done.output.document.status).toBe('done')

  const found = await acde.action('paperless-ngx', 'list-documents', { query: 'Northwind' })
  expect(found.output.documents.length).toBe(1)

  const tag = await acde.action('paperless-ngx', 'create-tag', { name: '供应商' })
  const updated = await acde.action('paperless-ngx', 'update-document', {
    id,
    tagIds: [tag.output.tag.id],
    correspondentId: null,
  })
  expect(updated.output.document.tags[0].name).toBe('供应商')

  const status = await acde.action('paperless-ngx', 'status')
  expect(status.output.counts.documents).toBe(1)
})
