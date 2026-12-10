# microdose

[![CI](https://github.com/borislemke/microdose/actions/workflows/ci.yml/badge.svg)](https://github.com/borislemke/microdose/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/microdose)](https://www.npmjs.com/package/microdose)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE.md)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](./package.json)
[![TypeScript: Stage 3 Decorators](https://img.shields.io/badge/TypeScript-Stage%203%20Decorators-3178C6.svg)](./tsconfig.json)
[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](./.node-version)
[![Bun >= 1.3.10](https://img.shields.io/badge/bun-%3E%3D1.3.10-f9f1e1.svg)](https://bun.sh)

A **microservice-centric TypeScript framework** for **Bun 1.3+** and **Node 22+**, designed for **minimal setup and minimal overhead**.

- **Minimal setup, zero ceremony**: No DI containers, no module boilerplate, no codegen, no `experimentalDecorators`. Define routes with standard TC39 Stage 3 decorators (`@Router`, `@Handle`, `@Get`, `@Post`, `@Use`) and start lean with `serve()` or production-hardened with `serveService()`.
- **Zero runtime dependencies** (`"dependencies": {}`): Smaller container images, instant cold starts, and minimal supply-chain surface — verified with `publint` and `attw`.
- **Contract-first RPC & OpenAPI 3.1**: Share `defineContract()` schemas (any **Standard Schema v1** library: Zod, Valibot, ArkType, Yup, Typia) across `@Handle(op)` server validation, browser/edge-safe `microdose/client` (`createClient` with retries, timeouts, auto-`traceparent`), and `microdose/openapi` (`generateOpenApi`).
- **Production microservice rails out of the box**: `createService()` / `serveService()` adds `/healthz`, cached deduplicated `/readyz`, `/startupz`, `SIGTERM`/`SIGINT` graceful HTTP drain, `onStart`/`onReady`/`onShutdown` lifecycle hooks, W3C `traceparent` + `AsyncLocalStorage`, NDJSON structured logging, RFC 9457 `application/problem+json`, and `microdose/middleware` (`bodyLimit`, `timeout`, `cors`, `securityHeaders`, `rateLimit`, `idempotency`, `webhookHmac`).
- **Minimal runtime overhead & tiny footprint**: Compiles routes AOT to `Bun.serve({ routes })` on Bun and writes directly to `node:http` on Node, keeping latency and RSS close to raw runtime servers (~70–84 MB RSS on Bun).
- **Lean by default, opt-in HTTP primitives**: Keep `createApp()` / `serve()` ultra-lean when you want raw HTTP speed, or use `createService()` / `serveService()` when you want full production microservice defaults.

## Installation

```bash
npm install microdose
# or
bun add microdose
```

### Requirements

- **Node.js `>= 22.0.0`** or **Bun `>= 1.3.10`**
- **ESM** (`"type": "module"` in `package.json`)
- **TypeScript `>= 5.0`** with standard TC39 Stage 3 decorators — do **not** enable `experimentalDecorators` in `tsconfig.json`.

## Quick Start

Stand up a structured, composable service in a single file:

```ts
import {
  type Context,
  Get,
  Post,
  Router,
  Use,
  etag,
  serve,
  xPoweredBy,
} from 'microdose'

@Use(xPoweredBy('microdose'), etag())
@Router('/api')
class ApiRouter {
  @Get('/users/:id')
  getUser(ctx: Context) {
    return ctx.json({
      id: ctx.params.id,
      fields: ctx.query.fields ?? null,
    })
  }

  @Get('/items/:id')
  getItem(ctx: Context) {
    const id = ctx.params.id ?? ''
    return ctx.format({
      'application/json': () => ctx.json({ id, kind: 'item' }),
      'text/html': () => ctx.html(`<h1>Item ${id}</h1>`),
      'text/plain': () => ctx.text(`Item ${id}`),
    })
  }

  @Post('/users')
  async createUser(ctx: Context) {
    const body = await ctx.json<{ name: string; role: string }>()
    return ctx.json({ created: true, ...body }, 201)
  }
}

@Router('/', [ApiRouter])
class AppRouter {
  @Get('/')
  hello(ctx: Context) {
    return ctx.html('Hello world!')
  }
}

const server = await serve(AppRouter, { port: 3000 })
console.log(`Listening on ${server.url} (${server.runtime})`)
```

## Core API Highlights

### Decorators (`@Router`, `@Get` / `@Post` / …, `@Use`)

- `@Router('/prefix')`, `@Router('/prefix', [Children])`, or `@Router({ prefix, children, use })`: Composes modular service routes and nested child routers cleanly.
- `@Get`, `@Post`, `@Put`, `@Patch`, `@Delete`, `@Head`, `@Options`, `@All`: Binds routes to class methods with router instance `this` preserved (path defaults to `'/'`).
- `@Use(...middlewares)`: Attaches async onion middleware `(ctx, next) => HandlerResult | Promise<HandlerResult>` to a router class or individual endpoint.

### Context (`Context`) & Return Values

Handlers receive a single `Context` and return a `Payload`, standard Web `Response`, or plain value:

- **Request inspection**: `ctx.params`, `ctx.query`, `ctx.locals`, `ctx.get('Header-Name')`, `ctx.accepts(...)`, `await ctx.json<T>()`, `await ctx.text()`, `await ctx.arrayBuffer()`, `ctx.request`.
- **Response builders**: `ctx.json(data, status?)`, `ctx.text(str, status?)`, `ctx.html(str, status?)`, `ctx.send(data)`, `ctx.empty(204)`, `ctx.sendStatus(code)`, `ctx.format({ ... })`.
- **Chainable response modifiers**: `ctx.status(201).set('Cache-Control', 'public, max-age=60').append('Set-Cookie', 'a=1').vary('Accept').json(data)`.

### Production Microservice Bootstrap (`createService` / `serveService`)

For production services with Kubernetes probes, graceful `SIGTERM` drain, W3C tracing, structured NDJSON logs, RFC 9457 `application/problem+json`, OpenAPI 3.1, and contract-first validation:

```ts
import { type ContextOf, Handle, Router, serveService } from 'microdose'
import { createClient, defineContract, route } from 'microdose/client'
import { idempotency, rateLimit, timeout } from 'microdose/middleware'

const ordersContract = defineContract('/v1/orders', {
  create: route.post('/', { body: CreateOrderSchema, response: OrderSchema, status: 201 }),
})

@Router(ordersContract)
class OrdersController {
  @Handle(ordersContract.create, { validateResponse: true })
  create(ctx: ContextOf<typeof ordersContract.create>) {
    return { id: 'ord-1', sku: ctx.body.sku }
  }
}

const running = await serveService({
  name: 'orders-service',
  version: '1.0.0',
  routes: [OrdersController],
  contracts: [ordersContract], // auto-mounts GET /openapi.json
  use: [timeout({ ms: 5_000 }), rateLimit({ limit: 100, windowMs: 60_000 }), idempotency()],
  port: 3000,
})

// Typed inter-service client (browser & edge safe — zero node:* imports!)
const client = createClient(ordersContract, { baseUrl: running.url, retries: { maxAttempts: 3 } })
```

See the full **[Production Microservices Guide](./docs/microservices.md)** and runnable 2-service demo in **[`example/microservice/`](./example/microservice/)**.

### Opt-In Middleware (`microdose/middleware`)

`microdose` ships lean on `createApp()` and composable across both `createApp()` and `createService()`:

- **HTTP primitives**: `etag({ weak, retainedHeaders })`, `xPoweredBy('microdose')`
- **Resilience & security**: `bodyLimit`, `timeout`, `cors`, `securityHeaders`, `rateLimit`, `idempotency`, `webhookHmac`
- **Observability & errors**: `traceContext`, `requestLogger`, `problemDetails`

### Isolation, In-Process Testing (`app.fetch()`), & Error Handling

```ts
import { HttpError, createApp, etag } from 'microdose'

const app = createApp(AppRouter, {
  use: [etag()],
  notFound: (ctx) => ctx.json({ error: 'Not Found', path: ctx.path }, 404),
  onError: (err, ctx) => {
    if (err instanceof HttpError) {
      return ctx.json({ error: err.message }, err.status)
    }
    return ctx.json({ error: 'Internal Server Error' }, 500)
  },
})

// Test or invoke directly without binding a socket:
const res = await app.fetch(new Request('http://localhost/'))

// Or bind a native server with clean shutdown:
const server = await app.listen({ port: 0, hostname: '127.0.0.1' })
await server.close()
```

Throw `HttpError` or built-in factories (`badRequest`, `unauthorized`, `forbidden`, `notFound`, `methodNotAllowed`, `notAcceptable`, `internalServerError`) from any handler or middleware to short-circuit cleanly to `onError`.

## Overhead & Footprint Benchmarks

Measured to verify how little CPU and memory overhead `microdose` adds on top of raw `node:http` / `Bun.serve` across a parity-verified **20-route** service (`oha 1.17.0`, `-c 128`, 3 × 5s trials on Apple M1 Max). Parity Mode runs identical weak SHA-1 ETag hashing, `If-None-Match` → `304`, RFC 9110 `Accept` + `Vary: Accept`, UTF-8 `Content-Length`, and `X-Powered-By` across every framework.

### Node.js (`v26.13.0`) — Median Req/sec & Peak RSS

| Framework | Static HTML | Dynamic JSON | Conditional 304 | Negotiate `Accept` | POST JSON | Lean JSON | Peak RSS |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw `node:http` | 68,160 | 61,340 | 62,271 | 53,953 | 56,221 | 70,680 | 132.0 MB |
| **microdose v2** | **66,385** | **61,256** | **61,379** | **58,512** | **53,264** | **69,299** | **133.5 MB** |
| Fastify 5 | 62,979 | 59,367 | 59,722 | 51,525 | 50,180 | 67,354 | 143.3 MB |
| Koa 3 | 50,173 | 42,421 | 39,232 | 35,982 | 37,563 | 47,090 | 149.1 MB |
| Express 5 | 46,140 | 41,540 | 41,090 | 36,776 | 36,810 | 46,288 | 152.0 MB |
| Hono 5 | 26,385 | 25,355 | 23,939 | 23,624 | 41,885 | 60,767 | 158.9 MB |

### Bun (`1.3.14`) — Median Req/sec & Peak RSS

| Framework | Static HTML | Dynamic JSON | Conditional 304 | Negotiate `Accept` | POST JSON | Lean JSON | Peak RSS |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw `Bun.serve` | 71,504 | 61,667 | 63,127 | 57,509 | 57,274 | 71,185 | 71.6 MB |
| **microdose v2** | **66,255** | **61,427** | **62,223** | **57,874** | **55,656** | **71,183** | **84.2 MB** |
| Elysia 1.4 | 57,475 | 49,160 | 51,997 | 43,603 | 41,053 | 68,799 | 140.6 MB |
| Fastify 5 | 51,523 | 49,009 | 49,939 | 44,106 | 38,373 | 56,260 | 155.3 MB |
| Express 5 | 46,897 | 42,676 | 42,116 | 38,057 | 30,813 | 46,832 | 199.3 MB |
| Hono 5 | 24,774 | 24,205 | 19,747 | 22,290 | 45,169 | 66,671 | 372.9 MB |

Full methodology, latency percentiles (`p50`/`p95`/`p99`), pinned versions, and reproduction commands: **[BENCHMARK.md](./BENCHMARK.md)**.

## Documentation

- **[Production Microservices Guide](./docs/microservices.md)** — `createService`, Standard Schema contracts, typed RPC client, OpenAPI 3.1, K8s probes, graceful shutdown, tracing, idempotency, and webhooks
- **[API Reference](./docs/api.md)** — Complete documentation for every export in `microdose`, `microdose/client`, `microdose/openapi`, and `microdose/middleware`
- **[Architecture Guide](./docs/architecture.md)** — Stage 3 metadata registry, `RadixRouter`, sync post-hook collapse, and Bun/Node adapters
- **[v0.8 → v2.0 Migration Guide](./docs/migration-v2.md)** — Side-by-side upgrade reference from v0.x
- **[Benchmarks](./BENCHMARK.md)** — Full parity-verified overhead & footprint benchmark suite
- **[Changelog](./CHANGELOG.md)** — Release history and breaking changes
- **[Contributing](./CONTRIBUTING.md)** — Local setup, scripts, and architectural invariants
- **[Security Policy](./SECURITY.md)** — Supported versions and private vulnerability reporting
- **[Code of Conduct](./CODE_OF_CONDUCT.md)** — Community standards

## Development

```bash
bun install
npm run typecheck           # Strict TS check (src + test + example + benchmark + scripts)
npm run lint                # Biome lint & format check
npm run build               # Clean ESM build (dist/ + .d.ts + inline sourcemaps)
npm test                    # Run full test suite on BOTH Bun and Node
npm run test:coverage:bun   # Bun coverage (>= 85% lines/functions)
npm run test:coverage:node  # Node coverage (>= 85% lines/functions)
npm run check:pkg           # build + publint --strict + attw + Node/Bun/TS tarball smoke test
npm run bench:parity        # Verify HTTP parity across all 12 benchmark servers
npm run bench:all           # Run full Node + Bun oha benchmarks -> BENCHMARK.md
```

## License

[MIT](./LICENSE.md) © 2017-2026 Boris Lemke
