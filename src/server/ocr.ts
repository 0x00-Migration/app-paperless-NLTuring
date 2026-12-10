// OCR 与页面渲染：全程 WASM，不依赖任何原生程序。
//
//   PDF/图片 ──mupdf(WASM)──▶ 每页 300 DPI 灰度位图 ──Tesseract(WASM)──▶ 文本
//                │
//                └─ 页面自带文字层时直接取文字，不做 OCR（原项目也是这样）
//
// 两个库都在进程内直接驱动，不走 tesseract.js 的 worker_threads：
// 打包成单个 bundle 之后 worker 脚本和 node_modules 都找不到了，
// 而两个库的 wasm 都支持用模块参数（wasmBinary / locateFile）直接喂进去。
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'

/** 随包资源目录：源码里是 <项目>/vendor，构建后是 <包>/backend/vendor。 */
function findAssets(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  for (const rel of ['vendor', '../vendor', '../../vendor']) {
    const dir = join(here, rel)
    if (existsSync(join(dir, 'mupdf', 'mupdf-wasm.wasm'))) return dir
  }
  throw new Error(`找不到随包的 OCR 资源目录（从 ${here} 向上找 vendor/）`)
}

export const ASSETS = findAssets()

export const BUNDLED_LANGS = ['chi_sim', 'eng']

// ---------------------------------------------------------------- mupdf

let mupdfPromise: Promise<any> | null = null

/** mupdf 的 wasm 用 `new URL(..., import.meta.url)` 找自己；打包后那个位置没有文件，
 *  所以在加载前把 wasm 的字节直接塞给它。 */
export function loadMupdf(): Promise<any> {
  if (!mupdfPromise) {
    const dir = join(ASSETS, 'mupdf')
    ;(globalThis as any).$libmupdf_wasm_Module = {
      wasmBinary: readFileSync(join(dir, 'mupdf-wasm.wasm')),
      locateFile: (file: string) => join(dir, file),
      print: () => {},
      printErr: () => {},
    }
    mupdfPromise = import(pathToFileURL(join(dir, 'mupdf.js')).href)
  }
  return mupdfPromise
}

// ---------------------------------------------------------------- Tesseract

let tessPromise: Promise<{ tess: any; variant: string }> | null = null

/** 先试 SIMD 版，机器不支持再退到普通版。 */
function loadTesseract(): Promise<{ tess: any; variant: string }> {
  if (!tessPromise) {
    tessPromise = (async () => {
      const dir = join(ASSETS, 'tesseract')
      let lastError: unknown = null
      for (const variant of ['tesseract-core-simd-lstm', 'tesseract-core-lstm']) {
        try {
          const mod = await import(pathToFileURL(join(dir, `${variant}.cjs`)).href)
          const create = mod.default?.default ?? mod.default ?? mod
          const wasmBinary = readFileSync(join(dir, `${variant}.wasm`))
          const tess = await create({ wasmBinary, print: () => {}, printErr: () => {} })
          if (typeof tess?.TessBaseAPI !== 'function') throw new Error(`${variant} 没有导出 TessBaseAPI`)
          return { tess, variant }
        } catch (error) {
          lastError = error
        }
      }
      throw new Error(`Tesseract 核心加载失败：${String((lastError as Error)?.message ?? lastError)}`)
    })()
  }
  return tessPromise
}

const state = {
  api: null as any,
  langs: '',
  variant: '',
}

export const ocrStatus = () => ({
  engine: 'Tesseract（WASM）',
  variant: state.variant,
  langs: state.langs,
  ready: state.api !== null,
  bundledLangs: BUNDLED_LANGS,
  renderer: 'MuPDF（WASM）',
})

