// 页面骨架：首次创建管理员 → 登录 → 文档 / 标签 / 通讯方 / 类型 / 匹配规则 / 设置。
import { api, getToken, setToken } from './api.js'
import { installActions, setCurrentUser } from './agent-actions.js'

const app = document.querySelector('#app')
const toasts = document.querySelector('#toasts')

const state = {
  ready: false,
  needsSetup: false,
  bootFailed: false, // 后端一直没应答：这时不能显示登录页，否则建不了管理员
  authError: '',
  user: null,
  page: 'documents',
  query: '',
  how: '',
  filters: { tagId: '', correspondentId: '', typeId: '' },
  documents: [],
  tags: [],
  correspondents: [],
  types: [],
  rules: [],
  status: null,
  logs: [],
  detail: null,
  detailPage: 1,
  confirm: '', // 等待二次确认的删除目标
}

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])

function toast(message, kind = 'info') {
  const node = document.createElement('div')
  node.className = `toast ${kind}`
  node.textContent = message
  toasts.append(node)
  setTimeout(() => node.remove(), 4200)
}

function fmtSize(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function fmtDate(iso) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

const STATUS_TEXT = { pending: '排队中', processing: '处理中', done: '已完成', failed: '失败' }

function statusBadge(document_) {
  const text = STATUS_TEXT[document_.status] ?? document_.status
  const progress = document_.status === 'processing' && document_.progress ? ` ${document_.progress}%` : ''
  return `<span class="badge ${esc(document_.status)}">${esc(text)}${progress}</span>`
}

function tagChip(tag) {
  return `<span class="chip"><span class="dot" style="background:${esc(tag.color)}"></span>${esc(tag.name)}</span>`
}

function options(items, selected, blank = '（无）') {
  const head = blank ? `<option value="">${esc(blank)}</option>` : ''
  return (
    head +
    items
      .map(
        (item) =>
          `<option value="${item.id}"${String(item.id) === String(selected) ? ' selected' : ''}>${esc(item.name)}</option>`,
      )
      .join('')
  )
}

// ---------------------------------------------------------------- 认证页

function renderAuth() {
  const setup = state.needsSetup
  if (state.bootFailed) {
    app.innerHTML = `
    <div class="auth">
      <div class="card">
        <h1>后端还没准备好</h1>
        <p class="hint">应用的后端没有应答，可能是刚启动还没就绪。</p>
        <p class="error">${esc(state.authError)}</p>
        <button class="primary" data-action="retry-boot">重试</button>
      </div>
    </div>`
    return
  }
  app.innerHTML = `
    <div class="auth">
      <form class="card" data-form="${setup ? 'setup' : 'login'}">
        <h1>${setup ? '创建管理员' : '登录'}</h1>
        <p class="hint">${
          setup
            ? '这是第一次启动，还没有账号。创建管理员后就能上传文档、搜索 OCR 结果。'
            : '用管理员账号登录 Paperless-ngx 迁移版。'
        }</p>
        <label><span>用户名</span><input name="username" autocomplete="username" required minlength="3" /></label>
        <label><span>密码</span><input name="password" type="password" autocomplete="${setup ? 'new-password' : 'current-password'}" required minlength="6" /></label>
        ${setup ? '<label><span>再输一次密码</span><input name="confirm" type="password" autocomplete="new-password" required minlength="6" /></label>' : ''}
        <p class="error" id="auth-error">${esc(state.authError)}</p>
        <button class="primary" type="submit">${setup ? '创建管理员并登录' : '登录'}</button>
      </form>
    </div>`
}

// ---------------------------------------------------------------- 文档页

function documentRow(document_) {
  const chips = [
    ...document_.tags.map(tagChip),
    document_.correspondent ? `<span class="chip">通讯方：${esc(document_.correspondent.name)}</span>` : '',
    document_.documentType ? `<span class="chip">类型：${esc(document_.documentType.name)}</span>` : '',
  ].join('')
  const meta = [
    document_.originalFilename,
    document_.pageCount ? `${document_.pageCount} 页` : '',
    fmtSize(document_.size),
    fmtDate(document_.addedAt),
  ]
    .filter(Boolean)
    .map((item) => `<span>${esc(item)}</span>`)
    .join('')
  const snippet = document_.snippet
    ? `<div class="doc-snippet">${document_.snippet.html}</div>`
    : document_.status === 'failed'
      ? `<div class="doc-snippet">处理失败：${esc(document_.error)}</div>`
      : ''
  return `
    <article class="doc" data-id="${document_.id}">
      <div class="doc-head">
        <span class="doc-title">${esc(document_.title)}</span>
        ${statusBadge(document_)}
      </div>
      <div class="doc-meta">${meta}</div>
      ${chips ? `<div class="chips">${chips}</div>` : ''}
      ${snippet}
      <div class="doc-actions">
        <button data-action="open-doc" data-id="${document_.id}">打开</button>
        <button class="danger" data-action="delete-doc" data-id="${document_.id}" data-name="doc:${document_.id}">
          ${state.confirm === `doc:${document_.id}` ? '确认删除' : '删除'}
        </button>
      </div>
    </article>`
}

function renderDocumentList() {
  if (!state.documents.length) {
    const hint = state.query
      ? `没有找到含「${esc(state.query)}」的文档。`
      : '还没有文档。点「上传文档」选一份 PDF，或先「导入示例扫描件」试试。'
    return `<p class="empty">${hint}</p>`
  }
  const how = state.query && state.how === 'like' ? '<p class="empty">全文索引没有命中，已改用模糊匹配。</p>' : ''
  return how + state.documents.map(documentRow).join('')
}

function renderDocumentsPage() {
  return `
    <div class="page-head">
      <h1>文档</h1>
      <p>共 ${state.documents.length} 份${state.query ? `，搜索「${esc(state.query)}」` : ''}</p>
    </div>
    <section class="panel toolbar">
      <form class="search" data-form="search">
        <label><span>搜索</span>
          <input name="q" type="search" value="${esc(state.query)}" placeholder="全文搜索标题、正文、文件名、标签…" />
        </label>
        <button type="submit">搜索</button>
        <button type="button" data-action="clear-search">清除</button>
      </form>
      <div class="filters">
        <label><span>标签</span><select data-change="filter-tag">${options(state.tags, state.filters.tagId, '全部')}</select></label>
        <label><span>通讯方</span><select data-change="filter-correspondent">${options(state.correspondents, state.filters.correspondentId, '全部')}</select></label>
        <label><span>文档类型</span><select data-change="filter-type">${options(state.types, state.filters.typeId, '全部')}</select></label>
      </div>
      <div class="actions">
        <button class="primary" data-action="upload">上传文档</button>
        <button data-action="sample">导入示例扫描件</button>
        <input id="file-input" type="file" multiple hidden accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff,.webp" data-change="file" />
        <small class="hint">支持 PDF 和图片；扫描件会自动 OCR。</small>
      </div>
    </section>
    <section id="doc-list" class="rows">${renderDocumentList()}</section>`
}

// ---------------------------------------------------------------- 详情

function renderDetail() {
  const document_ = state.detail
  if (!document_) return ''
  const pages = document_.pageCount || 1
  const page = Math.min(state.detailPage, pages)
  const tagChecks = state.tags.length
    ? state.tags
        .map(
          (tag) => `
        <label><input type="checkbox" name="tagIds" value="${tag.id}" ${
          document_.tags.some((own) => own.id === tag.id) ? 'checked' : ''
        } />${esc(tag.name)}</label>`,
        )
        .join('')
    : '<small>还没有标签，先到「标签」页新建。</small>'
  return `
    <div class="modal" role="dialog" aria-modal="true" aria-label="文档详情">
      <div class="sheet">
        <header>
          <h2>文档详情</h2>
          <button data-action="close-detail" aria-label="关闭">关闭</button>
        </header>
        <div class="detail">
          <section class="preview">
            <img src="${api.pageUrl(document_.id, page)}" alt="第 ${page} 页预览" />
            <div class="pager">
              <button data-action="prev-page" ${page <= 1 ? 'disabled' : ''}>上一页</button>
              <span>第 ${page} / ${pages} 页</span>
              <button data-action="next-page" ${page >= pages ? 'disabled' : ''}>下一页</button>
            </div>
          </section>
          <section class="meta">
            ${statusBadge(document_)}
            <form data-form="save-document">
              <label><span>标题</span><input name="title" value="${esc(document_.title)}" required /></label>
              <label><span>通讯方</span><select name="correspondentId">${options(state.correspondents, document_.correspondent?.id)}</select></label>
              <label><span>文档类型</span><select name="documentTypeId">${options(state.types, document_.documentType?.id)}</select></label>
              <fieldset><legend>标签</legend>${tagChecks}</fieldset>
              <button class="primary" type="submit">保存</button>
            </form>
            <form class="content" data-form="save-content">
              <h3>正文（OCR 结果，可以直接校对修改）</h3>
              <textarea name="content" rows="10" aria-label="正文（OCR 结果，可以直接校对修改）" placeholder="处理完成后这里会出现 OCR 出来的文字">${esc(document_.content)}</textarea>
              <button type="submit">保存正文</button>
            </form>
            <div class="detail-actions">
              <a class="link" href="${api.downloadUrl(document_.id)}">下载原文件</a>
              <button data-action="reprocess">重新处理</button>
              <button class="danger" data-action="delete-doc" data-id="${document_.id}" data-name="doc:${document_.id}">
                ${state.confirm === `doc:${document_.id}` ? '确认删除' : '删除'}
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>`
}

// ---------------------------------------------------------------- 标签 / 通讯方 / 类型

const KIND_PAGES = {
  tags: { title: '标签', kind: 'tags', blurb: '给文档打的标签，可以按标签筛选。' },
  correspondents: { title: '通讯方', kind: 'correspondents', blurb: '文档来自谁、发给谁。' },
  types: { title: '文档类型', kind: 'document-types', blurb: '例如发票、合同、信件。' },
}

function renderKindPage(page) {
  const info = KIND_PAGES[page]
  const items = page === 'tags' ? state.tags : page === 'correspondents' ? state.correspondents : state.types
  const rows = items.length
    ? items
        .map(
          (item) => `
        <div class="row">
          ${
            page === 'tags'
              ? `<span class="chip"><span class="dot" style="background:${esc(item.color)}"></span>${esc(item.name)}</span>`
              : `<span class="grow">${esc(item.name)}</span>`
          }
          <small>${item.documentCount ?? 0} 份文档</small>
          <button class="danger" data-action="delete-kind" data-kind="${info.kind}" data-id="${item.id}" data-name="${info.kind}:${item.id}">
            ${state.confirm === `${info.kind}:${item.id}` ? '确认删除' : '删除'}
          </button>
        </div>`,
        )
        .join('')
    : `<p class="empty">还没有${esc(info.title)}。</p>`
  return `
    <div class="page-head"><h1>${esc(info.title)}</h1><p>${esc(info.blurb)}</p></div>
    <section class="panel">
      <form class="grid-form" data-form="create-kind" data-kind="${info.kind}">
        <label><span>名称</span><input name="name" required /></label>
        ${page === 'tags' ? '<label><span>颜色</span><input name="color" type="color" value="#2f6fed" /></label>' : ''}
        <button class="primary" type="submit">新建${esc(info.title)}</button>
      </form>
      <div class="rows">${rows}</div>
    </section>`
}

// ---------------------------------------------------------------- 匹配规则

function renderRulesPage() {
  const rows = state.rules.length
    ? state.rules
        .map((rule) => {
          const actions = [
            rule.assignTag ? `打标签「${rule.assignTag.name}」` : '',
            rule.assignCorrespondent ? `通讯方「${rule.assignCorrespondent.name}」` : '',
            rule.assignDocumentType ? `类型「${rule.assignDocumentType.name}」` : '',
          ]
            .filter(Boolean)
            .join('，')
          return `
            <div class="row">
              <span class="grow"><b>${esc(rule.name)}</b><br />
                <small>当 ${esc(rule.field)} ${esc(rule.operator)} 「${esc(rule.value)}」 → ${esc(actions)}</small>
              </span>
              <button data-action="apply-rule" data-id="${rule.id}">套用到已有文档</button>
              <button class="danger" data-action="delete-rule" data-id="${rule.id}" data-name="rule:${rule.id}">
                ${state.confirm === `rule:${rule.id}` ? '确认删除' : '删除'}
              </button>
            </div>`
        })
        .join('')
    : '<p class="empty">还没有规则。新建一条之后，新导入的文档会自动按它打标签。</p>'
  return `
    <div class="page-head"><h1>匹配规则</h1><p>新导入的文档做完 OCR 之后，会按这些规则自动打标签、指定通讯方和类型。</p></div>
    <section class="panel">
      <form class="grid-form" data-form="create-rule">
        <label><span>规则名称</span><input name="name" required placeholder="例如：发票" /></label>
        <label><span>字段</span>
          <select name="field">
            <option value="content">正文</option>
            <option value="filename">文件名</option>
            <option value="title">标题</option>
          </select>
        </label>
        <label><span>方式</span>
          <select name="operator">
            <option value="icontains">包含（忽略大小写）</option>
            <option value="contains">包含</option>
            <option value="exact">完全相同</option>
            <option value="regex">正则表达式</option>
          </select>
        </label>
        <label><span>匹配内容</span><input name="value" required placeholder="例如：发票" /></label>
        <label><span>打标签</span><select name="assignTagId">${options(state.tags, '', '（不指定）')}</select></label>
        <label><span>指定通讯方</span><select name="assignCorrespondentId">${options(state.correspondents, '', '（不指定）')}</select></label>
        <label><span>指定类型</span><select name="assignDocumentTypeId">${options(state.types, '', '（不指定）')}</select></label>
        <button class="primary" type="submit">新建规则</button>
      </form>
      <div class="rows">${rows}</div>
    </section>`
}

// ---------------------------------------------------------------- 设置

function renderSettingsPage() {
  const status = state.status
  const rows = status
    ? `
      <tr><th>数据存储</th><td>${esc(status.storage.kind)}<br /><code>${esc(status.storage.database)}</code></td></tr>
      <tr><th>原始文件</th><td><code>${esc(status.storage.files)}</code></td></tr>
      <tr><th>OCR 引擎</th><td>${esc(status.ocr.engine)}，渲染用 ${esc(status.ocr.renderer)}；随包语言：${esc(status.ocr.bundledLangs.join('、'))}；当前用 ${esc(status.ocr.languages)}</td></tr>
      <tr><th>处理进程</th><td>${
        status.worker.mode === 'child'
          ? `独立子进程（pid ${status.worker.pid}）`
          : status.worker.mode === 'in-process'
            ? `API 进程内（${esc(status.worker.error)}）`
            : '启动中'
      }</td></tr>
      <tr><th>数量</th><td>文档 ${status.counts.documents}（已完成 ${status.counts.done}，待处理 ${status.counts.pending}，失败 ${status.counts.failed}）· 标签 ${status.counts.tags} · 通讯方 ${status.counts.correspondents} · 类型 ${status.counts.documentTypes} · 规则 ${status.counts.rules}</td></tr>`
    : '<tr><td>正在读取运行状态…</td></tr>'
  const logs = state.logs.length
    ? state.logs
        .map(
          (item) =>
            `<div class="row"><small>${esc(fmtDate(item.created_at))}</small><span class="grow">${esc(item.message)}</span></div>`,
        )
        .join('')
    : '<p class="empty">还没有日志。</p>'
  return `
    <div class="page-head"><h1>设置</h1><p>当前实际用的存储、OCR 和处理进程，以及最近的日志。</p></div>
    <section class="panel"><h2>运行状态</h2><table class="status">${rows}</table></section>
    <section class="panel"><h2>最近日志</h2><div class="rows">${logs}</div></section>`
}

// ---------------------------------------------------------------- 骨架与渲染

const PAGES = [
  ['documents', '文档'],
  ['tags', '标签'],
  ['correspondents', '通讯方'],
  ['types', '文档类型'],
  ['rules', '匹配规则'],
  ['settings', '设置'],
]

function renderPage() {
  if (state.page === 'documents') return renderDocumentsPage()
  if (state.page === 'rules') return renderRulesPage()
  if (state.page === 'settings') return renderSettingsPage()
  if (KIND_PAGES[state.page]) return renderKindPage(state.page)
  return renderDocumentsPage()
}

function render() {
  app.removeAttribute('aria-busy')
  if (!state.ready) {
    app.innerHTML = '<p class="boot">正在启动…</p>'
    return
  }
  if (!state.user) {
    renderAuth()
    return
  }
  const nav = PAGES.map(
    ([key, label]) =>
      `<button data-action="nav" data-page="${key}"${state.page === key ? ' aria-current="page"' : ''}>${label}</button>`,
  ).join('')
  app.innerHTML = `
    <div class="shell">
      <aside class="side">
        <div class="brand"><h1>Paperless-ngx</h1><small>文档归档与 OCR · Dopame OS 迁移版</small></div>
        <nav>${nav}</nav>
        <div class="account">
          <span>已登录：<b>${esc(state.user.username)}</b></span>
          <button data-action="logout">退出登录</button>
        </div>
      </aside>
      <main>${renderPage()}</main>
    </div>
    ${renderDetail()}`
}

/** 只重画文档列表，避免轮询时把输入框里的字冲掉。 */
function renderDocListOnly() {
  const node = document.querySelector('#doc-list')
  if (node) node.innerHTML = renderDocumentList()
}

// ---------------------------------------------------------------- 数据

async function loadDocuments(silent = false) {
  const answer = await api.documents({
    q: state.query,
    tagId: state.filters.tagId || undefined,
    correspondentId: state.filters.correspondentId || undefined,
    typeId: state.filters.typeId || undefined,
  })
  state.documents = answer.documents ?? []
  state.how = answer.how ?? ''
  if (silent) renderDocListOnly()
  else render()
}

async function loadKinds() {
  const [tags, correspondents, types] = await Promise.all([
    api.kind('tags'),
    api.kind('correspondents'),
    api.kind('document-types'),
  ])
  state.tags = tags.items ?? []
  state.correspondents = correspondents.items ?? []
  state.types = types.items ?? []
}

async function loadRules() {
  const answer = await api.rules()
  state.rules = answer.rules ?? []
}

async function loadStatus() {
  const [status, logs] = await Promise.all([api.status(), api.logs(30)])
  state.status = status
  state.logs = logs.logs ?? []
}

async function loadAll() {
  await Promise.all([loadKinds(), loadRules()])
  await loadDocuments()
  if (state.page === 'settings') await loadStatus()
}

async function afterLogin(user) {
  state.user = user
  state.needsSetup = false
  state.authError = ''
  setCurrentUser(user)
  render()
  try {
    await loadAll()
  } catch (error) {
    toast(String(error.message), 'error')
  }
}

async function openDocument(id) {
  try {
    const answer = await api.document(id)
    state.detail = answer.document
    state.detailPage = 1
    state.confirm = ''
    render()
  } catch (error) {
    toast(String(error.message), 'error')
  }
}

const UPLOAD_TYPES = [
  {
    description: '文档',
    accept: {
      'application/pdf': ['.pdf'],
      'image/png': ['.png'],
      'image/jpeg': ['.jpg', '.jpeg'],
      'image/tiff': ['.tif', '.tiff'],
      'image/webp': ['.webp'],
    },
  },
]

/** 选文件：优先用标准的 showOpenFilePicker，拿不到就退回隐藏的 <input type="file">。 */
async function pickFiles() {
  if (typeof window.showOpenFilePicker === 'function') {
    try {
      const handles = await window.showOpenFilePicker({ multiple: true, types: UPLOAD_TYPES })
      return await Promise.all(handles.map((handle) => handle.getFile()))
    } catch (error) {
      if (error?.name === 'AbortError') return []
      throw error
    }
  }
  document.querySelector('#file-input')?.click()
  return []
}

async function handleFiles(files) {
  for (const file of files) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const created = await api.uploadBytes(file.name, bytes)
      toast(`已上传「${created.document.title}」，正在处理`)
    } catch (error) {
      toast(`上传失败：${error.message}`, 'error')
    }
  }
  await loadDocuments()
}

