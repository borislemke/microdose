import Router from '@koa/router'
import Koa from 'koa'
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
  readNodeJsonBody,
} from '../shared.mjs'

const { port, host, mode } = getEnvConfig()

const app = new Koa()
const router = new Router()

if (mode === 'parity') {
  app.use(async (ctx, next) => {
    await next()
    ctx.set('X-Powered-By', 'koa')

    const status = ctx.status
    if (status < 200 || status >= 300 || status === 204 || ctx.body == null) {
      return
    }

    let raw
    if (typeof ctx.body === 'string' || Buffer.isBuffer(ctx.body)) {
      raw = ctx.body
    } else {
      raw = JSON.stringify(ctx.body)
      ctx.body = raw
      if (!ctx.response.get('content-type')) {
        ctx.type = 'application/json; charset=utf-8'
      }
    }

    if (!ctx.response.get('etag')) {
      ctx.set('ETag', computeSharedETag(raw))
    }

    if ((ctx.method === 'GET' || ctx.method === 'HEAD') && ctx.fresh) {
      ctx.status = 304
      ctx.body = null
    }
  })
}

for (const r of FILLER_ROUTES) {
  const m = r.method.toLowerCase()
  router[m](r.path, (ctx) => {
    if (r.method === 'DELETE') {
      ctx.status = 204
      return
    }
    ctx.status = r.method === 'POST' ? 201 : 200
    ctx.body = { route: r.path, params: ctx.params }
  })
}

router.get('/health', (ctx) => {
  ctx.type = 'text/plain; charset=utf-8'
  ctx.body = 'ok'
})

router.get('/', (ctx) => {
  ctx.type = 'text/html; charset=utf-8'
  ctx.body = HELLO_HTML
})

router.get('/api/users/:id', (ctx) => {
  const rawFields = ctx.query.fields
  const fields = Array.isArray(rawFields) ? rawFields.join(',') : (rawFields ?? null)
  ctx.type = 'application/json; charset=utf-8'
  ctx.body = buildUserPayload(ctx.params.id, fields)
})

router.get('/api/items/:id', (ctx) => {
  const id = ctx.params.id
  ctx.vary('Accept')
  const matched = ctx.accepts('application/json', 'text/html', 'text/plain')
  if (matched === 'application/json') {
    ctx.type = 'application/json; charset=utf-8'
    ctx.body = buildItemJson(id)
  } else if (matched === 'text/html') {
    ctx.type = 'text/html; charset=utf-8'
    ctx.body = buildItemHtml(id)
  } else if (matched === 'text/plain') {
    ctx.type = 'text/plain; charset=utf-8'
    ctx.body = buildItemText(id)
  } else {
    ctx.status = 406
    ctx.type = 'text/plain; charset=utf-8'
    ctx.body = 'Not Acceptable'
  }
})

router.post('/api/users', async (ctx) => {
  const body = await readNodeJsonBody(ctx.req)
  ctx.status = 201
  ctx.type = 'application/json; charset=utf-8'
  ctx.body = buildCreatedUser(body)
})

router.get('/api/lean/users/:id', (ctx) => {
  const rawFields = ctx.query.fields
  const fields = Array.isArray(rawFields) ? rawFields.join(',') : (rawFields ?? null)
  ctx.type = 'application/json; charset=utf-8'
  ctx.body = buildUserPayload(ctx.params.id, fields)
})

app.use(router.routes())
app.use(router.allowedMethods())

app.listen(port, host, () => {
  console.log(`READY http://${host}:${port}`)
})
