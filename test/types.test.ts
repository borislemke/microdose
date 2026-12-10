import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  type AcceptSpec,
  All,
  type App,
  type AppOptions,
  type CompiledPipeline,
  type CompiledRoute,
  Context,
  Delete,
  type ETagMiddlewareOptions,
  type ETagOptions,
  type ErrorHandler,
  type FormatHandlers,
  type FreshRequestHeaders,
  type FreshResponseHeaders,
  Get,
  type HandlerResult,
  Head,
  HttpError,
  type HttpMethod,
  HttpStatus,
  type ListenOptions,
  type Middleware,
  type NextFunction,
  type NotFoundHandler,
  Options,
  PAYLOAD_BRAND,
  Patch,
  type Payload,
  Post,
  Put,
  RadixRouter,
  type RequestSource,
  type RouteHandler,
  type RouteMatch,
  type RouteMeta,
  Router,
  type RouterConstructor,
  type RouterMeta,
  type RouterOptions,
  STATUS_TEXT,
  type Server,
  Use,
  badRequest,
  compileRouterTree,
  composePipeline,
  computeETag,
  createApp,
  etag,
  forbidden,
  internalServerError,
  isFresh,
  isPayload,
  methodNotAllowed,
  negotiateAccept,
  normalizePath,
  notAcceptable,
  notFound,
  parseAccept,
  parseQuery,
  safeDecodeParam,
  serve,
  splitPathAndQuery,
  unauthorized,
  xPoweredBy,
} from '../src/index.js'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
  ? true
  : false

function assertType<T extends true>(): void {}
function expectType<T>(_value: T): void {}

const sampleMiddleware: Middleware = async (ctx, next) => {
  expectType<Context>(ctx)
  expectType<NextFunction>(next)
  const result = await next()
  expectType<Payload | Response>(result)
  return result
}

const routerOptions: RouterOptions = {
  prefix: '/v1',
  children: [],
  use: [sampleMiddleware],
}

@Use(xPoweredBy('microdose'), etag({ weak: true }))
@Router('/child')
class ChildRouter {
  @Get('/')
  index(ctx: Context) {
    return ctx.text('ok')
  }

  @Get('/users/:id')
  @Use(sampleMiddleware)
  getUser(ctx: Context) {
    assertType<Equal<typeof ctx.params, Record<string, string>>>()
    assertType<Equal<typeof ctx.query, Record<string, string | string[]>>>()
    assertType<Equal<typeof ctx.locals, Record<string, unknown>>>()
    const accept = ctx.get('Accept')
    assertType<Equal<typeof accept, string | null>>()
    const best = ctx.accepts('application/json', 'text/plain')
    assertType<Equal<typeof best, string | null>>()
    const payload = ctx
      .status(200)
      .set('Cache-Control', 'public, max-age=60')
      .append('Set-Cookie', 'a=1')
      .vary('Accept')
      .json({ id: ctx.params.id ?? '', query: ctx.query })
    assertType<Equal<typeof payload, Payload>>()
    return payload
  }

  @Post('/users')
  async createUser(ctx: Context) {
    const body = await ctx.json<{ name: string }>()
    assertType<Equal<typeof body, { name: string }>>()
    const rawText = await ctx.text()
    assertType<Equal<typeof rawText, string>>()
    const rawBuf = await ctx.arrayBuffer()
    assertType<Equal<typeof rawBuf, ArrayBuffer>>()
    return ctx.json({ created: body.name }, HttpStatus.CREATED)
  }

  @Put('/items/:id')
  putItem(ctx: Context) {
    const handlers: FormatHandlers = {
      'application/json': () => ctx.json({ ok: true }),
      'text/html': () => ctx.html('<p>ok</p>'),
      'text/plain': () => ctx.text('ok'),
      default: () => ctx.sendStatus(HttpStatus.NOT_ACCEPTABLE),
    }
    const formatted = ctx.format(handlers)
    assertType<Equal<typeof formatted, Payload | Response | Promise<Payload | Response>>>()
    return formatted
  }

