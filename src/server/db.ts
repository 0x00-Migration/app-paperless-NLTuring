// 数据层：bun:sqlite 进程内数据库（原项目用 PostgreSQL，这里换成随包的 SQLite），
// 全文检索用 FTS5。中文默认分词器切不开汉字，所以入库前把汉字逐字拆开，
// 查询时把汉字串拼成短语查询（"发 票"），英文和数字保持整词。
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

export const APP_DATA = process.env.ACDE_APP_DATA || process.cwd()
export const DB_PATH = join(APP_DATA, 'paperless.db')
export const FILES_DIR = join(APP_DATA, 'documents')

mkdirSync(FILES_DIR, { recursive: true })

// 后端在 Dopame OS 上跑 Bun（Bun 1.4.5，自带 bun:sqlite）；开发机上 acdev 可能改用 Node.js，
// 所以这里两种运行时都支持：node:sqlite 的 prepare() 和 bun:sqlite 的 query() 用法一致。
const isBun = typeof Bun !== 'undefined'
const sqlite: any = isBun ? await import('bun:sqlite') : await import('node:sqlite')
const raw: any = isBun ? new sqlite.Database(DB_PATH, { create: true }) : new sqlite.DatabaseSync(DB_PATH)

export const db = {
  exec: (sql: string) => raw.exec(sql),
  query: (sql: string) => (isBun ? raw.query(sql) : raw.prepare(sql)),
}

