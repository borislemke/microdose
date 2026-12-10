# Migrating from `microdose` v0.8 to v2.0

`microdose` v2.0 is a complete ground-up rewrite built for **Node 22+**, **Bun 1.3+**, native **ESM**, and **TC39 Stage 3 decorators**. This guide maps every v0.8 (`0.8.1`) pattern to its v2.0 equivalent.

---

## 1. Runtime & Project Configuration

1. **Runtime**: Upgrade to **Node.js `>= 22.0.0`** or **Bun `>= 1.3.10`**.
2. **ESM**: Add `"type": "module"` to your `package.json`. `microdose` v2 is ESM-only.
3. **TypeScript Decorators**: Remove `"experimentalDecorators": true` and `"emitDecoratorMetadata": true` from `tsconfig.json`. `microdose` v2 uses standard TC39 Stage 3 decorators (supported natively in TypeScript 5+ and Bun 1.3+).

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true
  }
}
```

---

## 2. API Mapping Table

| v0.8 (`0.8.1`) | v2.0 | Notes |
|---|---|---|
| `uApp.bootstrap(App, { port })` | `await serve(App, { port })` | Returns `Server` (`port`, `hostname`, `url`, `runtime`, `close()`). |
| `uApp.createServer(port, http)` | `createApp(App, opts).listen({ port })` | Supports multiple isolated `App` instances and `app.fetch(req)`. |
| `uApp.TURBO_MODE` / `{ turboMode: true }` | **Removed** | Replaced by O(1) static `Map` + radix trie + Bun AOT routes; no unsafe routing bypasses. |
| `uApp.defaultRoute = (req, res) => ...` | `createApp(App, { notFound: (ctx) => ... })` | Scoped per application instance instead of global mutable state. |
| `(req: uRequest, res: uResponse) => void` | `(ctx: Context) => HandlerResult \| Promise<HandlerResult>` | Handlers return values (`ctx.json()`, `ctx.html()`, `Response`, plain objects) instead of mutating `res`. |
| `uRequest` / `uRequeste` | `Context` | `uRequeste` removed; `ctx.request` exposes standard Web `Request`. |
| `req.params` | `ctx.params` | Decoded route parameters (`Record<string, string>`). |
| `req.local` | `ctx.locals` | Lazily allocated per-request state object (`Record<string, unknown>`). |
| `req.get('header')` | `ctx.get('Header-Name')` | Strictly reads request headers (no longer mixes `req.local` with headers). |
| `req.body` (via `body-parser`) | `await ctx.json<T>()` / `await ctx.text()` / `await ctx.arrayBuffer()` | Built-in body parsing; invalid JSON throws `400 Bad Request`. |
| `res.send(data)` | `return ctx.send(data)` | Also `ctx.json()`, `ctx.html()`, `ctx.text()`, `ctx.empty()`. |
| `res.status(201).send(data)` | `return ctx.status(201).json(data)` or `return ctx.json(data, 201)` | Chainable status + headers on `ctx`. |
| `res.set('X-Foo', 'bar')` | `ctx.set('X-Foo', 'bar')` | Chainable; use `ctx.append()` for multi-value headers like `Set-Cookie`. |
| `res.sendStatus(404)` | `return ctx.sendStatus(404)` | Uses canonical RFC reason phrases (`STATUS_TEXT`) instead of `404: NOT_FOUND`. |
| `HTTPStatusCodes` | `HttpStatus` | Consistent `Http*` casing with `HttpError` and `HttpMethod`. |
| `@uMethod.{get,post,put,patch,delete}` | `@Get`, `@Post`, `@Put`, `@Patch`, `@Delete`, `@Head`, `@Options`, `@All` | Direct PascalCase decorators (avoids JS `delete` keyword); `this` is bound to router instance. |
| `@uRouter({ prefix, children, middleware })` | `@Router('/prefix', [Children])` or `@Router({ prefix, children, use })` | Added string/children shorthands; `middleware` renamed to `use`; added `@Use(...)` for classes and methods. |
| Express `(req, res, next)` middleware | Async onion `(ctx, next) => Promise<HandlerResult>` | See middleware migration example below. |
| `parseurl` dependency | **Removed** | Built-in zero-dep URL/query parser (`ctx.query` now supported natively). |

---

## 3. Before & After Example

### v0.8

```ts
import bodyParser from 'body-parser'
import { uApp, uMethod, uRequest, uResponse, uRouter } from 'microdose'