  @Patch('/items/:id')
  patchItem(ctx: Context) {
    return ctx.send({ patched: true })
  }

  @Delete('/items/:id')
  deleteItem(ctx: Context) {
    return ctx.empty(HttpStatus.NO_CONTENT)
  }

  @Head('/health')
  headHealth(ctx: Context) {
    return ctx.empty(HttpStatus.OK)
  }

  @Options('/health')
  optionsHealth(ctx: Context) {
    return ctx.set('Allow', 'GET, HEAD, OPTIONS').empty(HttpStatus.NO_CONTENT)
  }

  @All('/any')
  anyMethod(ctx: Context) {
    return ctx.sendStatus(HttpStatus.OK)
  }
}

@Router({
  prefix: routerOptions.prefix ?? '/api',
  children: [ChildRouter],
  use: [sampleMiddleware],
})
class RootRouter {
  @Get()
  root(ctx: Context) {
    return ctx.html('<h1>Root</h1>')
  }
}

@Router('/shorthand', [ChildRouter])
class ShorthandRouter {}

@Router()
class BareRouter {
  @Get('/')
  ping(ctx: Context) {
    return ctx.text('pong')
  }
}

// Compile-time assertions for exported APIs & strict exactOptionalPropertyTypes contracts
const appOptions: AppOptions = {
  use: [etag(), xPoweredBy()],
  strictRouting: false,
  notFound: ((ctx) =>
    ctx.json({ error: 'not found', path: ctx.path }, 404)) satisfies NotFoundHandler,
  onError: ((err, ctx) =>
    ctx.json(
      { error: err instanceof Error ? err.message : String(err) },
      500,
    )) satisfies ErrorHandler,
}

const listenOptions: ListenOptions = {
  port: 0,
  hostname: '127.0.0.1',
  runtime: 'auto',
}

const etagOpts: ETagOptions = { weak: true }
const etagMwOpts: ETagMiddlewareOptions = { weak: false, retainedHeaders: ['etag', 'vary'] }
const freshReq: FreshRequestHeaders = { ifNoneMatch: 'W/"1-abc"', cacheControl: null }
const freshRes: FreshResponseHeaders = { etag: 'W/"1-abc"', lastModified: undefined }