db.exec('PRAGMA journal_mode = WAL')
db.exec('PRAGMA foreign_keys = ON')
db.exec('PRAGMA busy_timeout = 8000')

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  color TEXT NOT NULL DEFAULT '#2f6fed'
);
CREATE TABLE IF NOT EXISTS correspondents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS document_types (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  page_count INTEGER NOT NULL DEFAULT 0,
  ocr_pages INTEGER NOT NULL DEFAULT 0,
  confidence REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT NOT NULL DEFAULT '',
  progress INTEGER NOT NULL DEFAULT 0,
  correspondent_id INTEGER REFERENCES correspondents(id) ON DELETE SET NULL,
  document_type_id INTEGER REFERENCES document_types(id) ON DELETE SET NULL,
  added_at TEXT NOT NULL,
  modified_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS document_tags (
  document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (document_id, tag_id)
);
CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  field TEXT NOT NULL,
  operator TEXT NOT NULL,
  value TEXT NOT NULL,
  assign_tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE,
  assign_correspondent_id INTEGER REFERENCES correspondents(id) ON DELETE SET NULL,
  assign_document_type_id INTEGER REFERENCES document_types(id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER REFERENCES documents(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
  title, content, meta, tokenize='unicode61 remove_diacritics 2'
);
`)

// ---------------------------------------------------------------- 小工具

export const now = () => new Date().toISOString()
export const newToken = () => randomBytes(24).toString('hex')
export const checksum = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export function hashPassword(password: string) {
  const salt = randomBytes(16)
  const key = scryptSync(password, salt, 64)
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`
}

export function verifyPassword(password: string, stored: string) {
  const [scheme, saltHex, keyHex] = stored.split('$')
  if (scheme !== 'scrypt' || !saltHex || !keyHex) return false
  const key = scryptSync(password, Buffer.from(saltHex, 'hex'), 64)
  const want = Buffer.from(keyHex, 'hex')
  return key.length === want.length && timingSafeEqual(key, want)
}

// ---------------------------------------------------------------- 中文分词

const CJK = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/
const CJK_RUN = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+|[^\s\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+/g

/** 入库用：汉字逐字切开，其余保持原样（unicode61 会自己小写和去标点）。 */
export function segment(text: string) {
  let out = ''
  for (const ch of text) out += CJK.test(ch) ? ` ${ch} ` : ch
  return out.replace(/\s+/g, ' ').trim()
}

/** Tesseract 的中文模型会在词之间插空格，存之前去掉，免得正文里全是空格。 */
export function tidyContent(text: string) {
  return text
    .replace(/(?<=[\u3400-\u9FFF])\s+(?=[\u3400-\u9FFF])/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 把用户输入变成 FTS5 的 MATCH 表达式；返回 null 表示没有可搜的词。 */
export function buildMatch(query: string): string | null {
  const parts: string[] = []
  for (const run of query.match(CJK_RUN) ?? []) {
    if (CJK.test(run)) {
      parts.push(`"${[...run].join(' ')}"`)
    } else {
      const word = run.replace(/["'()*:^-]/g, '')
      if (word) parts.push(`"${word}"*`)
    }
  }
  return parts.length ? parts.join(' AND ') : null
}

function escapeHtml(text: string) {
  return text.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!)
}

/** 在正文里找命中位置，截一段出来并把命中的词标出来。 */
export function makeSnippet(content: string, query: string, radius = 60) {
  const terms = (query.match(CJK_RUN) ?? []).filter(Boolean)
  const lower = content.toLowerCase()
  let at = -1
  for (const term of terms) {
    const found = lower.indexOf(term.toLowerCase())
    if (found >= 0 && (at < 0 || found < at)) at = found
  }
  if (at < 0) return { text: content.slice(0, radius * 2), html: escapeHtml(content.slice(0, radius * 2)) }
  const start = Math.max(0, at - radius)
  const end = Math.min(content.length, at + radius * 2)
  const piece = content.slice(start, end)
  let html = escapeHtml(piece)
  for (const term of terms) {
    const safe = escapeHtml(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (!safe) continue
    html = html.replace(new RegExp(safe, 'gi'), (hit) => `<mark>${hit}</mark>`)
  }
  return {
    text: (start > 0 ? '…' : '') + piece + (end < content.length ? '…' : ''),
    html: (start > 0 ? '…' : '') + html + (end < content.length ? '…' : ''),
  }
}

// ---------------------------------------------------------------- 认证

export const users = () => db.query('SELECT id, username, created_at FROM users ORDER BY id').all() as any[]
export const userCount = () => (db.query('SELECT COUNT(*) AS n FROM users').get() as any).n as number

export function findUser(username: string) {
  return db.query('SELECT * FROM users WHERE username = ?').get(username) as any
}

export function createUser(username: string, password: string) {
  const info = db
    .query('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)')
    .run(username, hashPassword(password), now())
  return { id: Number(info.lastInsertRowid), username }
}

export function createSession(userId: number) {
  const token = newToken()
  db.query('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').run(token, userId, now())
  return token
}

export function sessionUser(token: string) {
  if (!token) return null
  return (
    (db
      .query('SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?')
      .get(token) as any) ?? null
  )
}

export function dropSession(token: string) {
  db.query('DELETE FROM sessions WHERE token = ?').run(token)
}

// ---------------------------------------------------------------- 标签 / 通讯方 / 类型

const KINDS = {
  tags: { table: 'tags', columns: 'id, name, color' },
  correspondents: { table: 'correspondents', columns: 'id, name' },
  types: { table: 'document_types', columns: 'id, name' },
} as const

export type Kind = keyof typeof KINDS

export function listKind(kind: Kind) {
  const { table, columns } = KINDS[kind]
  const used =
    kind === 'tags'
      ? '(SELECT COUNT(*) FROM document_tags WHERE tag_id = t.id) AS documentCount'
      : `(SELECT COUNT(*) FROM documents WHERE ${kind === 'types' ? 'document_type_id' : 'correspondent_id'} = t.id) AS documentCount`
  return db.query(`SELECT t.${columns}, ${used} FROM ${table} t ORDER BY t.name COLLATE NOCASE`).all() as any[]
}

export function createKind(kind: Kind, name: string, color?: string) {
  const { table } = KINDS[kind]
  const info =
    kind === 'tags'
      ? db.query('INSERT INTO tags (name, color) VALUES (?, ?)').run(name, color || '#2f6fed')
      : db.query(`INSERT INTO ${table} (name) VALUES (?)`).run(name)
  return { id: Number(info.lastInsertRowid), name, color: color || '#2f6fed' }
}

export function updateKind(kind: Kind, id: number, patch: { name?: string; color?: string }) {
  const { table } = KINDS[kind]
  const row = db.query(`SELECT * FROM ${table} WHERE id = ?`).get(id) as any
  if (!row) return null
  const name = patch.name ?? row.name
  if (kind === 'tags') db.query('UPDATE tags SET name = ?, color = ? WHERE id = ?').run(name, patch.color ?? row.color, id)
  else db.query(`UPDATE ${table} SET name = ? WHERE id = ?`).run(name, id)
  return db.query(`SELECT * FROM ${table} WHERE id = ?`).get(id) as any
}

export function deleteKind(kind: Kind, id: number) {
  const { table } = KINDS[kind]
  db.query(`DELETE FROM ${table} WHERE id = ?`).run(id)
}

export function findKindByName(kind: Kind, name: string) {
  const { table } = KINDS[kind]
  return (db.query(`SELECT * FROM ${table} WHERE name = ?`).get(name) as any) ?? null
}

export function ensureKind(kind: Kind, name: string) {
  return findKindByName(kind, name) ?? createKind(kind, name)
}

// ---------------------------------------------------------------- 文档

function documentTags(id: number) {
  return db
    .query('SELECT t.id, t.name, t.color FROM document_tags dt JOIN tags t ON t.id = dt.tag_id WHERE dt.document_id = ? ORDER BY t.name COLLATE NOCASE')
    .all(id) as any[]
}

function hydrate(row: any, query = '') {
  const tags = documentTags(row.id)
  const correspondent = row.correspondent_id
    ? (db.query('SELECT id, name FROM correspondents WHERE id = ?').get(row.correspondent_id) as any)
    : null
  const documentType = row.document_type_id
    ? (db.query('SELECT id, name FROM document_types WHERE id = ?').get(row.document_type_id) as any)
    : null
  const snippet = query ? makeSnippet(row.content ?? '', query) : null
  return {
    id: row.id,
    title: row.title,
    originalFilename: row.original_filename,
    mime: row.mime,
    size: row.size,
    checksum: row.checksum,
    status: row.status,
    error: row.error,
    progress: row.progress,
    pageCount: row.page_count,
    ocrPages: row.ocr_pages,
    confidence: row.confidence,
    addedAt: row.added_at,
    modifiedAt: row.modified_at,
    tags,
    correspondent,
    documentType,
    contentLength: (row.content ?? '').length,
    ...(snippet ? { snippet } : {}),
  }
}

export function getDocument(id: number) {
  const row = db.query('SELECT * FROM documents WHERE id = ?').get(id) as any
  return row ? { ...hydrate(row), content: row.content ?? '' } : null
}

export function getDocumentRow(id: number) {
  return (db.query('SELECT * FROM documents WHERE id = ?').get(id) as any) ?? null
}

export interface ListFilter {
  query?: string
  tagId?: number
  correspondentId?: number
  typeId?: number
  status?: string
}

export function listDocuments(filter: ListFilter = {}) {
  const query = (filter.query ?? '').trim()
  const match = query ? buildMatch(query) : null
  let rows: any[] = []
  let how = 'all'
  if (match) {
    try {
      // MATCH 和 bm25() 都只认表名，不能用别名（用了会报 no such column）。
      rows = db
        .query(
          `SELECT d.*, bm25(documents_fts, 4.0, 1.0, 2.0) AS rank
           FROM documents_fts JOIN documents d ON d.id = documents_fts.rowid
           WHERE documents_fts MATCH ? ORDER BY rank, d.id DESC`,
        )
        .all(match) as any[]
      how = 'fulltext'
    } catch {
      rows = []
    }
    if (rows.length === 0) {
      // 全文索引没命中（或表达式不被接受）时退到模糊匹配，保证「搜得到」。
      const like = `%${query.replace(/[%_]/g, (c) => `\\${c}`)}%`
      rows = db
        .query(
          `SELECT * FROM documents
           WHERE title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR original_filename LIKE ? ESCAPE '\\'
           ORDER BY id DESC`,
        )
        .all(like, like, like) as any[]
      how = 'like'
    }
  } else {
    rows = db.query('SELECT * FROM documents ORDER BY id DESC').all() as any[]
  }

  let documents = rows.map((row) => hydrate(row, query))
  if (filter.tagId) documents = documents.filter((doc) => doc.tags.some((tag: any) => tag.id === filter.tagId))
  if (filter.correspondentId) documents = documents.filter((doc) => doc.correspondent?.id === filter.correspondentId)
  if (filter.typeId) documents = documents.filter((doc) => doc.documentType?.id === filter.typeId)
  if (filter.status) documents = documents.filter((doc) => doc.status === filter.status)
  return { documents, how }
}

export function createDocument(input: {
  title: string
  originalFilename: string
  storedName: string
  mime: string
  size: number
  checksum: string
}) {
  const stamp = now()
  const info = db
    .query(
      `INSERT INTO documents (title, original_filename, stored_name, mime, size, checksum, status, added_at, modified_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    )
    .run(input.title, input.originalFilename, input.storedName, input.mime, input.size, input.checksum, stamp, stamp)
  return Number(info.lastInsertRowid)
}

export function findByChecksum(checksumValue: string) {
  return (db.query('SELECT * FROM documents WHERE checksum = ?').get(checksumValue) as any) ?? null
}

export function setDocumentStatus(id: number, patch: { status?: string; error?: string; progress?: number }) {
  const row = getDocumentRow(id)
  if (!row) return
  db.query('UPDATE documents SET status = ?, error = ?, progress = ?, modified_at = ? WHERE id = ?').run(
    patch.status ?? row.status,
    patch.error ?? row.error,
    patch.progress ?? row.progress,
    now(),
    id,
  )
}

export function setDocumentText(id: number, input: { content: string; pageCount: number; ocrPages: number; confidence: number }) {
  db.query(
    'UPDATE documents SET content = ?, page_count = ?, ocr_pages = ?, confidence = ?, modified_at = ? WHERE id = ?',
  ).run(input.content, input.pageCount, input.ocrPages, input.confidence, now(), id)
}

export function reindexDocument(id: number) {
  const row = getDocumentRow(id)
  if (!row) return
  const tags = documentTags(id)
  const meta = [
    row.original_filename,
    ...tags.map((tag: any) => tag.name),
    row.correspondent_id ? (db.query('SELECT name FROM correspondents WHERE id = ?').get(row.correspondent_id) as any)?.name : '',
    row.document_type_id ? (db.query('SELECT name FROM document_types WHERE id = ?').get(row.document_type_id) as any)?.name : '',
  ]
    .filter(Boolean)
    .join(' ')
  db.query('DELETE FROM documents_fts WHERE rowid = ?').run(id)
  db.query('INSERT INTO documents_fts (rowid, title, content, meta) VALUES (?, ?, ?, ?)').run(
    id,
    segment(row.title),
    segment(row.content ?? ''),
    segment(meta),
  )
}

export function updateDocument(
  id: number,
  patch: {
    title?: string
    content?: string
    tagIds?: number[]
    correspondentId?: number | null
    documentTypeId?: number | null
  },
) {
  const row = getDocumentRow(id)
  if (!row) return null
  if (patch.title !== undefined) db.query('UPDATE documents SET title = ? WHERE id = ?').run(patch.title, id)
  // 人工校对 OCR 正文：改了正文要重新进索引，否则搜不到改后的字。
  if (patch.content !== undefined) db.query('UPDATE documents SET content = ? WHERE id = ?').run(patch.content, id)
  if (patch.correspondentId !== undefined) {
    db.query('UPDATE documents SET correspondent_id = ? WHERE id = ?').run(patch.correspondentId, id)
  }
  if (patch.documentTypeId !== undefined) {
    db.query('UPDATE documents SET document_type_id = ? WHERE id = ?').run(patch.documentTypeId, id)
  }
  if (patch.tagIds !== undefined) {
    db.query('DELETE FROM document_tags WHERE document_id = ?').run(id)
    for (const tagId of patch.tagIds) {
      db.query('INSERT OR IGNORE INTO document_tags (document_id, tag_id) VALUES (?, ?)').run(id, tagId)
    }
  }
  db.query('UPDATE documents SET modified_at = ? WHERE id = ?').run(now(), id)
  reindexDocument(id)
  return getDocument(id)
}

export function deleteDocument(id: number) {
  const row = getDocumentRow(id)
  if (!row) return null
  db.query('DELETE FROM documents_fts WHERE rowid = ?').run(id)
  db.query('DELETE FROM documents WHERE id = ?').run(id)
  return row
}

export function claimPendingDocument() {
  const row = db.query("SELECT * FROM documents WHERE status = 'pending' ORDER BY id LIMIT 1").get() as any
  if (!row) return null
  const info = db.query("UPDATE documents SET status = 'processing', progress = 0, error = '' WHERE id = ? AND status = 'pending'").run(row.id)
  return info.changes > 0 ? row : null
}

export function recoverStuck() {
  return db.query("UPDATE documents SET status = 'pending' WHERE status = 'processing'").run().changes
}

// ---------------------------------------------------------------- 匹配规则

export function listRules() {
  const rows = db.query('SELECT * FROM rules ORDER BY id').all() as any[]
  const name = (table: string, id: number | null) =>
    id ? ((db.query(`SELECT id, name FROM ${table} WHERE id = ?`).get(id) as any) ?? null) : null
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    field: row.field,
    operator: row.operator,
    value: row.value,
    enabled: row.enabled === 1,
    assignTag: name('tags', row.assign_tag_id),
    assignCorrespondent: name('correspondents', row.assign_correspondent_id),
    assignDocumentType: name('document_types', row.assign_document_type_id),
    createdAt: row.created_at,
  }))
}

export function createRule(input: {
  name: string
  field: string
  operator: string
  value: string
  assignTagId?: number | null
  assignCorrespondentId?: number | null
  assignDocumentTypeId?: number | null
}) {
  const info = db
    .query(
      `INSERT INTO rules (name, field, operator, value, assign_tag_id, assign_correspondent_id, assign_document_type_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.name,
      input.field,
      input.operator,
      input.value,
      input.assignTagId ?? null,
      input.assignCorrespondentId ?? null,
      input.assignDocumentTypeId ?? null,
      now(),
    )
  return Number(info.lastInsertRowid)
}

export function deleteRule(id: number) {
  db.query('DELETE FROM rules WHERE id = ?').run(id)
}

export function ruleRow(id: number) {
  return (db.query('SELECT * FROM rules WHERE id = ?').get(id) as any) ?? null
}

export function ruleMatches(row: any, doc: { title: string; originalFilename: string; content: string }) {
  const source =
    row.field === 'filename' ? doc.originalFilename : row.field === 'title' ? doc.title : doc.content
  const value = String(row.value ?? '')
  if (!value) return false
  switch (row.operator) {
    case 'exact':
      return source.trim().toLowerCase() === value.toLowerCase()
    case 'regex':
      try {
        return new RegExp(value, 'i').test(source)
      } catch {
        return false
      }
    case 'icontains':
      return source.toLowerCase().includes(value.toLowerCase())
    default:
      return source.includes(value)
  }
}

/** 把启用的规则跑在一份文档上，返回实际改了什么。 */
export function applyRules(documentId: number) {
  const row = getDocumentRow(documentId)
  if (!row) return { tags: [] as string[], correspondent: '', documentType: '' }
  const doc = { title: row.title, originalFilename: row.original_filename, content: row.content ?? '' }
  const applied = { tags: [] as string[], correspondent: '', documentType: '' }
  for (const rule of db.query('SELECT * FROM rules WHERE enabled = 1 ORDER BY id').all() as any[]) {
    if (!ruleMatches(rule, doc)) continue
    if (rule.assign_tag_id) {
      const before = documentTags(documentId).length
      db.query('INSERT OR IGNORE INTO document_tags (document_id, tag_id) VALUES (?, ?)').run(documentId, rule.assign_tag_id)
      if (documentTags(documentId).length > before) {
        const tag = db.query('SELECT name FROM tags WHERE id = ?').get(rule.assign_tag_id) as any
        if (tag) applied.tags.push(tag.name)
      }
    }
    if (rule.assign_correspondent_id && !row.correspondent_id) {
      db.query('UPDATE documents SET correspondent_id = ? WHERE id = ?').run(rule.assign_correspondent_id, documentId)
      row.correspondent_id = rule.assign_correspondent_id
      const item = db.query('SELECT name FROM correspondents WHERE id = ?').get(rule.assign_correspondent_id) as any
      if (item) applied.correspondent = item.name
    }
    if (rule.assign_document_type_id && !row.document_type_id) {
      db.query('UPDATE documents SET document_type_id = ? WHERE id = ?').run(rule.assign_document_type_id, documentId)
      row.document_type_id = rule.assign_document_type_id
      const item = db.query('SELECT name FROM document_types WHERE id = ?').get(rule.assign_document_type_id) as any
      if (item) applied.documentType = item.name
    }
  }
  if (applied.tags.length || applied.correspondent || applied.documentType) {
    db.query('UPDATE documents SET modified_at = ? WHERE id = ?').run(now(), documentId)
    reindexDocument(documentId)
  }
  return applied
}

// ---------------------------------------------------------------- 日志

export function log(documentId: number | null, message: string) {
  db.query('INSERT INTO logs (document_id, message, created_at) VALUES (?, ?, ?)').run(documentId, message, now())
}

export function recentLogs(limit = 50) {
  return db.query('SELECT l.*, d.title FROM logs l LEFT JOIN documents d ON d.id = l.document_id ORDER BY l.id DESC LIMIT ?').all(limit) as any[]
}

export function counts() {
  const one = (sql: string) => (db.query(sql).get() as any).n as number
  return {
    documents: one('SELECT COUNT(*) AS n FROM documents'),
    done: one("SELECT COUNT(*) AS n FROM documents WHERE status = 'done'"),
    pending: one("SELECT COUNT(*) AS n FROM documents WHERE status IN ('pending','processing')"),
    failed: one("SELECT COUNT(*) AS n FROM documents WHERE status = 'failed'"),
    tags: one('SELECT COUNT(*) AS n FROM tags'),
    correspondents: one('SELECT COUNT(*) AS n FROM correspondents'),
    documentTypes: one('SELECT COUNT(*) AS n FROM document_types'),
    rules: one('SELECT COUNT(*) AS n FROM rules'),
    users: one('SELECT COUNT(*) AS n FROM users'),
  }
}