@uRouter({ prefix: '/users' })
class UsersRouter {
  @uMethod.get('/:id')
  getOne(req: uRequest, res: uResponse) {
    res.send({ id: req.params.id })
  }

  @uMethod.post('/')
  create(req: uRequest, res: uResponse) {
    res.status(201).send({ created: true, body: req.body })
  }
}

@uRouter({
  children: [UsersRouter],
  middleware: [bodyParser.json()],
})
class AppRouter {
  @uMethod.get('/')
  hello(_req: uRequest, res: uResponse) {
    res.send('Hello world!')
  }
}

uApp.bootstrap(AppRouter, { port: 3000 })
```

### v2.0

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

@Use(etag())
@Router('/users')
class UsersRouter {
  @Get('/:id')
  getOne(ctx: Context) {
    return ctx.json({ id: ctx.params.id, filter: ctx.query.filter ?? null })
  }

  @Post('/')
  async create(ctx: Context) {
    const body = await ctx.json<{ name: string }>()
    return ctx.json({ created: true, body }, 201)
  }
}

@Router({
  children: [UsersRouter],
  use: [xPoweredBy('microdose')],
})
class AppRouter {
  @Get('/')
  hello(ctx: Context) {
    return ctx.html('Hello world!')
  }
}

const server = await serve(AppRouter, { port: 3000 })
console.log(`Listening on ${server.url} (${server.runtime})`)
```

---

## 4. Migrating Middleware

Express-style callback middleware `(req, res, next)` is replaced by async onion middleware:

```ts
import { isPayload, type Middleware } from 'microdose'

const requestTimer: Middleware = async (_ctx, next) => {
  const start = performance.now()
  const result = await next()
  const ms = (performance.now() - start).toFixed(2)

  if (isPayload(result)) {
    result.headers.set('Server-Timing', `total;dur=${ms}`)
    return result
  }

  const headers = new Headers(result.headers)
  headers.set('Server-Timing', `total;dur=${ms}`)
  return new Response(result.body, { status: result.status, headers })
}
```

> **Note**: Calling `ctx.set(...)` *before* `await next()` applies to payloads built during downstream handler execution. To add or inspect headers *after* `await next()`, mutate `result.headers` when `isPayload(result)` or clone the returned Web `Response`.

---

## 5. Behavioral Differences to Watch For

- **Lean defaults**: `microdose` v2 does not send `ETag` or `X-Powered-By` unless you attach `etag()` and/or `xPoweredBy()`.
- **`405 Method Not Allowed`**: Requests matching an existing path with an unsupported HTTP verb now return `405` with a sorted `Allow` header instead of `404`.
- **Automatic `HEAD`**: Every `GET` route automatically answers `HEAD` requests with matching headers and an empty body.
- **Root wildcard `/*` fixed**: Defining `@Get('/')` alongside `@Get('/*')` now matches `/` first as expected (`static > pattern > :param > *`).
- **UTF-8 `Content-Length` & falsy payloads**: `ctx.send('🚀🔥')` reports `Content-Length: 8` (UTF-8 bytes, not UTF-16 code units), and `ctx.send(0)` / `ctx.send(false)` serialize as `'0'` / `'false'` instead of empty responses.
- **Error isolation**: Unhandled synchronous throws and rejected promises return `500 Internal Server Error` without leaking raw error messages; throw `HttpError` (or helper factories like `badRequest()`, `notFound()`) for intentional client-visible HTTP errors.