async function deleteDocument(id) {
  try {
    await api.deleteDocument(id)
    toast('已删除')
    if (state.detail?.id === id) state.detail = null
    state.confirm = ''
    await loadDocuments()
  } catch (error) {
    toast(String(error.message), 'error')
  }
}

function formValues(form) {
  const values = {}
  for (const element of form.elements) {
    if (!element.name) continue
    if (element.type === 'checkbox') {
      if (!values[element.name]) values[element.name] = []
      if (element.checked) values[element.name].push(element.value)
    } else {
      values[element.name] = element.value
    }
  }
  return values
}

// ---------------------------------------------------------------- 事件

app.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-action]')
  if (!target) return
  const action = target.dataset.action
  const id = Number(target.dataset.id)

  // 删除要点两次：运行时没有 confirm() 弹窗。
  if (action === 'delete-doc' || action === 'delete-kind' || action === 'delete-rule') {
    const key = target.dataset.name
    if (state.confirm !== key) {
      state.confirm = key
      render()
      setTimeout(() => {
        if (state.confirm === key) {
          state.confirm = ''
          render()
        }
      }, 4000)
      return
    }
    state.confirm = ''
    if (action === 'delete-doc') return deleteDocument(id)
    try {
      if (action === 'delete-kind') {
        await api.deleteKind(target.dataset.kind, id)
        toast('已删除')
        await loadAll()
      } else {
        await api.deleteRule(id)
        toast('已删除规则')
        await loadRules()
        render()
      }
    } catch (error) {
      toast(String(error.message), 'error')
    }
    return
  }

  switch (action) {
    case 'retry-boot':
      state.ready = false
      state.bootFailed = false
      state.authError = ''
      render()
      await init()
      break
    case 'nav':
      state.page = target.dataset.page
      state.confirm = ''
      render()
      if (state.page === 'settings') await loadStatus().then(render).catch(() => {})
      if (state.page === 'rules') await loadRules().then(render).catch(() => {})
      if (state.page === 'documents') await loadDocuments().catch(() => {})
      break
    case 'logout':
      await api.logout().catch(() => {})
      setToken('')
      state.user = null
      state.documents = []
      state.detail = null
      setCurrentUser(null)
      state.needsSetup = false
      render()
      break
    case 'upload':
      try {
        const files = await pickFiles()
        if (files.length) await handleFiles(files)
      } catch (error) {
        toast(`选文件失败：${error.message}`, 'error')
      }
      break
    case 'sample':
      try {
        const created = await api.importSample('zh')
        toast(`已导入示例扫描件「${created.document.title}」，正在 OCR`)
        await loadDocuments()
      } catch (error) {
        toast(String(error.message), 'error')
      }
      break
    case 'clear-search':
      state.query = ''
      state.how = ''
      await loadDocuments()
      break
    case 'open-doc':
      await openDocument(id)
      break
    case 'close-detail':
      state.detail = null
      render()
      break
    case 'prev-page':
      state.detailPage = Math.max(1, state.detailPage - 1)
      render()
      break
    case 'next-page':
      state.detailPage = Math.min(state.detail?.pageCount || 1, state.detailPage + 1)
      render()
      break
    case 'reprocess':
      try {
        await api.reprocess(state.detail.id)
        toast('已重新排队')
        await openDocument(state.detail.id)
        await loadDocuments()
      } catch (error) {
        toast(String(error.message), 'error')
      }
      break
    case 'apply-rule':
      try {
        const answer = await api.applyRule(id)
        toast(`套用完成，改动了 ${answer.touched} 份文档`)
        await loadDocuments()
      } catch (error) {
        toast(String(error.message), 'error')
      }
      break
    default:
      break
  }
})

