# API Reference

Complete reference for all public exports from `microdose` ([`src/index.ts`](../src/index.ts)).

---

## Application Lifecycle

### `createApp(RootRouter, options?)`

Compiles a `@Router`-decorated class tree into an isolated [`App`](#app) instance without opening a network socket.

```ts
function createApp(RootRouter: RouterConstructor, options?: AppOptions): App
```

- **`RootRouter`**: Class decorated with `@Router()`.
- **`options`** (`AppOptions`, optional):
  - `use?: readonly Middleware[]` — Global middleware prepended to every compiled route.
  - `strictRouting?: boolean` — When `false` (default), trailing slashes are normalized (`/users/` matches `/users`). When `true`, trailing slashes are preserved as distinct paths.
  - `notFound?: NotFoundHandler` — Custom `404` handler `(ctx: Context) => HandlerResult | Promise<HandlerResult>`. Defaults to `ctx.sendStatus(404)`.
  - `onError?: ErrorHandler` — Custom error handler `(err: unknown, ctx: Context) => HandlerResult | Promise<HandlerResult>`. Defaults to returning `err.status` + `err.headers` + `err.message` for `HttpError` instances and `500 Internal Server Error` (without leaking internal stack messages) for unknown errors.

### `serve(RootRouter, options?)`

Shorthand for `createApp(RootRouter, options).listen(options)`.

```ts
function serve(
  RootRouter: RouterConstructor,
  options?: AppOptions & ListenOptions,
): Promise<Server>
```

### `App`

```ts
export interface App {
  readonly routes: readonly CompiledRoute[]
  readonly router: RadixRouter
  fetch(req: Request): Response | Promise<Response>
  listen(options?: ListenOptions): Promise<Server>
}
```

- **`routes`**: Flattened, compiled route definitions with bound handlers and composed pipelines.
- **`router`**: Populated [`RadixRouter`](#radixrouter) instance.
- **`fetch(req)`**: Web Standard Request/Response entrypoint. Executes routes without opening a socket (ideal for unit tests, serverless/edge adapters, or custom servers).
- **`listen(options?)`**: Binds an HTTP server.
  - `port?: number` — Port to listen on (default `3000`; pass `0` for an ephemeral OS-assigned port).
  - `hostname?: string` — Bind address (e.g. `'127.0.0.1'` or `'0.0.0.0'`).
  - `runtime?: 'auto' | 'bun' | 'node'` — Server adapter selection (default `'auto'`, which chooses Bun's AOT adapter when `typeof Bun !== 'undefined'` and Node's `node:http` adapter otherwise).

### `Server`

```ts
export interface ServerCloseOptions {
  readonly force?: boolean
  readonly timeoutMs?: number
}

export interface Server {
  readonly port: number
  readonly hostname: string
  readonly url: string
  readonly runtime: 'bun' | 'node'
  readonly inFlight: number
  close(options?: ServerCloseOptions): Promise<void>
}
```

- **`inFlight`**: Count of currently active HTTP requests.
- **`close(options?)`**: Gracefully drains in-flight requests (`server.stop(false)` on Bun; `server.close()` + `closeIdleConnections()` on Node) with a `timeoutMs` fallback (default `10_000ms`) or immediate teardown when `force: true`.

### `NotFoundHandler` & `ErrorHandler`

```ts
export type NotFoundHandler = (ctx: Context) => HandlerResult | Promise<HandlerResult>
export type ErrorHandler = (err: unknown, ctx: Context) => HandlerResult | Promise<HandlerResult>
```

---

## Decorators

`microdose` uses standard **TC39 Stage 3 decorators**. Do not enable `experimentalDecorators`.

### `@Router(prefixOrOptions?, children?)`

Marks a class as a router and optionally defines a URL prefix, nested child routers, and router-scoped middleware.

```ts
export interface RouterOptions {
  prefix?: string
  children?: readonly RouterConstructor[]
  use?: readonly Middleware[]
}

export function Router(
  prefixOrOptions?: string | RouterOptions,
  children?: readonly RouterConstructor[],
)
```

- `@Router()` — Root/no-prefix router.
- `@Router('/api')` — Shorthand for `@Router({ prefix: '/api' })`.
- `@Router('/api', [UsersRouter, BooksRouter])` — Shorthand for `@Router({ prefix: '/api', children: [UsersRouter, BooksRouter] })`.
- `@Router({ prefix: '/v1', children: [UsersRouter], use: [etag()] })` — Full configuration.
- Child routers inherit their parent's `prefix` and `use` middleware. Circular child graphs throw at compile time.

### Route Decorators (`@Get`, `@Post`, `@Put`, `@Patch`, `@Delete`, `@Head`, `@Options`, `@All`)

Method decorators binding a router method to an HTTP verb and path (defaults to `'/'`):

- `@Get(path?)`
- `@Post(path?)`
- `@Put(path?)`
- `@Patch(path?)`
- `@Delete(path?)`
- `@Head(path?)`
- `@Options(path?)`
- `@All(path?)`

Multiple route decorators may be stacked on a single method. Router classes are instantiated once during `compileRouterTree()`, and method handlers are bound to their instance (`this` works as expected).

### `@Use(...middlewares)`

Attaches one or more [`Middleware`](#built-in-middleware--pipeline-composition) functions to either a router **class** or an individual route **method**.

```ts
export function Use(...middlewares: Middleware[])
```

Execution order is strictly outer-to-inner (top-to-bottom):
1. Global `AppOptions.use`
2. Parent router middleware → child router middleware
3. Class-level `@Use(...)` (order follows top-to-bottom decorator placement relative to `@Router({ use })`)
4. Method-level `@Use(...)` (top-to-bottom when stacked)
5. Route handler

---

## Context & Payloads

### `Context`

Passed to every middleware, route handler, `notFound`, and `onError` callback.

#### Request Properties & Readers

| Member | Type | Description |
|---|---|---|
| `ctx.method` | `string` | HTTP method (`'GET'`, `'POST'`, `'HEAD'`, etc.) |
| `ctx.url` | `string` | Raw request URL (origin-form on Node, full URL on Bun/Fetch) |
| `ctx.path` | `string` | Normalized pathname (lazily sliced on Bun dynamic routes) |
| `ctx.params` | `Record<string, string>` | Decoded route parameters (`:id`, mixed-segment captures, `*`) |
| `ctx.query` | `Record<string, string \| string[]>` | Lazily parsed query string (prototype-pollution safe) |
| `ctx.locals` | `Record<string, unknown>` | Lazily allocated per-request state bag for middleware → handler data |
| `ctx.request` | `Request` | Underlying Web Standard `Request` (lazily constructed on Node) |
| `ctx.get(name)` | `string \| null` | Case-insensitive request header lookup |
| `ctx.getLower(lowerName)` | `string \| null` | Fast lookup when header name is already lowercase |
| `ctx.accepts(...types)` | `string \| null` | RFC 9110 `Accept` negotiation against candidate MIME types or aliases (`'json'`, `'html'`, `'text'`, etc.) |
| `ctx.readText()` / `ctx.text()` | `Promise<string>` | Reads request body as UTF-8 text |
| `ctx.readJson<T>()` / `ctx.json<T>()` | `Promise<T>` | Parses JSON body; throws `400 Bad Request` (`HttpError`) on invalid JSON |
| `ctx.arrayBuffer()` | `Promise<ArrayBuffer>` | Reads raw request body bytes |

#### Chainable Response Modifiers

| Method | Return | Description |
|---|---|---|
| `ctx.status(code)` | `this` | Sets response HTTP status code (default `200`) |
| `ctx.set(name, value)` | `this` | Sets (overwrites) a response header (stored lowercase internally) |
| `ctx.append(name, value)` | `this` | Appends a multi-value header (e.g. multiple `Set-Cookie` headers) |
| `ctx.vary(field)` | `this` | Appends a field to `Vary` deduplicated case-insensitively (`*` overrides all) |

#### Response Builders

| Method | Return | Description |
|---|---|---|
| `ctx.json(data, status?)` | `Payload` | Serializes JSON with `application/json; charset=utf-8` |
| `ctx.text(data, status?)` | `Payload` | Sends string with `text/plain; charset=utf-8` |
| `ctx.html(data, status?)` | `Payload` | Sends string with `text/html; charset=utf-8` |
| `ctx.send(data?)` | `Payload` | Smart payload builder: `string` → `text/html`, `Uint8Array` → `application/octet-stream`, `null`/`undefined` → empty body, objects/arrays/numbers/booleans (including `0`/`false`) → `application/json` |
| `ctx.empty(status = 204)` | `Payload` | Empty body response with status (defaults to `204`) |
| `ctx.sendStatus(status)` | `Payload` | Sends `STATUS_TEXT[status]` as `text/plain; charset=utf-8` (empty body for `204`/`304`) |
| `ctx.format(handlers)` | `Payload \| Response \| Promise<Payload \| Response>` | RFC 9110 content negotiation: sets `Vary: Accept`, dispatches best matching handler, runs optional `default` handler, or throws `406 Not Acceptable` |

### `Payload`, `HandlerResult`, `FormatHandlers`, `RequestSource`

```ts
export const PAYLOAD_BRAND: unique symbol

export interface Payload {
  readonly [PAYLOAD_BRAND]: true
  status: number
  headers: Map<string, string | string[]>
  body: string | Uint8Array | null
  contentType: string | null
  byteLength: number
  hasArrayHeader: boolean
}

export type HandlerResult =
  | Payload
  | Response
  | string
  | Uint8Array
  | Record<string, unknown>
  | unknown[]
  | number
  | boolean
  | null
  | undefined

export type FormatHandlers = Record<string, () => HandlerResult | Promise<HandlerResult>>

export interface RequestSource {
  getHeader(name: string): string | null
  readText(): Promise<string>
  readJson?<T = unknown>(): Promise<T>
  readArrayBuffer(): Promise<ArrayBuffer>
  getRequest(): Request
}

export function isPayload(value: unknown): value is Payload
```

`Payload` instances are created by `Context` response builders (do not construct `Payload` manually). Accessing `payload.headers` lazily materializes a case-insensitive `Map<string, string | string[]>` so custom middleware can read or mutate headers directly.

---

## Built-In Middleware & Pipeline Composition

### `etag(options?)`

Zero-copy SHA-1 weak/strong ETag and RFC 9110 conditional `304 Not Modified` middleware.

```ts
export interface ETagMiddlewareOptions {
  weak?: boolean // default: true
  retainedHeaders?: readonly string[]
}

export function etag(options?: ETagMiddlewareOptions): Middleware
```

- Computes Express 5 byte-identical format: `W/"<hexByteLength>-<27-char-base64-sha1>"` (or `"<hexByteLength>-<27-char-base64-sha1>"` when `weak: false`).
- Skips non-2xx responses and `204 No Content`; preserves pre-existing `ETag` headers.
- For `GET` and `HEAD`, evaluates `If-None-Match` (weak comparison per RFC 9110 §8.8.3.2), `If-Modified-Since`, and `Cache-Control: no-cache`. When fresh, converts the response to `304 Not Modified` with an empty body and retains `DEFAULT_RETAINED_HEADERS`: `etag`, `cache-control`, `content-location`, `date`, `expires`, `vary`, `x-powered-by` (overridable via `retainedHeaders`).
- Tagged internally as a sync post-hook so consecutive `etag()` / `xPoweredBy()` middlewares execute without extra Promise allocations.

### `xPoweredBy(value?)`

Sets the `X-Powered-By` response header (defaults to `'microdose'`) if not already present.

```ts
export function xPoweredBy(value?: string): Middleware
```

### Pipeline Types & `composePipeline`

```ts
export type NextFunction = () => Promise<Payload | Response>
export type Middleware = (ctx: Context, next: NextFunction) => HandlerResult | Promise<HandlerResult>
export type RouteHandler = (ctx: Context) => HandlerResult | Promise<HandlerResult>
export type CompiledPipeline = (
  ctx: Context,
) => Payload | Response | Promise<Payload | Response>

export function composePipeline(
  middlewares: readonly Middleware[],
  handler: RouteHandler,
): CompiledPipeline
```

Calling `next()` more than once inside the same middleware rejects with `Error('next() called multiple times')`.

---

## HTTP Errors & Status Codes

### `HttpError` & Factory Functions

```ts
export class HttpError extends Error {
  readonly status: number
  readonly headers: Readonly<Record<string, string>> | undefined
  constructor(status: number, message?: string, headers?: Record<string, string>)
}

export function badRequest(message?: string): HttpError
export function unauthorized(message?: string): HttpError
export function forbidden(message?: string): HttpError
export function notFound(message?: string): HttpError
export function methodNotAllowed(allowed: readonly string[], message?: string): HttpError
export function notAcceptable(message?: string, headers?: Record<string, string>): HttpError
export function internalServerError(message?: string): HttpError
```

### `HttpStatus` & `STATUS_TEXT`

- `HttpStatus`: Numeric enum covering standard 1xx–5xx HTTP status codes (`OK = 200`, `CREATED = 201`, `NO_CONTENT = 204`, `NOT_MODIFIED = 304`, `BAD_REQUEST = 400`, `NOT_FOUND = 404`, `METHOD_NOT_ALLOWED = 405`, `NOT_ACCEPTABLE = 406`, `TEAPOT = 418`, `UNPROCESSABLE_CONTENT = 422`, `INTERNAL_SERVER_ERROR = 500`, etc.).
- `STATUS_TEXT`: `Readonly<Record<number, string>>` mapping status codes to canonical reason phrases.

---

## Router & Compiler Primitives

### `RadixRouter`

Standalone two-tier router (O(1) static `Map` + radix trie).

```ts
export type RouteMatch =
  | { readonly kind: 'found'; readonly handler: CompiledPipeline; readonly params: Record<string, string> }
  | { readonly kind: 'method_not_allowed'; readonly allowed: readonly string[] }
  | { readonly kind: 'not_found' }

export class RadixRouter {
  constructor(options?: { strictRouting?: boolean })
  add(method: HttpMethod, rawPath: string, handler: CompiledPipeline): void
  match(method: string, rawPathname: string): RouteMatch
}
```

- Segment precedence: **static > mixed pattern (`/doc-:id.pdf`) > `:param` > `*` wildcard**.
- `HEAD` automatically falls back to `GET` when no explicit `HEAD` route is registered.
- `ALL` matches any method not matched by a concrete verb.
- When a path matches another method, returns `{ kind: 'method_not_allowed', allowed }` (automatically adding `'HEAD'` whenever `'GET'` is allowed).

### `compileRouterTree` & Metadata Types

```ts
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | 'ALL'
export type RouterConstructor = new () => object

export interface RouteMeta {
  readonly method: HttpMethod
  readonly path: string
  readonly propertyKey: string | symbol
}

export interface RouterMeta {
  readonly prefix: string
  readonly children: readonly RouterConstructor[]
  readonly middleware: readonly Middleware[]
  readonly routes: readonly RouteMeta[]
  readonly methodMiddleware: ReadonlyMap<string | symbol, readonly Middleware[]>
}

export interface CompiledRoute {
  readonly method: HttpMethod
  readonly path: string
  readonly rawHandler: RouteHandler
  readonly middleware: readonly Middleware[]
  readonly pipeline: CompiledPipeline
}

export function compileRouterTree(
  RootRouter: RouterConstructor,
  globalMiddleware?: readonly Middleware[],
): CompiledRoute[]
```

---

## RFC 9110 Utilities

### ETag & Freshness

```ts
export interface ETagOptions {
  weak?: boolean // default: true
}

export interface FreshRequestHeaders {
  ifNoneMatch?: string | null | undefined
  ifModifiedSince?: string | null | undefined
  cacheControl?: string | null | undefined
}

export interface FreshResponseHeaders {
  etag?: string | null | undefined
  lastModified?: string | null | undefined
}

export function computeETag(body: string | Uint8Array, options?: ETagOptions): string
export function isFresh(reqHeaders: FreshRequestHeaders, resHeaders: FreshResponseHeaders): boolean
```

### Content Negotiation

```ts
export interface AcceptSpec {
  readonly type: string
  readonly subtype: string
  readonly q: number
  readonly specificity: number
  readonly index: number
  readonly params: Readonly<Record<string, string>>
}

export function parseAccept(header: string): AcceptSpec[]
export function negotiateAccept(
  acceptHeader: string | null | undefined,
  candidates: readonly string[],
): string | null
```

`negotiateAccept` supports full media types (`application/json`, `text/html; version=2`) and short aliases (`json`, `html`, `htm`, `text`, `txt`, `xml`, `bin`, `form`), ranking by `q`-value, RFC 9110 specificity (`type/subtype+params > type/subtype > type/* > */*`), and header order.

---

## URL Utilities

```ts
export function normalizePath(...segments: string[]): string
export function splitPathAndQuery(rawUrl: string): [pathname: string, queryString: string]
export function safeDecodeParam(segment: string): string
export function parseQuery(queryString: string): Record<string, string | string[]>
```

- `normalizePath`: Joins segments, guarantees a single leading `/`, collapses repeated slashes, and strips trailing slashes (preserving `'/'`).
- `splitPathAndQuery`: Handles both origin-form (`'/users/42?a=1'`) and absolute-form (`'http://host/users/42?a=1'`) URLs without constructing a `URL` object.
- `safeDecodeParam`: Fast-path returns `segment` untouched when no `'%'` is present; falls back cleanly on malformed percent-encoding instead of throwing `URIError`.
- `parseQuery`: Accepts an optional leading `'?'`, decodes `+` as space and percent-encoded UTF-8, aggregates repeated keys into `string[]`, and drops `__proto__`, `constructor`, and `prototype`.

---

## Microservice Runtime (`v2.1`)

### `createService(options)` & `serveService(options)`

Production-ready microservice bootstrap returning a [`ServiceApp`](../src/service.ts) (`createService`) or started [`RunningService`](../src/service.ts) (`serveService`):

- Mounts `/healthz`, `/readyz` (cached + deduplicated async readiness checks), and `/startupz` unless `probes: false`.
- Auto-mounts `/openapi.json` (OpenAPI 3.1.0) when `contracts` are provided unless `openapi: false`.
- Enables W3C `traceContext()`, structured NDJSON `requestLogger()`, RFC 9457 `problemErrorHandler()`, hardened body/socket limits (`maxBodyBytes: 1 MiB`, Slowloris timeouts), and `SIGTERM`/`SIGINT` graceful drain with `hooks.onStart`, `hooks.onReady`, and reverse-order `hooks.onShutdown`.

### Contracts, `@Handle(op)`, Typed Client & OpenAPI (`microdose/client`, `microdose/openapi`)

- `defineContract(prefix, operations)` & `route.{get,post,put,patch,delete,head,options}(path, spec?)` — Define Standard Schema v1 (`StandardSchemaV1` / `StandardJSONSchemaV1`) API contracts with zero runtime dependencies.
- `@Router(contract, childrenOrOptions?)` & `@Handle(operation, { validateResponse? })` — Stage 3 decorators enforcing `ContextOf<Op>` and `ResponseOf<Op>` at compile time and validating `params`, `query`, `headers`, and `body` into `422` RFC 9457 Problem Details at runtime.
- `createClient(contract, options)` — Browser/edge-safe typed RPC client (exported from `microdose/client` with zero `node:*` imports) supporting automatic child-span `traceparent` forwarding, `timeoutMs`, exponential-backoff jitter `retries` honoring `Retry-After`, and `ServiceClientError` decoding.
- `generateOpenApi(contracts, info)` — Generates OpenAPI 3.1.0 JSON via `StandardJSONSchemaV1` (`draft-2020-12`), exported from `microdose/openapi`.

### Observability & RFC 9457 Problem Details

- `traceContext(options?)`, `getTraceContext()`, `runWithTraceContext(trace, fn)`, `parseTraceparent(header)`, `generateTraceId()`, `generateSpanId()`.
- `createLogger(options?)`, `requestLogger(options?)` — Zero-dep NDJSON logger with trace correlation, nested key redaction, and `child(bindings)` support.
- `problemErrorHandler(options?)`, `problemDetails(options?)`, `toProblemDetails(err, ctx, options?)`, `sendProblem(ctx, problem, headers?)`, `isProblemDetails(val)`, `ctx.problem(init)`.
- Extended `HttpError` factories: `conflict`, `payloadTooLarge`, `unprocessableContent`, `validationError`, `tooManyRequests`, `serviceUnavailable`, `gatewayTimeout`.
- Context hardening: lazy `ctx.signal: AbortSignal`, cached `ctx.rawBody(): Promise<Uint8Array>`, and `ctx.headers`.

### Resilience & Security Middleware (`microdose/middleware`)

- `bodyLimit({ maxBytes, message? })`
- `timeout({ ms, message? })`
- `cors({ origin?, methods?, allowedHeaders?, exposedHeaders?, credentials?, maxAge? })`
- `securityHeaders({ xContentTypeOptions?, xFrameOptions?, referrerPolicy?, strictTransportSecurity?, crossOriginOpenerPolicy?, crossOriginResourcePolicy?, crossOriginEmbedderPolicy?, originAgentCluster?, xDnsPrefetchControl?, xDownloadOptions?, xPermittedCrossDomainPolicies?, xXssProtection?, contentSecurityPolicy?, contentSecurityPolicyReportOnly?, permissionsPolicy?, removePoweredBy? })`
- `rateLimit({ limit, windowMs, key?, store?, skip?, message? })` + `MemoryRateLimitStore`
- `idempotency({ header?, ttlMs?, methods?, store?, requireKey?, keyPrefix? })` + `MemoryIdempotencyStore`
- `webhookHmac({ secret, header, algorithm?, encoding?, prefix?, timestampHeader?, toleranceSec?, buildPayload?, skip? })` — supports single secret, sparse multi-secret arrays (`readonly (string | null | undefined)[]`), or async per-request `WebhookHmacSecretResolver` functions
- `problemDetails(options?)`, `traceContext(options?)`, `requestLogger(options?)`, `etag(options?)`, `xPoweredBy(value?)`

For full usage patterns and Kubernetes deployment guidance, see **[docs/microservices.md](./microservices.md)**.
