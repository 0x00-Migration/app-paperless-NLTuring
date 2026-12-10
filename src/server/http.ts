// HTTP 接口：认证、文档导入与检索、标签/通讯方/类型、匹配规则、运行状态。
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import * as store from './db.js'
import { ASSETS, BUNDLED_LANGS, describeDocument, renderPage } from './ocr.js'
import { filePath, saveOriginal } from './pipeline.js'

export const runtime = {
  workerMode: 'starting', // child | in-process | starting
  workerPid: 0,
  workerError: '',
  startedAt: new Date().toISOString(),
}

class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })

const fail = (message: string, status = 400) => json({ error: message }, status)

async function readJson(request: Request) {
  try {
    return (await request.json()) as any
  } catch {
    return {}
  }
}

function tokenOf(request: Request, url: URL) {
  const header = request.headers.get('authorization') ?? ''
  if (header.startsWith('Bearer ')) return header.slice(7).trim()
  return url.searchParams.get('token') ?? ''
}

const MIME: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  webp: 'image/webp',
}

const extOf = (name: string) => {
  const match = /\.([A-Za-z0-9]+)$/.exec(name)
  return match ? `.${match[1].toLowerCase()}` : ''
}
const mimeOf = (name: string) => MIME[extOf(name).slice(1)] ?? 'application/octet-stream'
const titleOf = (name: string) => name.replace(/\.[^.]+$/, '') || name

interface UploadOptions {
  title?: string
  tagIds?: number[]
  correspondentId?: number | null
  documentTypeId?: number | null
}

function createFromBytes(bytes: Uint8Array, filename: string, options: UploadOptions = {}) {
  if (!bytes.length) throw new HttpError(400, '文件是空的')
  const sum = store.checksum(bytes)
  const duplicate = store.findByChecksum(sum)
  const id = store.createDocument({
    title: options.title?.trim() || titleOf(filename),
    originalFilename: filename,
    storedName: 'pending',
    mime: mimeOf(filename),
    size: bytes.length,
    checksum: sum,
  })
  saveOriginal(id, bytes, extOf(filename) || '.bin')
  for (const tagId of options.tagIds ?? []) {
    store.db.query('INSERT OR IGNORE INTO document_tags (document_id, tag_id) VALUES (?, ?)').run(id, tagId)
  }
  if (options.correspondentId) {
    store.db.query('UPDATE documents SET correspondent_id = ? WHERE id = ?').run(options.correspondentId, id)
  }
  if (options.documentTypeId) {
    store.db.query('UPDATE documents SET document_type_id = ? WHERE id = ?').run(options.documentTypeId, id)
  }
  store.reindexDocument(id)
  store.log(id, duplicate ? `已上传（内容和文档 #${duplicate.id} 完全相同）` : '已上传，等待处理')
  return { document: store.getDocument(id), duplicateOf: duplicate ? duplicate.id : null }
}