app.addEventListener('change', async (event) => {
  const target = event.target.closest('[data-change]')
  if (!target) return
  const change = target.dataset.change
  if (change === 'file') {
    const files = [...(target.files ?? [])]
    target.value = ''
    if (files.length) await handleFiles(files)
    return
  }
  if (change === 'filter-tag') state.filters.tagId = target.value
  if (change === 'filter-correspondent') state.filters.correspondentId = target.value
  if (change === 'filter-type') state.filters.typeId = target.value
  await loadDocuments()
})

app.addEventListener('submit', async (event) => {
  const form = event.target.closest('form[data-form]')
  if (!form) return
  event.preventDefault()
  const kind = form.dataset.form
  const values = formValues(form)

  try {
    if (kind === 'setup') {
      if (values.password !== values.confirm) throw new Error('两次输入的密码不一致')
      const answer = await api.setup({ username: values.username.trim(), password: values.password })
      setToken(answer.token)
      toast('管理员已创建')
      await afterLogin(answer.user)
      return
    }
    if (kind === 'login') {
      const answer = await api.login({ username: values.username.trim(), password: values.password })
      setToken(answer.token)
      await afterLogin(answer.user)
      return
    }
    if (kind === 'search') {
      state.query = values.q?.trim() ?? ''
      await loadDocuments()
      return
    }
    if (kind === 'save-document') {
      const id = state.detail.id
      const answer = await api.updateDocument(id, {
        title: values.title.trim(),
        correspondentId: values.correspondentId ? Number(values.correspondentId) : null,
        documentTypeId: values.documentTypeId ? Number(values.documentTypeId) : null,
        tagIds: (values.tagIds ?? []).map(Number),
      })
      state.detail = answer.document
      toast('已保存')
      await loadKinds()
      await loadDocuments()
      return
    }
    if (kind === 'save-content') {
      const answer = await api.updateDocument(state.detail.id, { content: values.content })
      state.detail = answer.document
      toast('正文已保存，搜索索引已更新')
      await loadDocuments()
      return
    }
    if (kind === 'create-kind') {
      await api.createKind(form.dataset.kind, { name: values.name.trim(), color: values.color })
      toast('已新建')
      await loadKinds()
      await loadDocuments()
      render()
      return
    }
    if (kind === 'create-rule') {
      await api.createRule({
        name: values.name.trim(),
        field: values.field,
        operator: values.operator,
        value: values.value,
        assignTagId: values.assignTagId ? Number(values.assignTagId) : null,
        assignCorrespondentId: values.assignCorrespondentId ? Number(values.assignCorrespondentId) : null,
        assignDocumentTypeId: values.assignDocumentTypeId ? Number(values.assignDocumentTypeId) : null,
      })
      toast('规则已创建，新导入的文档会按它自动打标签')
      await loadRules()
      render()
    }
  } catch (error) {
    if (kind === 'setup' || kind === 'login') {
      state.authError = String(error.message)
      renderAuth()
      return
    }
    toast(String(error.message), 'error')
  }
})

