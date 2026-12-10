import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  type ClientOptions,
  ServiceClientError,
  type StandardJSONSchemaV1,
  type StandardSchemaV1,
  createClient,
  defineContract,
  route,
} from '../src/client_entry.js'
import {
  type AcceptSpec,
  All,
  type App,
  type AppOptions,
  type CompiledPipeline,
  type CompiledRoute,
  Context,
  type ContextOf,
  Delete,
  type ETagMiddlewareOptions,
  type ETagOptions,
  type ErrorHandler,
  type FormatHandlers,
  type FreshRequestHeaders,
  type FreshResponseHeaders,
  Get,
  Handle,
  type HandlerResult,
  Head,
  HttpError,
  type HttpMethod,
  HttpStatus,
  type ListenOptions,
  type Logger,
  type Middleware,
  type NextFunction,
  type NotFoundHandler,
  Options,
  PAYLOAD_BRAND,
  Patch,
  type Payload,
  Post,
  type ProbeController,
  type ProblemDetails,
  Put,
  RadixRouter,
  type RequestSource,
  type ResponseOf,
  type RouteHandler,
  type RouteMatch,
  type RouteMeta,
  Router,
  type RouterConstructor,
  type RouterMeta,
  type RouterOptions,
  type RunningService,
  STATUS_TEXT,
  type Server,
  type ServerCloseOptions,
  type ServiceApp,
  type ServiceOptions,
  type TraceContext,
  Use,
  badRequest,
  compileRouterTree,
  composePipeline,
  computeETag,
  conflict,
  createApp,
  createLogger,
  createService,
  etag,
  forbidden,
  gatewayTimeout,
  getTraceContext,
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
  payloadTooLarge,
  problemErrorHandler,
  safeDecodeParam,
  serve,
  serveService,
  serviceUnavailable,
  splitPathAndQuery,
  tooManyRequests,
  unauthorized,
  unprocessableContent,
  validationError,
  xPoweredBy,
} from '../src/index.js'
import {
  MemoryIdempotencyStore,
  MemoryRateLimitStore,
  type SecurityHeadersOptions,
  type WebhookHmacOptions,
  type WebhookHmacSecretResolver,
  bodyLimit,
  cors,
  idempotency,
  problemDetails,
  rateLimit,
  requestLogger,
  securityHeaders,
  timeout,
  traceContext,
  webhookHmac,
} from '../src/middleware_entry.js'
import { type OpenApiDocument, generateOpenApi } from '../src/openapi_entry.js'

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

  // v2.1 Microservice API compile-time contracts
  const idSchema: StandardSchemaV1<{ id: string }, { id: number }> &
    StandardJSONSchemaV1<{ id: string }, { id: number }> = {
    '~standard': {
      version: 1,
      vendor: 'types-test',
      validate: (v) => ({ value: { id: Number((v as { id: string }).id) } }),
      jsonSchema: {
        input: () => ({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }),
        output: () => ({
          type: 'object',
          properties: { id: { type: 'integer' } },
          required: ['id'],
        }),
      },
    },
  }
  const createBodySchema: StandardSchemaV1<{ sku: string }> = {
    '~standard': {
      version: 1,
      vendor: 'types-test',
      validate: (v) => ({ value: v as { sku: string } }),
    },
  }
  const orderSchema: StandardSchemaV1<{ id: number; sku: string }> = {
    '~standard': {
      version: 1,
      vendor: 'types-test',
      validate: (v) => ({ value: v as { id: number; sku: string } }),
    },
  }

  const ordersContract = defineContract('/v1/orders', {
    list: route.get('/', { response: orderSchema }),
    get: route.get('/:id', { params: idSchema, response: orderSchema }),
    create: route.post('/', { body: createBodySchema, response: orderSchema, status: 201 }),
  })

  assertType<Equal<ResponseOf<typeof ordersContract.get>, { id: number; sku: string }>>()

  @Router(ordersContract)
  class TypedOrdersController {
    @Handle(ordersContract.list)
    list(_ctx: ContextOf<typeof ordersContract.list>) {
      return { id: 1, sku: 'A' }
    }

    @Handle(ordersContract.get)
    get(ctx: ContextOf<typeof ordersContract.get>) {
      assertType<Equal<typeof ctx.params, { id: number }>>()
      assertType<Equal<typeof ctx.query, Record<string, string | string[]>>>()
      assertType<Equal<typeof ctx.body, undefined>>()
      return { id: ctx.params.id, sku: 'B' }
    }

    @Handle(ordersContract.create, { validateResponse: true })
    create(ctx: ContextOf<typeof ordersContract.create>) {
      assertType<Equal<typeof ctx.body, { sku: string }>>()
      return { id: 2, sku: ctx.body.sku }
    }

    // @ts-expect-error return shape must match contract response schema
    @Handle(ordersContract.get)
    badReturn(_ctx: ContextOf<typeof ordersContract.get>) {
      return { wrong: true }
    }
  }
  void TypedOrdersController

  const clientOpts: ClientOptions = {
    baseUrl: 'http://orders.internal',
    timeoutMs: 3_000,
    retries: { maxAttempts: 3, baseDelayMs: 50 },
    propagateTrace: true,
    validateResponse: true,
  }
  const client = createClient(ordersContract, clientOpts)
  const listPromise = client.list()
  assertType<Equal<typeof listPromise, Promise<{ id: number; sku: string }>>>()
  const getPromise = client.get({ params: { id: '42' } })
  assertType<Equal<typeof getPromise, Promise<{ id: number; sku: string }>>>()
  const createPromise = client.create({ body: { sku: 'RING' } })
  assertType<Equal<typeof createPromise, Promise<{ id: number; sku: string }>>>()

  // @ts-expect-error params is required for ordersContract.get
  void client.get()
  // @ts-expect-error body.sku must be string
  void client.create({ body: { sku: 123 } })

  // Implicit path :param inference without params schema + all-optional query schema
  const optionalQuerySchema: StandardSchemaV1<{ limit?: string }> = {
    '~standard': {
      version: 1,
      vendor: 'types-test',
      validate: (v) => ({ value: v as { limit?: string } }),
    },
  }
  const implicitContract = defineContract('/v1/tenants/:tenantId', {
    getSlug: route.get('/items/:slug', { response: orderSchema }),
    tenantSearch: route.get('/items', { query: optionalQuerySchema, response: orderSchema }),
  })
  const implicitClient = createClient(implicitContract, { baseUrl: 'http://x' })
  void implicitClient.getSlug({ params: { tenantId: 't1', slug: 'ring' } })
  // @ts-expect-error tenantId and slug are inferred required params from prefix + path
  void implicitClient.getSlug()
  // @ts-expect-error missing required slug param
  void implicitClient.getSlug({ params: { tenantId: 't1' } })
  // Prefix :tenantId is required, while all-optional query can be omitted!
  void implicitClient.tenantSearch({ params: { tenantId: 't1' } })
  void implicitClient.tenantSearch({ params: { tenantId: 't1' }, query: { limit: '10' } })

  // All-optional query with no path params allows 0-arg call OR passing query
  const searchContract = defineContract('/v1/search', {
    find: route.get('/', { query: optionalQuerySchema, response: orderSchema }),
  })
  const searchClient = createClient(searchContract, { baseUrl: 'http://x' })
  void searchClient.find()
  void searchClient.find({ query: { limit: '10' } })

  @Router(implicitContract)
  class ImplicitController {
    @Handle(implicitContract.getSlug)
    getSlug(ctx: ContextOf<typeof implicitContract.getSlug>) {
      assertType<Equal<typeof ctx.params.tenantId, string>>()
      assertType<Equal<typeof ctx.params.slug, string>>()
      return { id: 1, sku: ctx.params.slug }
    }
  }
  void ImplicitController

  const openApiDoc = generateOpenApi([ordersContract], { title: 'Orders', version: '1.0.0' })
  assertType<Equal<typeof openApiDoc, OpenApiDocument>>()

  const svcOpts: ServiceOptions = {
    name: 'orders',
    version: '2.1.0',
    routes: [TypedOrdersController],
    contracts: [ordersContract],
    use: [
      traceContext(),
      requestLogger(),
      cors({ origin: '*' }),
      bodyLimit({ maxBytes: 1024 }),
      timeout({ ms: 2000 }),
      rateLimit({ limit: 100, windowMs: 60_000, store: new MemoryRateLimitStore() }),
      idempotency({ store: new MemoryIdempotencyStore() }),
      securityHeaders({
        xFrameOptions: 'DENY',
        referrerPolicy: 'strict-origin-when-cross-origin',
        contentSecurityPolicy: { defaultSrc: ["'self'"] },
        permissionsPolicy: { camera: false, geolocation: ['self'] },
      }),
      webhookHmac({ secret: 's', header: 'x-sig' }),
      webhookHmac({
        secret: ['s1', undefined, null],
        header: 'x-sig',
        skip: () => false,
      }),
      webhookHmac({
        secret: async () => ['s1', 's2'],
        header: 'x-sig',
      }),
      problemDetails(),
    ],
  }
  const svc = createService(svcOpts)
  assertType<Equal<typeof svc, ServiceApp>>()
  expectType<Logger>(svc.logger)
  expectType<ProbeController>(svc.probes)
  const runningPromise = serveService({ ...svcOpts, port: 0 })
  assertType<Equal<typeof runningPromise, Promise<RunningService>>>()

  expectType<HttpError>(conflict())
  expectType<HttpError>(payloadTooLarge())
  expectType<HttpError>(unprocessableContent())
  expectType<HttpError>(validationError([]))
  expectType<HttpError>(tooManyRequests(5))
  expectType<HttpError>(serviceUnavailable())
  expectType<HttpError>(gatewayTimeout())
  expectType<ErrorHandler>(problemErrorHandler())
  expectType<TraceContext | undefined>(getTraceContext())
  expectType<Logger>(createLogger({ service: 'orders' }))
  expectType<ServerCloseOptions>({ force: false, timeoutMs: 5_000 })
  expectType<ProblemDetails>({ type: 'about:blank', title: 'Error', status: 400 })
  const secOpts: SecurityHeadersOptions = {
    xContentTypeOptions: 'nosniff',
    strictTransportSecurity: false,
    removePoweredBy: true,
  }
  expectType<SecurityHeadersOptions>(secOpts)
  const resolver: WebhookHmacSecretResolver = async () => ['a', undefined]
  const hmacOpts: WebhookHmacOptions = { secret: resolver, header: 'x-hub-signature-256' }
  expectType<WebhookHmacOptions>(hmacOpts)
  // @ts-expect-error xFrameOptions must be boolean or string
  securityHeaders({ xFrameOptions: 123 })
  // @ts-expect-error exactOptionalPropertyTypes disallows explicit undefined for removePoweredBy
  const badSecOpts: SecurityHeadersOptions = { removePoweredBy: undefined }
  expectType<SecurityHeadersOptions>(badSecOpts)
  expectType<ServiceClientError>(
    new ServiceClientError({
      status: 500,
      method: 'GET',
      url: 'http://x',
      responseHeaders: new Headers(),
    }),
  )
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
