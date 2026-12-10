import { createServer } from 'node:http'
import {
  FILLER_ROUTES,
  HELLO_HTML,
  buildCreatedUser,
  buildItemHtml,
  buildItemJson,
  buildItemText,
  buildUserPayload,
  checkFresh,
  computeSharedETagWithLength,
  getEnvConfig,
  negotiateFormat,
  readNodeJsonBody,
} from '../shared.mjs'

const { port, host, mode } = getEnvConfig()
const isParity = mode === 'parity'

// Register identical 20-route table (O(1) static Map + O(1) prefix-indexed param Map)
const staticGet = new Map()
const staticPost = new Map()
const dynamicGet = new Map()
const dynamicPost = new Map()
const dynamicDelete = new Map()

function parseFields(qs) {
  if (!qs) return null
  const parts = qs.split('&')
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (p.startsWith('fields=')) {
      return decodeURIComponent(p.slice(7))
    }
  }
  return null
}

function sendResponse(req, res, status, contentType, body, extraHeaders) {
  const isHead = req.method === 'HEAD'
  const headers = extraHeaders ? { ...extraHeaders } : {}
  const byteLen = body === null ? 0 : Buffer.byteLength(body, 'utf8')

  if (isParity) {
    headers['x-powered-by'] = 'node'
  }

  if (isParity && status >= 200 && status < 300 && status !== 204 && body !== null) {
    const tag = computeSharedETagWithLength(body, byteLen)
    headers.etag = tag

    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      (req.headers['if-none-match'] !== undefined || req.headers['if-modified-since'] !== undefined)
    ) {
      if (checkFresh(req.headers, tag)) {
        const kept = { etag: tag, 'x-powered-by': 'node' }
        if (headers.vary) kept.vary = headers.vary
        res.writeHead(304, kept)
        res.end()
        return
      }
    }
  }

  if (status !== 204 && status !== 304) {
    if (contentType) headers['content-type'] = contentType
    headers['content-length'] = String(byteLen)
  }

  res.writeHead(status, headers)
  if (isHead || status === 204 || status === 304 || body === null) {
    res.end()
  } else {
    res.end(body)
  }
}

for (const r of FILLER_ROUTES) {
  if (!r.path.includes(':')) {
    const handler = (req, res) =>
      sendResponse(
        req,
        res,
        r.method === 'POST' ? 201 : 200,
        'application/json; charset=utf-8',
        JSON.stringify({ route: r.path }),
      )
    if (r.method === 'GET') staticGet.set(r.path, handler)
    else if (r.method === 'POST') staticPost.set(r.path, handler)
  } else {
    const prefix = r.path.slice(0, r.path.indexOf(':'))
    const handler = (req, res, param) => {
      if (r.method === 'DELETE') {
        sendResponse(req, res, 204, null, null)
        return
      }
      sendResponse(
        req,
        res,
        r.method === 'POST' ? 201 : 200,
        'application/json; charset=utf-8',
        JSON.stringify({ route: r.path, param }),
      )
    }
    if (r.method === 'GET') dynamicGet.set(prefix, handler)
    else if (r.method === 'POST') dynamicPost.set(prefix, handler)
    else if (r.method === 'DELETE') dynamicDelete.set(prefix, handler)
  }
}

staticGet.set('/health', (req, res) =>
  sendResponse(req, res, 200, 'text/plain; charset=utf-8', 'ok'),
)

staticGet.set('/', (req, res) =>
  sendResponse(req, res, 200, 'text/html; charset=utf-8', HELLO_HTML),
)

staticPost.set('/api/users', async (req, res) => {
  const body = await readNodeJsonBody(req)
  sendResponse(
    req,
    res,
    201,
    'application/json; charset=utf-8',
    JSON.stringify(buildCreatedUser(body)),
  )
})

dynamicGet.set('/api/users/', (req, res, id, qs) => {
  const payload = JSON.stringify(buildUserPayload(id, parseFields(qs)))
  sendResponse(req, res, 200, 'application/json; charset=utf-8', payload)
})

dynamicGet.set('/api/items/', (req, res, id) => {
  const matched = negotiateFormat(req.headers.accept)
  const vary = { vary: 'Accept' }
  if (matched === 'application/json') {
    sendResponse(
      req,
      res,
      200,
      'application/json; charset=utf-8',
      JSON.stringify(buildItemJson(id)),
      vary,
    )
  } else if (matched === 'text/html') {
    sendResponse(req, res, 200, 'text/html; charset=utf-8', buildItemHtml(id), vary)
  } else if (matched === 'text/plain') {
    sendResponse(req, res, 200, 'text/plain; charset=utf-8', buildItemText(id), vary)
  } else {
    sendResponse(req, res, 406, 'text/plain; charset=utf-8', 'Not Acceptable', vary)
  }
})

dynamicGet.set('/api/lean/users/', (req, res, id, qs) => {
  const payload = JSON.stringify(buildUserPayload(id, parseFields(qs)))
  sendResponse(req, res, 200, 'application/json; charset=utf-8', payload)
})

const server = createServer((req, res) => {
  const method = req.method === 'HEAD' ? 'GET' : (req.method ?? 'GET')
  const rawUrl = req.url ?? '/'
  const qIdx = rawUrl.indexOf('?')
  const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
  const qs = qIdx === -1 ? '' : rawUrl.slice(qIdx + 1)

  if (method === 'GET') {
    const h = staticGet.get(pathname)
    if (h) {
      h(req, res, qs)
      return
    }
    const lastSlash = pathname.lastIndexOf('/')
    if (lastSlash > 0 && lastSlash < pathname.length - 1) {
      const dh = dynamicGet.get(pathname.slice(0, lastSlash + 1))
      if (dh) {
        const rawParam = pathname.slice(lastSlash + 1)
        const param = rawParam.indexOf('%') === -1 ? rawParam : decodeURIComponent(rawParam)
        dh(req, res, param, qs)
        return
      }
    }
  } else if (method === 'POST') {
    const h = staticPost.get(pathname)
    if (h) {
      void h(req, res, qs)
      return
    }
    const lastSlash = pathname.lastIndexOf('/')
    if (lastSlash > 0 && lastSlash < pathname.length - 1) {
      const dh = dynamicPost.get(pathname.slice(0, lastSlash + 1))
      if (dh) {
        const rawParam = pathname.slice(lastSlash + 1)
        const param = rawParam.indexOf('%') === -1 ? rawParam : decodeURIComponent(rawParam)
        dh(req, res, param, qs)
        return
      }
    }
  } else if (method === 'DELETE') {
    const lastSlash = pathname.lastIndexOf('/')
    if (lastSlash > 0 && lastSlash < pathname.length - 1) {
      const dh = dynamicDelete.get(pathname.slice(0, lastSlash + 1))
      if (dh) {
        const rawParam = pathname.slice(lastSlash + 1)
        const param = rawParam.indexOf('%') === -1 ? rawParam : decodeURIComponent(rawParam)
        dh(req, res, param, qs)
        return
      }
    }
  }

  sendResponse(req, res, 404, 'text/plain; charset=utf-8', 'Not Found')
})

server.listen(port, host, () => {
  console.log(`READY http://${host}:${port}`)
})
