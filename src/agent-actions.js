// 总管 AI 的入口：acde.config.jsonc 里声明的每个 action 都在这里注册处理函数。
// 动作走的是和界面同一套后端接口，所以 AI 做的和人在界面上做的等价。
import { actions } from 'acde:actions'
import { api, setToken } from './api.js'

let current = null // 当前登录用户（动作之间共享，不依赖页面是否已渲染）

const fail = (code, message) => ({ error: { code, message } })

function needUser() {
  if (!current) return fail('unauthenticated', '还没有登录，先调用 setup-admin 或 login')
  return null
}

const number = (value) => (value === null || value === undefined || value === '' ? null : Number(value))

const handlers = {
  async 'setup-admin'(args) {
    const answer = await api.setup({ username: String(args.username ?? ''), password: String(args.password ?? '') })
    setToken(answer.token)
    current = answer.user
    return { ok: true, output: { user: answer.user } }
  },

  async login(args) {
    const answer = await api.login({ username: String(args.username ?? ''), password: String(args.password ?? '') })
    setToken(answer.token)
    current = answer.user
    return { ok: true, output: { user: answer.user } }
  },

  async logout() {
    await api.logout().catch(() => {})
    setToken('')
    current = null
    return { ok: true, output: { loggedOut: true } }
  },

  async 'import-sample'(args) {
    const denied = needUser()
    if (denied) return denied
    const answer = await api.importSample(args.name === 'en' ? 'en' : 'zh')
    return { ok: true, output: { document: answer.document, duplicateOf: answer.duplicateOf } }
  },

  async 'upload-document'(args) {
    const denied = needUser()
    if (denied) return denied
    let answer
    if (args.path) {
      answer = await api.importPath(String(args.path))
    } else if (args.contentBase64) {
      answer = await api.uploadBase64({
        filename: String(args.filename ?? 'document.pdf'),
        contentBase64: String(args.contentBase64),
        title: args.title,
      })
    } else {
      return fail('invalid_input', '给出 path（服务器上的文件路径）或 contentBase64 + filename')
    }
    return { ok: true, output: { document: answer.document, duplicateOf: answer.duplicateOf } }
  },

  async 'wait-for-processing'(args) {
    const denied = needUser()
    if (denied) return denied
    const id = Number(args.id)
    const timeout = Number(args.timeoutSeconds ?? 60) * 1000
    const deadline = Date.now() + timeout
    let document = (await api.document(id)).document
    while (document.status === 'pending' || document.status === 'processing') {
      if (Date.now() > deadline) return fail('timeout', `文档 #${id} 在 ${timeout / 1000} 秒内没处理完`)
      await new Promise((resolve) => setTimeout(resolve, 400))
      document = (await api.document(id)).document
    }
    return { ok: true, output: { document } }
  },

  async 'list-documents'(args) {
    const denied = needUser()
    if (denied) return denied
    const answer = await api.documents({
      q: args.query,
      tagId: number(args.tagId) ?? undefined,
      correspondentId: number(args.correspondentId) ?? undefined,
      typeId: number(args.typeId) ?? undefined,
      status: args.status,
    })
    return { ok: true, output: { query: answer.query, how: answer.how, documents: answer.documents } }
  },

  async 'get-document'(args) {
    const denied = needUser()
    if (denied) return denied
    const answer = await api.document(Number(args.id))
    return { ok: true, output: { document: answer.document } }
  },

  async 'update-document'(args) {
    const denied = needUser()
    if (denied) return denied
    const patch = {}
    if (args.title !== undefined) patch.title = String(args.title)
    if (args.content !== undefined) patch.content = String(args.content)
    if (args.tagIds !== undefined) patch.tagIds = (Array.isArray(args.tagIds) ? args.tagIds : []).map(Number)
    if (args.correspondentId !== undefined) patch.correspondentId = number(args.correspondentId)
    if (args.documentTypeId !== undefined) patch.documentTypeId = number(args.documentTypeId)
    const answer = await api.updateDocument(Number(args.id), patch)
    return { ok: true, output: { document: answer.document } }
  },

  async 'delete-document'(args) {
    const denied = needUser()
    if (denied) return denied
    await api.deleteDocument(Number(args.id))
    return { ok: true, output: { deleted: Number(args.id) } }
  },

  async 'reprocess-document'(args) {
    const denied = needUser()
    if (denied) return denied
    const answer = await api.reprocess(Number(args.id))
    return { ok: true, output: { document: answer.document } }
  },

  async 'list-tags'() {
    const denied = needUser()
    if (denied) return denied
    return { ok: true, output: { tags: (await api.kind('tags')).items } }
  },

  async 'create-tag'(args) {
    const denied = needUser()
    if (denied) return denied
    const answer = await api.createKind('tags', { name: String(args.name ?? ''), color: args.color })
    return { ok: true, output: { tag: answer.item } }
  },

  async 'delete-tag'(args) {
    const denied = needUser()
    if (denied) return denied
    await api.deleteKind('tags', Number(args.id))
    return { ok: true, output: { deleted: Number(args.id) } }
  },

  async 'list-correspondents'() {
    const denied = needUser()
    if (denied) return denied
    return { ok: true, output: { correspondents: (await api.kind('correspondents')).items } }
  },

  async 'create-correspondent'(args) {
    const denied = needUser()
    if (denied) return denied
    const answer = await api.createKind('correspondents', { name: String(args.name ?? '') })
    return { ok: true, output: { correspondent: answer.item } }
  },

  async 'delete-correspondent'(args) {
    const denied = needUser()
    if (denied) return denied
    await api.deleteKind('correspondents', Number(args.id))
    return { ok: true, output: { deleted: Number(args.id) } }
  },

  async 'list-document-types'() {
    const denied = needUser()
    if (denied) return denied
    return { ok: true, output: { documentTypes: (await api.kind('document-types')).items } }
  },

  async 'create-document-type'(args) {
    const denied = needUser()
    if (denied) return denied
    const answer = await api.createKind('document-types', { name: String(args.name ?? '') })
    return { ok: true, output: { documentType: answer.item } }
  },

  async 'delete-document-type'(args) {
    const denied = needUser()
    if (denied) return denied
    await api.deleteKind('document-types', Number(args.id))
    return { ok: true, output: { deleted: Number(args.id) } }
  },

  async 'list-rules'() {
    const denied = needUser()
    if (denied) return denied
    return { ok: true, output: { rules: (await api.rules()).rules } }
  },

  async 'create-rule'(args) {
    const denied = needUser()
    if (denied) return denied
    const answer = await api.createRule({
      name: String(args.name ?? ''),
      field: String(args.field ?? 'content'),
      operator: String(args.operator ?? 'icontains'),
      value: String(args.value ?? ''),
      assignTagId: number(args.assignTagId),
      assignCorrespondentId: number(args.assignCorrespondentId),
      assignDocumentTypeId: number(args.assignDocumentTypeId),
    })
    return { ok: true, output: { created: answer.created, rules: answer.rules } }
  },

  async 'delete-rule'(args) {
    const denied = needUser()
    if (denied) return denied
    const answer = await api.deleteRule(Number(args.id))
    return { ok: true, output: { deleted: Number(args.id), rules: answer.rules } }
  },

  async 'apply-rule'(args) {
    const denied = needUser()
    if (denied) return denied
    const answer = await api.applyRule(Number(args.id))
    return { ok: true, output: { touched: answer.touched } }
  },

  async status() {
    const denied = needUser()
    if (denied) return denied
    return { ok: true, output: await api.status() }
  },
}

const registered = new Map()

export function installActions(onAuthChange) {
  if (!actions) return
  for (const [name, handler] of Object.entries(handlers)) {
    if (registered.has(name)) continue
    const off = actions.handle(name, async (args) => {
      try {
        const result = await handler(args ?? {})
        if (result?.ok && (name === 'setup-admin' || name === 'login' || name === 'logout')) {
          await onAuthChange?.(current)
        }
        return result
      } catch (error) {
        return fail('failed', String(error?.message || error).split('\n')[0])
      }
    })
    registered.set(name, off)
  }
}

export function setCurrentUser(user) {
  current = user
}

export function getCurrentUser() {
  return current
}