function _typeContractsOnly(): void {
  const app = createApp(RootRouter, appOptions)
  assertType<Equal<typeof app, App>>()
  assertType<Equal<typeof app.routes, readonly CompiledRoute[]>>()
  assertType<Equal<typeof app.router, RadixRouter>>()

  const fetchRes = app.fetch(new Request('http://localhost/'))
  assertType<Equal<typeof fetchRes, Response | Promise<Response>>>()

  const serverPromise = app.listen(listenOptions)
  assertType<Equal<typeof serverPromise, Promise<Server>>>()

  const directServe = serve(BareRouter, { ...appOptions, ...listenOptions })
  assertType<Equal<typeof directServe, Promise<Server>>>()

  const compiled = compileRouterTree(ShorthandRouter, [etag(etagMwOpts)])
  assertType<Equal<typeof compiled, CompiledRoute[]>>()

  const handler: RouteHandler = (ctx) => ctx.text('hi')
  const pipeline = composePipeline([sampleMiddleware], handler)
  assertType<Equal<typeof pipeline, CompiledPipeline>>()

  const router = new RadixRouter({ strictRouting: true })
  const match = router.match('GET', '/test')
  assertType<Equal<typeof match, RouteMatch>>()

  const tag = computeETag('hello', etagOpts)
  assertType<Equal<typeof tag, string>>()
  const fresh = isFresh(freshReq, freshRes)
  assertType<Equal<typeof fresh, boolean>>()

  const specs = parseAccept('application/json, text/html;q=0.9')
  assertType<Equal<typeof specs, AcceptSpec[]>>()
  const negotiated = negotiateAccept('application/json', ['application/json', 'text/plain'])
  assertType<Equal<typeof negotiated, string | null>>()

  const normalized = normalizePath('/a/', '/b/')
  assertType<Equal<typeof normalized, string>>()
  const query = parseQuery('a=1&b=2')
  assertType<Equal<typeof query, Record<string, string | string[]>>>()
  const decoded = safeDecodeParam('hello%20world')
  assertType<Equal<typeof decoded, string>>()
  const split = splitPathAndQuery('/a?b=1')
  assertType<Equal<typeof split, [pathname: string, queryString: string]>>()

  expectType<HttpError>(new HttpError(418, 'teapot'))
  expectType<HttpError>(badRequest('bad'))
  expectType<HttpError>(unauthorized())
  expectType<HttpError>(forbidden())
  expectType<HttpError>(notFound())
  expectType<HttpError>(methodNotAllowed(['GET', 'HEAD']))
  expectType<HttpError>(notAcceptable())
  expectType<HttpError>(internalServerError())
  expectType<Readonly<Record<number, string>>>(STATUS_TEXT)
  expectType<typeof PAYLOAD_BRAND>(PAYLOAD_BRAND)

  const checkPayload = (val: HandlerResult): Payload | null => (isPayload(val) ? val : null)
  expectType<(val: HandlerResult) => Payload | null>(checkPayload)

  const source: RequestSource = {
    getHeader: () => null,
    readText: async () => '',
    readArrayBuffer: async () => new ArrayBuffer(0),
    getRequest: () => new Request('http://localhost/'),
  }
  const ctx = new Context('GET', '/', '/', '', {}, source)
  expectType<Context>(ctx)

  const method: HttpMethod = 'GET'
  const routeMeta: RouteMeta = { method, path: '/', propertyKey: 'index' }
  const ctor: RouterConstructor = BareRouter
  const routerMeta: RouterMeta = {
    prefix: '',
    children: [ctor],
    middleware: [sampleMiddleware],
    routes: [routeMeta],
    methodMiddleware: new Map(),
  }
  expectType<RouterMeta>(routerMeta)

  // Negative compile-time assertions (prove exported types reject invalid inputs)
  // @ts-expect-error invalid router options type
  Router(123)
  // @ts-expect-error invalid runtime option
  void serve(BareRouter, { runtime: 'deno' })
  // @ts-expect-error status code must be a number
  ctx.status('200')
  // @ts-expect-error etag weak option must be boolean
  etag({ weak: 'yes' })
  // @ts-expect-error exactOptionalPropertyTypes disallows explicit undefined for port
  const badListen: ListenOptions = { port: undefined }
  expectType<ListenOptions>(badListen)
}

void _typeContractsOnly

describe('Public TypeScript API contracts', () => {
  it('compiles and executes full public surface cleanly', async () => {
    const app = createApp(RootRouter, {
      use: [etag(), xPoweredBy('microdose')],
    })

    const rootRes = await app.fetch(new Request('http://localhost/v1'))
    assert.equal(rootRes.status, 200)
    assert.equal(await rootRes.text(), '<h1>Root</h1>')

    const userRes = await app.fetch(new Request('http://localhost/v1/child/users/42?role=admin'))
    assert.equal(userRes.status, 200)
    assert.equal(userRes.headers.get('x-powered-by'), 'microdose')
    assert.ok(userRes.headers.get('etag')?.startsWith('W/"'))
    assert.deepStrictEqual(await userRes.json(), {
      id: '42',
      query: { role: 'admin' },
    })

    const bareApp = createApp(BareRouter)
    const pingRes = await bareApp.fetch(new Request('http://localhost/'))
    assert.equal(pingRes.status, 200)
    assert.equal(await pingRes.text(), 'pong')
  })
})
