// 导入流水线：上传 → 排队 → 提取文字（文字层 / OCR）→ 应用匹配规则 → 建全文索引。
// 和原项目一样，处理不放在请求里做，而是由独立的进程从队列里取任务。
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { extractText } from './ocr.js'
import * as store from './db.js'

export const filePath = (storedName: string) => join(store.FILES_DIR, storedName)

export const DEFAULT_LANGS = process.env.PAPERLESS_OCR_LANGS || 'chi_sim+eng'

export async function processDocument(id: number, langs = DEFAULT_LANGS) {
  const row = store.getDocumentRow(id)
  if (!row) return
  store.setDocumentStatus(id, { status: 'processing', error: '', progress: 0 })
  store.log(id, '开始处理')
  try {
    const bytes = new Uint8Array(readFileSync(filePath(row.stored_name)))
    const result = await extractText(bytes, row.mime, {
      langs,
      onPage: (done, total) => store.setDocumentStatus(id, { progress: Math.round((done / total) * 100) }),
    })
    const content = store.tidyContent(result.pages.map((page) => page.text).filter(Boolean).join('\n\n'))
    const ocrPages = result.pages.filter((page) => page.method === 'ocr').length
    const confidence = result.pages.length
      ? Math.round((result.pages.reduce((sum, page) => sum + page.confidence, 0) / result.pages.length) * 10) / 10
      : 0
    store.setDocumentText(id, { content, pageCount: result.pageCount, ocrPages, confidence })
    const applied = store.applyRules(id)
    store.reindexDocument(id)
    store.setDocumentStatus(id, { status: 'done', progress: 100, error: '' })
    const notes = [`${result.pageCount} 页`, ocrPages ? `其中 ${ocrPages} 页做了 OCR` : '直接用了文字层']
    if (applied.tags.length) notes.push(`规则打上标签：${applied.tags.join('、')}`)
    if (applied.correspondent) notes.push(`规则指定通讯方：${applied.correspondent}`)
    if (applied.documentType) notes.push(`规则指定类型：${applied.documentType}`)
    store.log(id, `处理完成（${notes.join('；')}）`)
  } catch (error) {
    const message = String((error as Error)?.message || error).split('\n')[0]
    store.setDocumentStatus(id, { status: 'failed', error: message })
    store.log(id, `处理失败：${message}`)
  }
}

/** 队列循环：取一条、处理一条。OCR 是同步的 WASM 调用，所以放在独立进程里跑。 */
export async function runWorkerLoop(stopping: () => boolean) {
  while (!stopping()) {
    const row = store.claimPendingDocument()
    if (!row) {
      await new Promise((resolve) => setTimeout(resolve, 600))
      continue
    }
    await processDocument(row.id)
  }
}

export function saveOriginal(id: number, bytes: Uint8Array, extension: string) {
  const storedName = `${id}${extension}`
  writeFileSync(join(store.FILES_DIR, storedName), bytes)
  store.db.query('UPDATE documents SET stored_name = ? WHERE id = ?').run(storedName, id)
  return storedName
}