async function ensureApi(langs: string) {
  const { tess, variant } = await loadTesseract()
  if (state.api && state.langs === langs) return { tess, api: state.api }
  if (state.api) {
    try {
      state.api.End()
    } catch {}
    state.api = null
    state.langs = ''
  }
  for (const lang of langs.split('+').filter(Boolean)) {
    const file = join(ASSETS, 'tessdata', `${lang}.traineddata.gz`)
    if (!existsSync(file)) throw new Error(`没有随包的语言包：${lang}`)
    tess.FS.writeFile(`/${lang}.traineddata`, new Uint8Array(gunzipSync(readFileSync(file))))
  }
  const api = new tess.TessBaseAPI()
  const status = api.Init(null, langs, 1 /* LSTM_ONLY */, null)
  if (status === -1) {
    try {
      api.End()
    } catch {}
    throw new Error(`Tesseract 初始化失败（语言 ${langs}）`)
  }
  api.SetVariable('tessedit_pageseg_mode', '3') // 自动分页
  state.api = api
  state.langs = langs
  state.variant = variant
  return { tess, api }
}

/** 预热：把引擎和语言包加载好，免得第一份文档等在启动上。 */
export async function warmUp(langs = 'chi_sim+eng') {
  try {
    await loadMupdf()
    await ensureApi(langs)
    return { ok: true as const }
  } catch (error) {
    return { ok: false as const, error: String((error as Error)?.message ?? error) }
  }
}

/** 把灰度位图写成 PGM（P5）交给 Leptonica 解码。
 *  这个核心没有导出堆视图（HEAPU8），所以走它的内存文件系统而不是裸指针；
 *  PGM 不需要压缩，比 PNG 快，也不用 bmp-js 那种额外依赖。 */
/** 分页模式：先自动分页；识别出来几乎没字时，换「整块文字」和「稀疏文字」再试一次。 */
const PSM_SEQUENCE = ['3', '6', '11']

function recognize(tess: any, api: any, pixels: Uint8Array, width: number, height: number, stride: number) {
  const header = new TextEncoder().encode(`P5
${width} ${height}
255
`)
  const pgm = new Uint8Array(header.length + width * height)
  pgm.set(header, 0)
  if (stride === width) {
    pgm.set(pixels.subarray(0, width * height), header.length)
  } else {
    for (let y = 0; y < height; y++) {
      pgm.set(pixels.subarray(y * stride, y * stride + width), header.length + y * width)
    }
  }
  tess.FS.writeFile('/input', pgm)

  const length = (text: string) => text.replace(/\s+/g, '').length
  let best = { text: '', confidence: 0 }
  for (const psm of PSM_SEQUENCE) {
    api.SetVariable('tessedit_pageseg_mode', psm)
    const status = api.SetImageFile(1, 0)
    if (status === 1) throw new Error('Tesseract 读不了这一页的位图')
    api.Recognize(null)
    const text = api.GetUTF8Text() ?? ''
    const confidence = api.MeanTextConf()
    api.Clear()
    const candidate = { text, confidence: Number.isFinite(confidence) ? confidence : 0 }
    if (length(candidate.text) > length(best.text)) best = candidate
    // 默认模式已经认出不少字就不再折腾，免得空白页白跑两遍。
    if (length(best.text) >= 16) break
  }
  api.SetVariable('tessedit_pageseg_mode', PSM_SEQUENCE[0])
  return best
}

// ---------------------------------------------------------------- 渲染

/** 页面按 dpi 渲染成位图；页特别大时按总像素封顶，免得内存爆掉。 */
function zoomFor(bounds: number[], dpi: number, maxPixels = 12_000_000) {
  const widthPt = Math.max(1, bounds[2] - bounds[0])
  const heightPt = Math.max(1, bounds[3] - bounds[1])
  const wanted = dpi / 72
  const capped = Math.sqrt(maxPixels / (widthPt * heightPt))
  return Math.max(0.5, Math.min(wanted, capped))
}

function openDocument(mupdf: any, bytes: Uint8Array, mime: string) {
  return mupdf.Document.openDocument(bytes, mime)
}

// ---------------------------------------------------------------- 对外接口

export interface PageResult {
  text: string
  confidence: number
  method: 'text' | 'ocr'
}

