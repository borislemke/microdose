import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { etag } from 'hono/etag'
import {
  FILLER_ROUTES,
  HELLO_HTML,
  buildCreatedUser,
  buildItemHtml,
  buildItemJson,
  buildItemText,
  buildUserPayload,
  computeSharedETag,
  getEnvConfig,
  negotiateFormat,
} from '../shared.mjs'

const { port, host, mode } = getEnvConfig()

const app = new Hono()

if (mode === 'parity') {
  app.use('*', etag({ weak: true }))
  app.use('*', async (c, next) => {
    await next()
    c.res.headers.set('x-powered-by', 'hono')
  })
}

for (const r of FILLER_ROUTES) {
  const m = r.method.toLowerCase()
  app[m](r.path, (c) => {
    if (r.method === 'DELETE') {
      return c.body(null, 204)
    }
    return c.json({ route: r.path, params: c.req.param() }, r.method === 'POST' ? 201 : 200)
  })
}

app.get('/health', (c) => c.text('ok'))

app.get('/', (c) => {
  return c.body(HELLO_HTML, 200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(Buffer.byteLength(HELLO_HTML, 'utf8')),
  })
})

app.get('/api/users/:id', (c) => {
  const fields = c.req.query('fields') ?? null
  const body = JSON.stringify(buildUserPayload(c.req.param('id'), fields))
  return c.body(body, 200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body, 'utf8')),
  })
})

app.get('/api/items/:id', (c) => {
  const id = c.req.param('id')
  const matched = negotiateFormat(c.req.header('accept'))
  if (matched === 'application/json') {
    const body = JSON.stringify(buildItemJson(id))
    return c.body(body, 200, {
      vary: 'Accept',
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(body, 'utf8')),
    })
  }
  if (matched === 'text/html') {
    const body = buildItemHtml(id)
    return c.body(body, 200, {
      vary: 'Accept',
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(Buffer.byteLength(body, 'utf8')),
    })
  }
  if (matched === 'text/plain') {
    const body = buildItemText(id)
    return c.body(body, 200, {
      vary: 'Accept',
      'content-type': 'text/plain; charset=utf-8',
      'content-length': String(Buffer.byteLength(body, 'utf8')),
    })
  }
  return c.body('Not Acceptable', 406, {
    vary: 'Accept',
    'content-type': 'text/plain; charset=utf-8',
  })
})

app.post('/api/users', async (c) => {
  const payload = await c.req.json()
  const body = JSON.stringify(buildCreatedUser(payload))
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body, 'utf8')),
  }
  // hono/etag skips POST responses; compute weak SHA-1 ETag in parity mode for fair work parity.
  if (mode === 'parity') {
    headers.etag = computeSharedETag(body)
  }
  return c.body(body, 201, headers)
})

app.get('/api/lean/users/:id', (c) => {
  const fields = c.req.query('fields') ?? null
  const body = JSON.stringify(buildUserPayload(c.req.param('id'), fields))
  return c.body(body, 200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body, 'utf8')),
  })
})

if (typeof Bun !== 'undefined') {
  Bun.serve({
    port,
    hostname: host,
    fetch: app.fetch,
  })
  console.log(`READY http://${host}:${port}`)
} else {
  serve(
    {
      fetch: app.fetch,
      port,
      hostname: host,
    },
    () => {
      console.log(`READY http://${host}:${port}`)
    },
  )
}