// 有文档在排队或处理时轮询，处理完自动刷新列表。
setInterval(async () => {
  if (!state.user) return
  const busy = state.documents.some((item) => item.status === 'pending' || item.status === 'processing')
  const detailBusy = state.detail && (state.detail.status === 'pending' || state.detail.status === 'processing')
  if (!busy && !detailBusy) return
  try {
    if (busy && state.page === 'documents') await loadDocuments(true)
    if (detailBusy) {
      const answer = await api.document(state.detail.id)
      if (answer.document.status !== state.detail.status) {
        state.detail = answer.document
        await loadDocuments()
      }
    }
  } catch {
    /* 轮询失败不打扰用户 */
  }
}, 1200)

// ---------------------------------------------------------------- 启动

async function init() {
  // 后端在窗口打开后才启动，头几秒可能还连不上：多试几次，别急着判失败。
  let setup = null
  for (let attempt = 0; attempt < 10 && !setup; attempt++) {
    try {
      setup = await api.setupState()
    } catch (error) {
      state.authError = String(error.message)
      await new Promise((resolve) => setTimeout(resolve, 600))
    }
  }
  state.bootFailed = !setup
  if (setup) {
    state.authError = ''
    state.needsSetup = setup.needsSetup
    if (!state.needsSetup && getToken()) {
      try {
        const me = await api.me()
        state.user = me.user
      } catch {
        setToken('')
      }
    }
  }
  state.ready = true
  setCurrentUser(state.user)
  // 页面一加载就注册动作：登录页上总管 AI 也能调用 setup-admin / login。
  installActions(async (user) => {
    if (user) await afterLogin(user)
    else {
      state.user = null
      render()
    }
  })
  render()
  if (state.user) await loadAll()
}

init()