export interface ExtractResult {
  pageCount: number
  pages: PageResult[]
  title: string
  author: string
}

export interface ExtractOptions {
  langs?: string
  dpi?: number
  /** 页面文字层里的有效字符数超过这个值就不 OCR。 */
  minTextChars?: number
  onPage?: (done: number, total: number) => void
}

/** 取出整份文档的文本：有文字层直接用，没有（扫描件）才逐页 OCR。 */
export async function extractText(bytes: Uint8Array, mime: string, options: ExtractOptions = {}): Promise<ExtractResult> {
  const mupdf = await loadMupdf()
  const langs = options.langs ?? 'chi_sim+eng'
  const dpi = options.dpi ?? 300
  const minTextChars = options.minTextChars ?? 24
  const doc = openDocument(mupdf, bytes, mime)
  try {
    const pageCount = doc.countPages()
    const pages: PageResult[] = []
    for (let index = 0; index < pageCount; index++) {
      const page = doc.loadPage(index)
      try {
        let text = ''
        try {
          const structured = page.toStructuredText('preserve-whitespace')
          text = structured.asText() ?? ''
          structured.destroy?.()
        } catch {
          text = ''
        }
        if (text.replace(/\s+/g, '').length >= minTextChars) {
          pages.push({ text: text.trim(), confidence: 100, method: 'text' })
        } else {
          const { tess, api } = await ensureApi(langs)
          const zoom = zoomFor(page.getBounds(), dpi)
          const pix = page.toPixmap(mupdf.Matrix.scale(zoom, zoom), mupdf.ColorSpace.DeviceGray, false, true)
          try {
            const result = recognize(tess, api, pix.getPixels(), pix.getWidth(), pix.getHeight(), pix.getStride())
            pages.push({ text: result.text.trim(), confidence: result.confidence, method: 'ocr' })
          } finally {
            pix.destroy()
          }
        }
      } finally {
        page.destroy()
      }
      options.onPage?.(index + 1, pageCount)
    }
    return {
      pageCount,
      pages,
      title: doc.getMetaData('info:Title') ?? '',
      author: doc.getMetaData('info:Author') ?? '',
    }
  } finally {
    doc.destroy()
  }
}

/** 渲染一页成 PNG，给界面做预览用。 */
export async function renderPage(bytes: Uint8Array, mime: string, index: number, dpi = 110): Promise<Uint8Array> {
  const mupdf = await loadMupdf()
  const doc = openDocument(mupdf, bytes, mime)
  try {
    const pageCount = doc.countPages()
    if (index < 0 || index >= pageCount) throw new Error(`没有第 ${index + 1} 页（共 ${pageCount} 页）`)
    const page = doc.loadPage(index)
    try {
      const zoom = zoomFor(page.getBounds(), dpi, 6_000_000)
      const pix = page.toPixmap(mupdf.Matrix.scale(zoom, zoom), mupdf.ColorSpace.DeviceRGB, false, true)
      try {
        return pix.asPNG()
      } finally {
        pix.destroy()
      }
    } finally {
      page.destroy()
    }
  } finally {
    doc.destroy()
  }
}

/** 页数与尺寸，不渲染，用来在上传后立刻给个答复。 */
export async function describeDocument(bytes: Uint8Array, mime: string) {
  const mupdf = await loadMupdf()
  const doc = openDocument(mupdf, bytes, mime)
  try {
    const pageCount = doc.countPages()
    const page = doc.loadPage(0)
    try {
      const bounds = page.getBounds()
      return {
        pageCount,
        width: Math.round(bounds[2] - bounds[0]),
        height: Math.round(bounds[3] - bounds[1]),
        title: doc.getMetaData('info:Title') ?? '',
        author: doc.getMetaData('info:Author') ?? '',
        format: doc.getMetaData('format') ?? '',
      }
    } finally {
      page.destroy()
    }
  } finally {
    doc.destroy()
  }
}
