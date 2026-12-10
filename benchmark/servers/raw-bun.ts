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
} from '../shared.mjs'

const { port, host, mode } = getEnvConfig()
const isParity = mode === 'parity'

function parseFields(rawUrl: string): string | null {
  const qIdx = rawUrl.indexOf('?')
  if (qIdx === -1) return null
  const qs = rawUrl.slice(qIdx + 1)
  const parts = qs.split('&')
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (p?.startsWith('fields=')) {
      return decodeURIComponent(p.slice(7))
    }
  }
  return null
}

function buildResponse(
  req: Request,
  status: number,
  contentType: string | null,
  body: string | null,
  extraHeaders?: Record<string, string>,
): Response {
  const isHead = req.method === 'HEAD'
  const headers: Record<string, string> = extraHeaders ? { ...extraHeaders } : {}
  const byteLen = body === null ? 0 : Buffer.byteLength(body, 'utf8')

  if (isParity) {
    headers['x-powered-by'] = 'bun'
  }

  if (isParity && status >= 200 && status < 300 && status !== 204 && body !== null) {
    const tag = computeSharedETagWithLength(body, byteLen)
    headers.etag = tag

    if (req.method === 'GET' || req.method === 'HEAD') {
      const inm = req.headers.get('if-none-match')
      const ims = inm === null ? req.headers.get('if-modified-since') : null
      if (inm !== null || ims !== null) {
        const reqHeaders = {
          'if-none-match': inm ?? undefined,
          'if-modified-since': ims ?? undefined,
          'cache-control': req.headers.get('cache-control') ?? undefined,
        }
        if (checkFresh(reqHeaders, tag)) {
          const kept: Record<string, string> = { etag: tag, 'x-powered-by': 'bun' }
          if (headers.vary) kept.vary = headers.vary
          return new Response(null, { status: 304, headers: kept })
        }
      }
    }
  }

  if (status !== 204 && status !== 304) {
    if (contentType) headers['content-type'] = contentType
    headers['content-length'] = String(byteLen)
  }

  const suppress = isHead || status === 204 || status === 304
  return new Response(suppress ? null : body, { status, headers })
}

type BunReq = Request & { params: Record<string, string> }
const routes: Record<string, Record<string, (req: BunReq) => Response | Promise<Response>>> = {}

for (const r of FILLER_ROUTES) {
  if (!routes[r.path]) routes[r.path] = {}
  routes[r.path][r.method] = (req: BunReq) => {
    if (r.method === 'DELETE') {
      return buildResponse(req, 204, null, null)
    }
    return buildResponse(
      req,
      r.method === 'POST' ? 201 : 200,
      'application/json; charset=utf-8',
      JSON.stringify({ route: r.path, params: req.params }),
    )
  }
}

routes['/health'] = {
  GET: (req) => buildResponse(req, 200, 'text/plain; charset=utf-8', 'ok'),
}

const handleRoot = (req: BunReq) => buildResponse(req, 200, 'text/html; charset=utf-8', HELLO_HTML)

routes['/'] = {
  GET: handleRoot,
  HEAD: handleRoot,
}

const handleUser = (req: BunReq) => {
  const payload = JSON.stringify(buildUserPayload(req.params.id ?? '', parseFields(req.url)))
  return buildResponse(req, 200, 'application/json; charset=utf-8', payload)
}

routes['/api/users/:id'] = {
  GET: handleUser,
  HEAD: handleUser,
}

const handleItem = (req: BunReq) => {
  const id = req.params.id ?? ''
  const matched = negotiateFormat(req.headers.get('accept'))
  const vary = { vary: 'Accept' }
  if (matched === 'application/json') {
    return buildResponse(
      req,
      200,
      'application/json; charset=utf-8',
      JSON.stringify(buildItemJson(id)),
      vary,
    )
  }
  if (matched === 'text/html') {
    return buildResponse(req, 200, 'text/html; charset=utf-8', buildItemHtml(id), vary)
  }
  if (matched === 'text/plain') {
    return buildResponse(req, 200, 'text/plain; charset=utf-8', buildItemText(id), vary)
  }
  return buildResponse(req, 406, 'text/plain; charset=utf-8', 'Not Acceptable', vary)
}

routes['/api/items/:id'] = {
  GET: handleItem,
  HEAD: handleItem,
}

routes['/api/users'] = {
  POST: async (req: BunReq) => {
    const body = (await req.json()) as { name?: string; role?: string }
    return buildResponse(
      req,
      201,
      'application/json; charset=utf-8',
      JSON.stringify(buildCreatedUser(body)),
    )
  },
}

routes['/api/lean/users/:id'] = {
  GET: handleUser,
  HEAD: handleUser,
}

Bun.serve({
  port,
  hostname: host,
  routes,
  fetch: (req) => buildResponse(req, 404, 'text/plain; charset=utf-8', 'Not Found'),
})

console.log(`READY http://${host}:${port}`)
