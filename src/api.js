// 后端接口的薄封装：统一带 token、统一把错误变成可显示的文字。
const TOKEN_KEY = 'paperless.token'

export function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? ''
  } catch {
    return ''
  }
}

export function setToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token)
    else localStorage.removeItem(TOKEN_KEY)
  } catch {}
}

async function request(method, path, body, headers = {}) {
  const token = getToken()
  const init = { method, headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) } }
  if (body !== undefined) {
    if (body instanceof Uint8Array || body instanceof Blob) {
      init.body = body
    } else {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
  }
  const response = await fetch(path, init)
  const text = await response.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = { error: text }
  }
  if (!response.ok) {
    const error = new Error(data?.error || `请求失败（${response.status}）`)
    error.status = response.status
    throw error
  }
  return data
}

function qs(params) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

export const api = {
  setupState: () => request('GET', '/api/setup'),
  setup: (payload) => request('POST', '/api/setup', payload),
  login: (payload) => request('POST', '/api/auth/login', payload),
  logout: () => request('POST', '/api/auth/logout'),
  me: () => request('GET', '/api/auth/me'),

  documents: (params = {}) => request('GET', `/api/documents${qs(params)}`),
  document: (id) => request('GET', `/api/documents/${id}`),
  updateDocument: (id, patch) => request('PATCH', `/api/documents/${id}`, patch),
  deleteDocument: (id) => request('DELETE', `/api/documents/${id}`),
  reprocess: (id) => request('POST', `/api/documents/${id}/reprocess`),
  uploadBytes: (filename, bytes) =>
    request('POST', `/api/documents${qs({ filename })}`, bytes, { 'x-filename': encodeURIComponent(filename) }),
  uploadBase64: (payload) => request('POST', '/api/documents/base64', payload),
  importPath: (path) => request('POST', '/api/documents/import-path', { path }),
  importSample: (name) => request('POST', '/api/documents/sample', { name }),

  kind: (kind) => request('GET', `/api/${kind}`),
  createKind: (kind, payload) => request('POST', `/api/${kind}`, payload),
  updateKind: (kind, id, payload) => request('PATCH', `/api/${kind}/${id}`, payload),
  deleteKind: (kind, id) => request('DELETE', `/api/${kind}/${id}`),

  rules: () => request('GET', '/api/rules'),
  createRule: (payload) => request('POST', '/api/rules', payload),
  deleteRule: (id) => request('DELETE', `/api/rules/${id}`),
  applyRule: (id) => request('POST', `/api/rules/${id}/apply`),

  status: () => request('GET', '/api/status'),
  logs: (limit = 40) => request('GET', `/api/logs${qs({ limit })}`),

  pageUrl: (id, page, dpi = 110) => `/api/documents/${id}/pages/${page}.png${qs({ token: getToken(), dpi })}`,
  downloadUrl: (id) => `/api/documents/${id}/download${qs({ token: getToken() })}`,
}