function numberParam(url: URL, name: string) {
  const raw = url.searchParams.get(name)
  if (!raw) return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

const KIND_ROUTES: Record<string, store.Kind> = {
  '/api/tags': 'tags',
  '/api/correspondents': 'correspondents',
  '/api/document-types': 'types',
}

async function uploadFromRequest(request: Request, url: URL) {
  const options: UploadOptions = {
    title: url.searchParams.get('title') ?? undefined,
    tagIds: (url.searchParams.get('tagIds') ?? '').split(',').filter(Boolean).map(Number),
    correspondentId: numberParam(url, 'correspondentId') ?? null,
    documentTypeId: numberParam(url, 'documentTypeId') ?? null,
  }
  const type = request.headers.get('content-type') ?? ''
  if (type.includes('multipart/form-data')) {
    const form = await request.formData()
    const file = form.get('file')
    if (!(file instanceof File)) throw new HttpError(400, '表单里没有文件（字段名 file）')
    return createFromBytes(new Uint8Array(await file.arrayBuffer()), file.name || 'document', {
      title: String(form.get('title') ?? '') || options.title,
      tagIds: options.tagIds,
      correspondentId: options.correspondentId,
      documentTypeId: options.documentTypeId,
    })
  }
  const header = request.headers.get('x-filename')
  const filename = decodeURIComponent(header || url.searchParams.get('filename') || 'document.pdf')
  return createFromBytes(new Uint8Array(await request.arrayBuffer()), filename, options)
}

export async function handleRequest(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  const method = request.method.toUpperCase()

  try {
    // ---- 不需要登录的接口 ----
    if (path === '/api/setup' && method === 'GET') return json({ needsSetup: store.userCount() === 0 })

    if (path === '/api/setup' && method === 'POST') {
      if (store.userCount() > 0) throw new HttpError(409, '管理员已经创建过了，请直接登录')
      const body = await readJson(request)
      const username = String(body.username ?? '').trim()
      const password = String(body.password ?? '')
      if (username.length < 3) throw new HttpError(400, '用户名至少 3 个字符')
      if (password.length < 6) throw new HttpError(400, '密码至少 6 位')
      const user = store.createUser(username, password)
      const token = store.createSession(user.id)
      store.log(null, `创建管理员 ${username}`)
      return json({ token, user })
    }

    if (path === '/api/auth/login' && method === 'POST') {
      const body = await readJson(request)
      const username = String(body.username ?? '').trim()
      const password = String(body.password ?? '')
      const row = store.findUser(username)
      if (!row || !store.verifyPassword(password, row.password_hash)) throw new HttpError(401, '用户名或密码不对')
      const token = store.createSession(row.id)
      return json({ token, user: { id: row.id, username: row.username } })
    }

    // ---- 以下都要登录 ----
    const token = tokenOf(request, url)
    const user = store.sessionUser(token)
    if (!user) return fail('请先登录', 401)

    if (path === '/api/auth/me' && method === 'GET') return json({ user })
    if (path === '/api/auth/logout' && method === 'POST') {
      store.dropSession(token)
      return json({ ok: true })
    }

    // ---- 文档 ----
    if (path === '/api/documents' && method === 'GET') {
      const query = url.searchParams.get('q') ?? ''
      const result = store.listDocuments({
        query,
        tagId: numberParam(url, 'tagId'),
        correspondentId: numberParam(url, 'correspondentId'),
        typeId: numberParam(url, 'typeId'),
        status: url.searchParams.get('status') ?? undefined,
      })
      return json({ ...result, query })
    }

    if (path === '/api/documents' && method === 'POST') {
      const created = await uploadFromRequest(request, url)
      return json(created, 201)
    }

    if (path === '/api/documents/base64' && method === 'POST') {
      const body = await readJson(request)
      const filename = String(body.filename ?? 'document.pdf')
      const raw = String(body.contentBase64 ?? '').replace(/^data:[^,]*,/, '')
      if (!raw) throw new HttpError(400, '缺少 contentBase64')
      const bytes = new Uint8Array(Buffer.from(raw, 'base64'))
      const created = createFromBytes(bytes, filename, {
        title: body.title,
        tagIds: Array.isArray(body.tagIds) ? body.tagIds.map(Number) : undefined,
        correspondentId: body.correspondentId ?? null,
        documentTypeId: body.documentTypeId ?? null,
      })
      return json(created, 201)
    }

    if (path === '/api/documents/import-path' && method === 'POST') {
      const body = await readJson(request)
      const target = String(body.path ?? '')
      if (!target || !existsSync(target)) throw new HttpError(404, `文件不存在：${target}`)
      const bytes = new Uint8Array(readFileSync(target))
      const created = createFromBytes(bytes, basename(target), { title: body.title })
      return json(created, 201)
    }

    if (path === '/api/documents/sample' && method === 'POST') {
      const body = await readJson(request)
      const name = body.name === 'en' ? 'scan_en.pdf' : 'scan_zh.pdf'
      const target = join(ASSETS, 'samples', name)
      if (!existsSync(target)) throw new HttpError(404, '随包的示例扫描件不在了')
      const created = createFromBytes(new Uint8Array(readFileSync(target)), name, { title: body.title })
      return json(created, 201)
    }

    const pageMatch = /^\/api\/documents\/(\d+)\/pages\/(\d+)\.png$/.exec(path)
    if (pageMatch && method === 'GET') {
      const row = store.getDocumentRow(Number(pageMatch[1]))
      if (!row) return fail('文档不存在', 404)
      const bytes = new Uint8Array(readFileSync(filePath(row.stored_name)))
      const png = await renderPage(bytes, row.mime, Number(pageMatch[2]) - 1, Number(url.searchParams.get('dpi') ?? 110))
      return new Response(png, { headers: { 'content-type': 'image/png', 'cache-control': 'no-store' } })
    }

    const downloadMatch = /^\/api\/documents\/(\d+)\/download$/.exec(path)
    if (downloadMatch && method === 'GET') {
      const row = store.getDocumentRow(Number(downloadMatch[1]))
      if (!row) return fail('文档不存在', 404)
      return new Response(new Uint8Array(readFileSync(filePath(row.stored_name))), {
        headers: {
          'content-type': row.mime,
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(row.original_filename)}`,
        },
      })
    }

    const reprocessMatch = /^\/api\/documents\/(\d+)\/reprocess$/.exec(path)
    if (reprocessMatch && method === 'POST') {
      const id = Number(reprocessMatch[1])
      if (!store.getDocumentRow(id)) return fail('文档不存在', 404)
      store.setDocumentStatus(id, { status: 'pending', error: '', progress: 0 })
      store.log(id, '重新排队处理')
      return json({ document: store.getDocument(id) })
    }

    const docMatch = /^\/api\/documents\/(\d+)$/.exec(path)
    if (docMatch) {
      const id = Number(docMatch[1])
      if (method === 'GET') {
        const document = store.getDocument(id)
        return document ? json({ document }) : fail('文档不存在', 404)
      }
      if (method === 'PATCH') {
        const body = await readJson(request)
        const patch: any = {}
        if (body.title !== undefined) patch.title = String(body.title)
        if (body.content !== undefined) patch.content = String(body.content)
        if (body.tagIds !== undefined) patch.tagIds = (Array.isArray(body.tagIds) ? body.tagIds : []).map(Number)
        if (body.correspondentId !== undefined) patch.correspondentId = body.correspondentId === null ? null : Number(body.correspondentId)
        if (body.documentTypeId !== undefined) patch.documentTypeId = body.documentTypeId === null ? null : Number(body.documentTypeId)
        const document = store.updateDocument(id, patch)
        return document ? json({ document }) : fail('文档不存在', 404)
      }
      if (method === 'DELETE') {
        const row = store.deleteDocument(id)
        if (!row) return fail('文档不存在', 404)
        try {
          unlinkSync(filePath(row.stored_name))
        } catch {}
        store.log(null, `删除文档 #${id}「${row.title}」`)
        return json({ ok: true })
      }
    }

    // ---- 标签 / 通讯方 / 类型 ----
    const kind = KIND_ROUTES[path]
    if (kind) {
      if (method === 'GET') return json({ items: store.listKind(kind) })
      if (method === 'POST') {
        const body = await readJson(request)
        const name = String(body.name ?? '').trim()
        if (!name) throw new HttpError(400, '名称不能为空')
        if (store.findKindByName(kind, name)) throw new HttpError(409, `「${name}」已经存在`)
        const item = store.createKind(kind, name, body.color)
        store.log(null, `新建${kind === 'tags' ? '标签' : kind === 'correspondents' ? '通讯方' : '文档类型'}「${name}」`)
        return json({ item }, 201)
      }
    }

    const kindItemMatch = /^\/api\/(tags|correspondents|document-types)\/(\d+)$/.exec(path)
    if (kindItemMatch) {
      const itemKind = KIND_ROUTES[`/api/${kindItemMatch[1]}`]
      const id = Number(kindItemMatch[2])
      if (method === 'PATCH') {
        const body = await readJson(request)
        const item = store.updateKind(itemKind, id, { name: body.name, color: body.color })
        if (!item) return fail('条目不存在', 404)
        for (const row of store.db.query('SELECT id FROM documents').all() as any[]) store.reindexDocument(row.id)
        return json({ item })
      }
      if (method === 'DELETE') {
        store.deleteKind(itemKind, id)
        for (const row of store.db.query('SELECT id FROM documents').all() as any[]) store.reindexDocument(row.id)
        return json({ ok: true })
      }
    }

    // ---- 匹配规则 ----
    if (path === '/api/rules' && method === 'GET') return json({ rules: store.listRules() })

    if (path === '/api/rules' && method === 'POST') {
      const body = await readJson(request)
      const name = String(body.name ?? '').trim()
      const value = String(body.value ?? '')
      const field = String(body.field ?? 'content')
      const operator = String(body.operator ?? 'icontains')
      if (!name) throw new HttpError(400, '规则名称不能为空')
      if (!value) throw new HttpError(400, '匹配内容不能为空')
      if (!['content', 'filename', 'title'].includes(field)) throw new HttpError(400, '字段只能是 content / filename / title')
      if (!['contains', 'icontains', 'exact', 'regex'].includes(operator)) throw new HttpError(400, '匹配方式不对')
      if (!body.assignTagId && !body.assignCorrespondentId && !body.assignDocumentTypeId) {
        throw new HttpError(400, '规则至少要指定一个动作（打标签 / 指定通讯方 / 指定类型）')
      }
      const id = store.createRule({
        name,
        field,
        operator,
        value,
        assignTagId: body.assignTagId ? Number(body.assignTagId) : null,
        assignCorrespondentId: body.assignCorrespondentId ? Number(body.assignCorrespondentId) : null,
        assignDocumentTypeId: body.assignDocumentTypeId ? Number(body.assignDocumentTypeId) : null,
      })
      store.log(null, `新建匹配规则「${name}」`)
      return json({ rules: store.listRules(), created: id }, 201)
    }

    const ruleMatch = /^\/api\/rules\/(\d+)$/.exec(path)
    if (ruleMatch && method === 'DELETE') {
      store.deleteRule(Number(ruleMatch[1]))
      return json({ ok: true, rules: store.listRules() })
    }

    const ruleApplyMatch = /^\/api\/rules\/(\d+)\/apply$/.exec(path)
    if (ruleApplyMatch && method === 'POST') {
      const id = Number(ruleApplyMatch[1])
      const rule = store.ruleRow(id)
      if (!rule) return fail('规则不存在', 404)
      const rows = store.db.query("SELECT id FROM documents WHERE status = 'done'").all() as any[]
      let touched = 0
      for (const row of rows) {
        const before = JSON.stringify(store.getDocument(row.id))
        store.applyRules(row.id)
        if (JSON.stringify(store.getDocument(row.id)) !== before) touched += 1
      }
      store.log(null, `把规则「${rule.name}」套用到已有文档，改动了 ${touched} 份`)
      return json({ touched })
    }

    // ---- 运行状态 ----
    if (path === '/api/status' && method === 'GET') {
      return json({
        storage: { kind: 'SQLite（进程内，随包）', database: store.DB_PATH, files: store.FILES_DIR },
        // OCR 在处理进程里跑，API 进程不重复加载语言包，所以这里报随包配置而不是运行态。
        ocr: {
          engine: 'Tesseract（WASM）',
          renderer: 'MuPDF（WASM）',
          bundledLangs: BUNDLED_LANGS,
          languages: process.env.PAPERLESS_OCR_LANGS || 'chi_sim+eng',
          runsIn: 'worker',
        },
        worker: { mode: runtime.workerMode, pid: runtime.workerPid, error: runtime.workerError },
        counts: store.counts(),
        startedAt: runtime.startedAt,
      })
    }

    if (path === '/api/logs' && method === 'GET') {
      return json({ logs: store.recentLogs(Number(url.searchParams.get('limit') ?? 50)) })
    }

    if (path === '/api/describe' && method === 'POST') {
      const bytes = new Uint8Array(await request.arrayBuffer())
      return json(await describeDocument(bytes, request.headers.get('content-type') ?? 'application/pdf'))
    }

    return fail('没有这个接口', 404)
  } catch (error) {
    if (error instanceof HttpError) return fail(error.message, error.status)
    console.error('[http]', error)
    return fail(String((error as Error)?.message || error), 500)
  }
}
