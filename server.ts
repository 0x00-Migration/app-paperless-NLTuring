// 应用入口：API 进程 + 处理进程。
// 原项目是 Django 网页服务 + Celery worker + 导入进程；这里同一个 bundle 用 --worker
// 起成独立子进程专门做 OCR（OCR 是同步的 WASM 调用，放请求里会把界面卡住），
// 子进程起不来时退回在 API 进程里跑，功能不变。
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { handleRequest, runtime } from './src/server/http.js'
import { recoverStuck } from './src/server/db.js'
import { DEFAULT_LANGS, runWorkerLoop } from './src/server/pipeline.js'
import { warmUp } from './src/server/ocr.js'

const IS_WORKER = process.argv.includes('--worker')
const PORT = Number(process.env.PORT ?? 3000)

let stopping = false

async function startWorkerProcess() {
  // 上一个处理进程如果中途被杀，正在处理的那份会停在「处理中」：重新排队。
  const recovered = recoverStuck()
  if (recovered) console.log(`[worker] 把 ${recovered} 份没处理完的文档重新排队`)
  const warm = await warmUp(DEFAULT_LANGS)
  if (!warm.ok) console.log(`[worker] OCR 预热失败：${warm.error}`)
  console.log(`[worker] 已启动 pid=${process.pid}`)
  await runWorkerLoop(() => stopping)
}

function fallbackWorker(reason: string) {
  if (runtime.workerMode === 'in-process') return
  runtime.workerMode = 'in-process'
  runtime.workerError = reason
  const recovered = recoverStuck()
  if (recovered) console.log(`[worker] 把 ${recovered} 份没处理完的文档重新排队`)
  console.log(`[worker] 退回 API 进程内运行（${reason}）`)
  runWorkerLoop(() => stopping).catch((error) => console.error('[worker] 进程内运行出错：', error))
}

function startWorker() {
  const self = fileURLToPath(import.meta.url)
  const child = spawn(process.execPath, [self, '--worker'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  })
  runtime.workerPid = child.pid ?? 0
  let settled = false
  let output = ''
  child.stdout?.on('data', (chunk) => {
    output = (output + String(chunk)).slice(-4000)
    process.stdout.write(`[worker#${child.pid}] ${chunk}`)
  })
  child.stderr?.on('data', (chunk) => {
    output = (output + String(chunk)).slice(-4000)
    process.stderr.write(`[worker#${child.pid}] ${chunk}`)
  })
  child.on('error', (error) => {
    if (settled) return
    settled = true
    fallbackWorker(String((error as Error)?.message || error).split('\n')[0])
  })
  child.on('exit', (code) => {
    if (stopping || settled) return
    settled = true
    fallbackWorker(`worker 子进程退出（${code}）：${output.trim().split('\n').slice(-1)[0] ?? ''}`)
  })
  // 子进程一两秒内没退出就认它；退出或报错则退回进程内。
  setTimeout(() => {
    if (settled) return
    settled = true
    if (child.exitCode === null && child.pid) runtime.workerMode = 'child'
    else fallbackWorker('worker 子进程没能启动')
  }, 1500)
}

/** 两种运行时都监听同一个端口：acdev 的预加载会把 listen() 换成 unix socket。 */
async function listen() {
  if (typeof Bun !== 'undefined') return Bun.serve({ port: PORT, idleTimeout: 120, fetch: handleRequest })

  const { createServer } = await import('node:http')
  const server = createServer(async (req, res) => {
    try {
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) for (const item of value) headers.append(key, item)
        else if (value !== undefined) headers.set(key, value)
      }
      const method = req.method ?? 'GET'
      let body: Buffer | undefined
      if (method !== 'GET' && method !== 'HEAD') {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        body = Buffer.concat(chunks)
      }
      const request = new Request(`http://localhost:${PORT}${req.url ?? '/'}`, { method, headers, body })
      const response = await handleRequest(request)
      const out = Buffer.from(await response.arrayBuffer())
      res.writeHead(response.status, Object.fromEntries(response.headers))
      res.end(out)
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String((error as Error)?.message ?? error) }))
    }
  })
  // 不等 listen 的回调：预加载接管 listen() 后未必会回调，等了反而会卡住启动。
  server.listen(PORT)
  return server
}

async function startApi() {
  const recovered = recoverStuck()
  if (recovered) console.log(`[api] 把 ${recovered} 份没处理完的文档重新排队`)

  startWorker()

  const server = await listen()

  const shutdown = () => {
    stopping = true
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)

  console.log(`[api] 已启动：port=${PORT} worker=${runtime.workerMode}`)
  return server
}

const main = IS_WORKER ? startWorkerProcess() : startApi()
main.catch((error) => {
  console.error('[startup]', error)
  process.exit(1)
})
