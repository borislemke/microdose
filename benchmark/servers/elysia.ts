import { Elysia } from 'elysia'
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

const app = new Elysia()

if (mode === 'parity') {
  app.mapResponse(({ request, responseValue, set }) => {
    const status = typeof set.status === 'number' ? set.status : 200
    const headers: Record<string, string> = {}

    for (const [k, v] of Object.entries(set.headers)) {
      if (v !== undefined) {
        headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v)
      }
    }
    headers['x-powered-by'] = 'elysia'

    if (responseValue instanceof Response) {
      return responseValue
    }

    let bodyStr: string | null = null
    if (responseValue === null || responseValue === undefined) {
      bodyStr = null
    } else if (typeof responseValue === 'string') {
      bodyStr = responseValue
      if (!headers['content-type']) {
        headers['content-type'] = 'text/plain; charset=utf-8'
      }
    } else {
      bodyStr = JSON.stringify(responseValue)
      if (!headers['content-type']) {
        headers['content-type'] = 'application/json; charset=utf-8'
      }
    }

    const byteLen = bodyStr === null ? 0 : Buffer.byteLength(bodyStr, 'utf8')

    if (status >= 200 && status < 300 && status !== 204 && bodyStr !== null) {
      const tag = headers.etag ?? computeSharedETagWithLength(bodyStr, byteLen)
      headers.etag = tag

      if (request.method === 'GET' || request.method === 'HEAD') {
        const inm = request.headers.get('if-none-match')
        const ims = inm === null ? request.headers.get('if-modified-since') : null
        if (inm !== null || ims !== null) {
          const reqHeaders = {
            'if-none-match': inm ?? undefined,
            'if-modified-since': ims ?? undefined,
            'cache-control': request.headers.get('cache-control') ?? undefined,
          }
          if (checkFresh(reqHeaders, tag)) {
            const kept: Record<string, string> = {
              etag: tag,
              'x-powered-by': 'elysia',
            }
            if (headers.vary) kept.vary = headers.vary
            return new Response(null, { status: 304, headers: kept })
          }
        }
      }
    }

    if (status !== 204 && status !== 304) {
      headers['content-length'] = String(byteLen)
    }

    const suppress = request.method === 'HEAD' || status === 204 || status === 304
    return new Response(suppress ? null : bodyStr, { status, headers })
  })
}

for (const r of FILLER_ROUTES) {
  if (r.method === 'GET') {
    app.get(r.path, ({ params }) => ({ route: r.path, params }))
  } else if (r.method === 'POST') {
    app.post(r.path, ({ params, set }) => {
      set.status = 201
      return { route: r.path, params }
    })
  } else if (r.method === 'DELETE') {
    app.delete(r.path, ({ set }) => {
      set.status = 204
      return null
    })
  }
}

app.get('/health', () => 'ok')

app.get('/', ({ set }) => {
  set.headers['content-type'] = 'text/html; charset=utf-8'
  return HELLO_HTML
})

app.head('/', ({ set }) => {
  set.headers['content-type'] = 'text/html; charset=utf-8'
  return HELLO_HTML
})

app.get('/api/users/:id', ({ params, query, set }) => {
  set.headers['content-type'] = 'application/json; charset=utf-8'
  const rawFields = query.fields
  const fields = Array.isArray(rawFields) ? rawFields.join(',') : (rawFields ?? null)
  return buildUserPayload(params.id, fields)
})

app.get('/api/items/:id', ({ params, request, set }) => {
  const id = params.id
  set.headers.vary = 'Accept'
  const matched = negotiateFormat(request.headers.get('accept'))
  if (matched === 'application/json') {
    set.headers['content-type'] = 'application/json; charset=utf-8'
    return buildItemJson(id)
  }
  if (matched === 'text/html') {
    set.headers['content-type'] = 'text/html; charset=utf-8'
    return buildItemHtml(id)
  }
  if (matched === 'text/plain') {
    set.headers['content-type'] = 'text/plain; charset=utf-8'
    return buildItemText(id)
  }
  set.status = 406
  set.headers['content-type'] = 'text/plain; charset=utf-8'
  return 'Not Acceptable'
})

app.post('/api/users', ({ body, set }) => {
  set.status = 201
  set.headers['content-type'] = 'application/json; charset=utf-8'
  return buildCreatedUser(body as { name?: string; role?: string })
})

app.get('/api/lean/users/:id', ({ params, query, set }) => {
  set.headers['content-type'] = 'application/json; charset=utf-8'
  const rawFields = query.fields
  const fields = Array.isArray(rawFields) ? rawFields.join(',') : (rawFields ?? null)
  return buildUserPayload(params.id, fields)
})

app.listen({ port, hostname: host }, () => {
  console.log(`READY http://${host}:${port}`)
})
