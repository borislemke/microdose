# microdose

[![CI](https://github.com/borislemke/microdose/actions/workflows/ci.yml/badge.svg)](https://github.com/borislemke/microdose/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/microdose)](https://www.npmjs.com/package/microdose)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE.md)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](./package.json)
[![TypeScript: Stage 3 Decorators](https://img.shields.io/badge/TypeScript-Stage%203%20Decorators-3178C6.svg)](./tsconfig.json)
[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](./.node-version)
[![Bun >= 1.3.10](https://img.shields.io/badge/bun-%3E%3D1.3.10-f9f1e1.svg)](https://bun.sh)

A zero-dependency TypeScript HTTP micro-framework for **Bun 1.3+** and **Node 22+**, built on native **TC39 Stage 3 decorators**.

- **Zero runtime dependencies** (`"dependencies": {}`) — clean ESM package verified with `publint` and `attw`.
- **Dual-runtime native**: AOT `Bun.serve({ routes })` compilation on Bun + zero-`Request`-allocation direct `node:http` hot path on Node.
- **Lean by default, RFC 9110 opt-in**: Two-tier O(1) static + radix router with zero-copy `etag()` (Express-identical weak/strong SHA-1 + `304 Not Modified`), `xPoweredBy()`, and RFC 9110 `ctx.accepts()` / `ctx.format()` content negotiation.
- **Web Standard & Multi-Instance**: Isolated `createApp()` instances with standard `app.fetch(req)` for serverless/testing plus `app.listen()` / `serve()` and graceful `server.close()`.
- **Strict TypeScript**: Compiled with `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, and `verbatimModuleSyntax`.

## Benchmark Snapshot

Median **Requests/sec** across a parity-verified **20-route** app (`oha 1.17.0`, `-c 128`, 3 × 5s trials on Apple M1 Max). Parity Mode enforces identical weak SHA-1 ETag hashing, `If-None-Match` → `304`, RFC 9110 `Accept` + `Vary: Accept`, UTF-8 `Content-Length`, and `X-Powered-By` on every framework — zero shortcuts.

### Node.js (`v26.13.0`)

| Framework | Static HTML | Dynamic JSON | Conditional 304 | Negotiate `Accept` | POST JSON | Lean JSON | Peak RSS |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw `node:http` | 68,160 | 61,340 | 62,271 | 53,953 | 56,221 | 70,680 | 132.0 MB |
| **microdose v2** | **66,385** | **61,256** | **61,379** | **58,512** | **53,264** | **69,299** | **133.5 MB** |
| Fastify 5 | 62,979 | 59,367 | 59,722 | 51,525 | 50,180 | 67,354 | 143.3 MB |
| Koa 3 | 50,173 | 42,421 | 39,232 | 35,982 | 37,563 | 47,090 | 149.1 MB |
| Express 5 | 46,140 | 41,540 | 41,090 | 36,776 | 36,810 | 46,288 | 152.0 MB |
| Hono 5 | 26,385 | 25,355 | 23,939 | 23,624 | 41,885 | 60,767 | 158.9 MB |

### Bun (`1.3.14`)

| Framework | Static HTML | Dynamic JSON | Conditional 304 | Negotiate `Accept` | POST JSON | Lean JSON | Peak RSS |
|---|---:|---:|---:|---:|---:|---:|---:|
| raw `Bun.serve` | 71,504 | 61,667 | 63,127 | 57,509 | 57,274 | 71,185 | 71.6 MB |
| **microdose v2** | **66,255** | **61,427** | **62,223** | **57,874** | **55,656** | **71,183** | **84.2 MB** |
| Elysia 1.4 | 57,475 | 49,160 | 51,997 | 43,603 | 41,053 | 68,799 | 140.6 MB |
| Fastify 5 | 51,523 | 49,009 | 49,939 | 44,106 | 38,373 | 56,260 | 155.3 MB |
| Express 5 | 46,897 | 42,676 | 42,116 | 38,057 | 30,813 | 46,832 | 199.3 MB |
| Hono 5 | 24,774 | 24,205 | 19,747 | 22,290 | 45,169 | 66,671 | 372.9 MB |

Full methodology, latency percentiles (`p50`/`p95`/`p99`), pinned versions, and reproduction commands: **[BENCHMARK.md](./BENCHMARK.md)**.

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

- `@Router('/prefix')`, `@Router('/prefix', [Children])`, or `@Router({ prefix, children, use })`: Registers a router class and optional nested child routers.
- `@Get`, `@Post`, `@Put`, `@Patch`, `@Delete`, `@Head`, `@Options`, `@All`: Binds routes to class methods with router instance `this` preserved (path defaults to `'/'`).
- `@Use(...middlewares)`: Attaches async onion middleware `(ctx, next) => HandlerResult | Promise<HandlerResult>` to a router class or individual method.

### Context (`Context`) & Return Values

Handlers receive a single `Context` and return a `Payload`, standard Web `Response`, or plain value:

- **Request inspection**: `ctx.params`, `ctx.query`, `ctx.locals`, `ctx.get('Header-Name')`, `ctx.accepts(...)`, `await ctx.json<T>()`, `await ctx.text()`, `await ctx.arrayBuffer()`, `ctx.request`.
- **Response builders**: `ctx.json(data, status?)`, `ctx.text(str, status?)`, `ctx.html(str, status?)`, `ctx.send(data)`, `ctx.empty(204)`, `ctx.sendStatus(code)`, `ctx.format({ ... })`.
- **Chainable response modifiers**: `ctx.status(201).set('Cache-Control', 'public, max-age=60').append('Set-Cookie', 'a=1').vary('Accept').json(data)`.

### Built-In Middleware

`microdose` ships lean by default (no implicit `ETag` or `X-Powered-By`). Opt in at global, router, or method scope:

- `etag({ weak: true, retainedHeaders })`: Zero-copy weak/strong SHA-1 ETag (`W/"<hexLen>-<27-char-b64>"`, byte-identical to Express 5) with RFC 9110 `If-None-Match` / `If-Modified-Since` → `304 Not Modified`.
- `xPoweredBy('microdose')`: Sets the `X-Powered-By` response header.

### Multi-Instance, `app.fetch()`, & Error Handling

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

// Invoke directly without binding a socket (unit tests, edge runtimes):
const res = await app.fetch(new Request('http://localhost/'))

// Or start a native server (auto-selects Bun.serve or node:http):
const server = await app.listen({ port: 0, hostname: '127.0.0.1' })
await server.close()
```

Throw `HttpError` or built-in factories (`badRequest`, `unauthorized`, `forbidden`, `notFound`, `methodNotAllowed`, `notAcceptable`, `internalServerError`) from any handler or middleware to short-circuit cleanly to `onError`.

## Documentation

- **[API Reference](./docs/api.md)** — Complete documentation for every export in `microdose`
- **[Architecture Guide](./docs/architecture.md)** — Stage 3 metadata registry, `RadixRouter`, sync post-hook collapse, and Bun/Node adapters
- **[v0.8 → v2.0 Migration Guide](./docs/migration-v2.md)** — Side-by-side upgrade reference from v0.x
- **[Benchmarks](./BENCHMARK.md)** — Full parity-verified dual-runtime benchmark suite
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
