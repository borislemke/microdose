import {
  type Context,
  Delete,
  Get,
  Post,
  Router,
  etag,
  serve,
  xPoweredBy,
} from '../../src/index.ts'
import {
  HELLO_HTML,
  buildCreatedUser,
  buildItemHtml,
  buildItemJson,
  buildItemText,
  buildUserPayload,
  getEnvConfig,
} from '../shared.mjs'

const { port, host, mode } = getEnvConfig()

@Router()
class BenchmarkRouter {
  // 14 realistic filler API routes
  @Get('/api/v1/orders')
  orders(ctx: Context) {
    return ctx.json({ route: 'orders' })
  }

  @Get('/api/v1/orders/:id')
  orderById(ctx: Context) {
    return ctx.json({ route: 'order', id: ctx.params.id })
  }

  @Post('/api/v1/orders')
  createOrder(ctx: Context) {
    return ctx.json({ route: 'create-order' }, 201)
  }

  @Get('/api/v1/products')
  products(ctx: Context) {
    return ctx.json({ route: 'products' })
  }

  @Get('/api/v1/products/:id')
  productById(ctx: Context) {
    return ctx.json({ route: 'product', id: ctx.params.id })
  }

  @Post('/api/v1/products')
  createProduct(ctx: Context) {
    return ctx.json({ route: 'create-product' }, 201)
  }

  @Get('/api/v1/invoices')
  invoices(ctx: Context) {
    return ctx.json({ route: 'invoices' })
  }

  @Get('/api/v1/invoices/:id')
  invoiceById(ctx: Context) {
    return ctx.json({ route: 'invoice', id: ctx.params.id })
  }

  @Get('/api/v1/sessions')
  sessions(ctx: Context) {
    return ctx.json({ route: 'sessions' })
  }

  @Delete('/api/v1/sessions/:id')
  deleteSession(ctx: Context) {
    return ctx.empty(204)
  }

  @Post('/api/v1/webhooks/:provider')
  webhook(ctx: Context) {
    return ctx.json({ provider: ctx.params.provider })
  }

  @Get('/api/v1/metrics/summary')
  metricsSummary(ctx: Context) {
    return ctx.json({ ok: true })
  }

  @Get('/api/v1/metrics/series/:metric')
  metricsSeries(ctx: Context) {
    return ctx.json({ metric: ctx.params.metric })
  }

  @Get('/api/v1/audit/events/:id')
  auditEvent(ctx: Context) {
    return ctx.json({ event: ctx.params.id })
  }

  // 6 benchmarked & health routes (20 routes total)
  @Get('/health')
  health(ctx: Context) {
    return ctx.text('ok')
  }

  @Get('/')
  staticHtml(ctx: Context) {
    return ctx.html(HELLO_HTML)
  }

  @Get('/api/users/:id')
  dynamicUser(ctx: Context) {
    const fields = ctx.query.fields
    const normalized = Array.isArray(fields) ? fields.join(',') : (fields ?? null)
    return ctx.json(buildUserPayload(ctx.params.id ?? '', normalized))
  }

  @Get('/api/items/:id')
  negotiatedItem(ctx: Context) {
    const id = ctx.params.id ?? ''
    return ctx.format({
      'application/json': () => ctx.json(buildItemJson(id)),
      'text/html': () => ctx.html(buildItemHtml(id)),
      'text/plain': () => ctx.text(buildItemText(id)),
    })
  }

  @Post('/api/users')
  async createUser(ctx: Context) {
    const body = await ctx.json<{ name?: string; role?: string }>()
    return ctx.json(buildCreatedUser(body), 201)
  }

  @Get('/api/lean/users/:id')
  leanUser(ctx: Context) {
    const fields = ctx.query.fields
    const normalized = Array.isArray(fields) ? fields.join(',') : (fields ?? null)
    return ctx.json(buildUserPayload(ctx.params.id ?? '', normalized))
  }
}

const use = mode === 'parity' ? [xPoweredBy('microdose'), etag()] : []

const server = await serve(BenchmarkRouter, {
  port,
  hostname: host,
  runtime: 'bun',
  use,
})

console.log(`READY ${server.url}`)
