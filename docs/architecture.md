# Architecture Guide

This document explains how `microdose` v2 keeps setup minimal and runtime CPU/memory overhead close to raw **Bun** and **Node.js** servers while shipping **zero runtime dependencies** and strict RFC 9110 semantics.

## High-Level Pipeline

```text
@Router / @Get / @Post / @Use       (TC39 Stage 3 decorators)
                │
                ▼
     compileRouterTree()            (WeakMap + Stage 3 metadata resolution,
                │                    cycle detection, instance binding,
                │                    sync post-hook pipeline collapse)
                ▼
          RadixRouter               (O(1) static Map + radix trie, 405 Allow)
          ╱         ╲
         ▼           ▼
   Bun Adapter    Node Adapter
 (AOT Bun.serve    (Direct node:http
  routes + fetch    zero-Web-Request
  fallback)         hot path)
```

---

## 1. Stage 3 Decorator Metadata Registry (`src/metadata.ts`, `src/decorators.ts`, `src/compiler.ts`)

Modern TypeScript compiles TC39 Stage 3 decorators across two very different runtime realities:

1. **Native Stage 3 `Symbol.metadata` runtimes** (e.g. Bun 1.3+): `context.metadata` is an object whose prototype chain mirrors class inheritance.
2. **Lowered runtimes without `Symbol.metadata`** (e.g. `tsc`-emitted JS running on Node 22–26): `context.metadata` is `undefined`.

To remain 100% deterministic across both environments without relying on global `Symbol.metadata` polyfills or string class names:

- **Identity via `WeakMap`**: `ROUTER_META`, `METHOD_ROUTES`, `METHOD_MIDDLEWARE`, `CLASS_MIDDLEWARE`, and `INSTANCE_DECORATORS` are keyed by constructor/function/instance references — never `constructor.name`. Duplicate class names in different modules or factory closures never collide and remain GC-collectible.
- **Native path (`context.metadata` present)**: Route decorators (`@Get`, `@Post`, etc.) and `@Use` store own-class maps under private symbols (`META_OWN_ROUTES`, `META_OWN_MIDDLEWARE`) on `context.metadata`. `@Router` walks the metadata prototype chain base-to-derived so subclass overrides replace parent route bindings cleanly.
- **Fallback path (`context.metadata` absent)**: Route decorators and `@Use` register `context.addInitializer` hooks tagged with a monotonic `routerEpoch` counter. When `compileRouterTree()` instantiates `new RouterClass()`, `resolveInstanceMetadata()` pairs the recorded entries with prototype chain depth (`buildProtoDepthMap`), preserving exact subclass overrides and even surviving wrapping Stage 3 method decorators.
- **Class decorator ordering**: `@Use` can appear either above or below `@Router` on a class. If placed below, it stashes middleware in `CLASS_MIDDLEWARE` for `@Router` to merge; if placed above, it prepends directly onto the already-created `ROUTER_META` entry so execution is always top-to-bottom.

---

## 2. Two-Tier `RadixRouter` (`src/router.ts`)

Routing is split into two tiers per HTTP method:

1. **Tier 1 — O(1) Static `Map` (`_staticRoutes`)**:
   - Paths without `:` or `*` are stored in per-method `Map<string, FoundMatch>` tables with frozen `FoundMatch` objects (`EMPTY_PARAMS`), eliminating per-request result and params allocations on static routes.
   - `GET` and `POST` cache direct field references (`_getStatic`, `_getDynamic`, `_postStatic`, `_postDynamic`) to avoid an outer `Map.get(method)` lookup on the most common verbs.
2. **Tier 2 — Radix Trie (`_dynamicTrees`)**:
   - Dynamic paths walk segment-by-segment using `indexOf('/')` slicing (no `split('/')` array allocation during matching).
   - At each trie node, children are evaluated in strict precedence order:
     1. `staticChildren` (`Map<string, TrieNode>`)
     2. `patternChildren` (mixed-segment precompiled `RegExp`, e.g. `/files/doc-:id.pdf`)
     3. `paramChild` (`:param`)
     4. `wildcardChild` (`*` or `*rest`, capturing remaining path)
   - Only matched parameters are percent-decoded via `safeDecodeParam()`, which skips `decodeURIComponent` entirely when no `'%'` character is present.
3. **HTTP Method Semantics**:
   - `HEAD` automatically falls back to `GET` if no explicit `HEAD` route is registered.
   - `ALL` acts as a method-agnostic fallback after concrete verbs.
   - If a path exists under other methods, `match()` computes a sorted `Allow` list (auto-including `HEAD` whenever `GET` is present) and returns `{ kind: 'method_not_allowed', allowed }` → `405 Method Not Allowed`.

---

## 3. Zero-Copy `Payload` & Sync Post-Hook Collapse (`src/context.ts`, `src/middleware.ts`)

Most Web-Standard HTTP frameworks construct a `Response` object inside the route handler, forcing every post-processing middleware (such as `etag()` or `xPoweredBy()`) to clone `Headers`, call `await res.arrayBuffer()`, hash the copied buffer, and allocate a second `Response` — triggering asynchronous Promise hops and extra GC pressure on every request.

`microdose` avoids this overhead with two cooperating mechanisms:

### Flat-Header `Payload`

- Response builders (`ctx.json`, `ctx.text`, `ctx.html`, `ctx.send`, etc.) return a lightweight branded `Payload` object holding the raw `body` (`string | Uint8Array | null`), `contentType`, cached `byteLength`, and a plain object `_flatHeaders` (`Record<string, string | string[]> | null`).
- A case-insensitive `Map` (`payload.headers`) is only materialized lazily if userland middleware explicitly accesses `payload.headers`.
- On hot wire paths, `_flatHeaders` is handed directly to Node's `res.writeHead(status, flat)` or Bun's `new Response(body, { status, headers })` with zero `Headers` or `Map` allocations.
- `etag()` computes UTF-8 `byteLength` once, stores it on `payload.byteLength`, hashes the body directly with `Bun.SHA1.hash` (on Bun) or `node:crypto.hash('sha1', ...)` (on Node), and mutates the payload in-place — reusing `payload.byteLength` for `Content-Length` without recounting UTF-8 bytes.

### Sync Post-Hook Pipeline Collapse

- Built-in post-processing middlewares (`etag()`, `xPoweredBy()`) attach a `SyncPostHook` symbol (`SYNC_POST_HOOK`) alongside their standard async `(ctx, next)` function.
- During `composePipeline()`, consecutive sync post-hooks are collapsed into a single specialized wrapper (`1`-hook and `2`-hook fast paths).
- On synchronous routes (such as `GET /`, `GET /api/users/:id`, or `GET /api/items/:id`), the entire handler + `etag()` + `xPoweredBy()` pipeline runs **100% synchronously** with zero `Promise` allocations.
- On async routes (such as `POST /api/users` reading a JSON body), collapsed post-hooks attach only a **single** `.then()` continuation instead of one `async`/`await` frame per middleware.
- This is why `microdose` runs RFC 9110 `etag()` at **~2.5× the throughput** of `hono/etag` under identical parity conditions without caching ETags.

---

## 4. Dual-Runtime Native Adapters (`src/adapters/`)

### Bun Adapter (`src/adapters/bun.ts`)

When running on Bun (`runtime: 'bun'` or `'auto'`):

- **AOT Route Table Compilation**: Static routes and Bun-compatible `:param` routes (`isBunNativePath()`) are compiled directly into `Bun.serve({ routes })`, delegating URL matching and param extraction to Bun's native Zig router.
- **Mixed-Segment Shadow Prevention**: Before registering a `:param` route in `Bun.serve({ routes })`, `couldParamRouteShadowMixed()` checks whether any registered mixed-segment route (e.g. `/files/doc-:id.pdf`) could be shadowed by a broader `:param` route (e.g. `/files/:name`). Shadowing `:param` routes are automatically deferred to the `fetch` fallback (`RadixRouter`) so `static > pattern > :param > *` precedence is 100% identical on Bun and Node.
- **Explicit `HEAD` Synthesis**: Every `GET` route registered in `Bun.serve({ routes })` automatically receives a companion `HEAD` entry (unless an explicit `@Head` route exists) that executes the same pipeline (including `etag()` / `304` / `Content-Length`) and suppresses the response body.
- **Lazy `ctx.path`**: Dynamic AOT routes pass `path = null` into `WebContext` and only slice the pathname out of `req.url` if handler code accesses `ctx.path`.
- **Fetch Fallback**: Wildcard routes (`*`), `ALL` routes, mixed-segment routes, `405 Method Not Allowed`, and `404 Not Found` fall through seamlessly to `createWebFetchHandler(router, options)`.

### Node Adapter (`src/adapters/node.ts`)

When running on Node (`runtime: 'node'` or `'auto'` on Node):

- **Zero-Web-Request Hot Path**: Incoming `node:http` `IncomingMessage` requests are wrapped directly in a lightweight `NodeContext` without constructing a WHATWG `Request` or Undici `Headers` object.
- **Origin-Form URL Fast Path**: `req.url` starts with `'/'`, so pathname and query string are split with a single `indexOf('?')` — zero `new URL()` allocations.
- **Single-Chunk Body Fast Path**: `readIncomingBody()` avoids allocating a `chunks` array or calling `Buffer.concat()` when small payloads (such as JSON POST bodies) arrive in a single TCP chunk.
- **Direct Wire Serialization**: `writePayloadToNode()` writes `res.writeHead(status, flat)` and `res.end(body)` directly; Web `Response` objects returned by handlers are supported transparently via `writeWebResponseToNode()`.
- **Lazy Web `Request`**: If a handler reads `ctx.request`, `NodeContext` lazily constructs and caches a standards-compliant `Request` backed by `Readable.toWeb(req)` (with `duplex: 'half'`).

---

## 5. RFC 9110 Content Negotiation (`src/negotiate.ts`)

- `negotiateAccept()` includes a zero-allocation fast path for simple single exact media types (e.g. `Accept: application/json`), bypassing parser allocations completely on typical API traffic.
- Complex `Accept` headers (multiple media ranges, `q`-values, wildcards, and media type parameters) are parsed in a single index-scanning pass with zero regexes (immune to ReDoS) and ranked strictly by RFC 9110 `q`-value → specificity → declaration order.
- `ctx.format()` automatically calls `ctx.vary('Accept')`, sets the matched default `Content-Type` (while respecting explicit `ctx.set('Content-Type', ...)` overrides), restores state if a handler throws, and throws `406 Not Acceptable` (with `Vary: Accept`) when no candidate matches and no `default` handler is provided.

---

## 6. Browser/Edge Safety Boundary & Production Microservice Layer (`v2.1`)

`microdose` cleanly separates its pure Web-Standard contract/client/OpenAPI graph from its Bun/Node server runtime:

- **Pure Web Boundary (`microdose/client` & `microdose/openapi`)**: `schema.ts`, `contract.ts`, `client.ts`, `openapi.ts`, `ambient_trace.ts`, `problem_types.ts`, and `url.ts` contain **zero `node:*` imports** and **zero `Buffer` references** — verified automatically in CI and `scripts/smoke-pack.mjs`.
- **Ambient Trace Bridge (`src/ambient_trace.ts`)**: `src/trace.ts` registers an `AsyncLocalStorage`-backed trace provider on a shared global symbol (`Symbol.for('microdose.ambientTraceProvider')`). `createClient()` reads that hook if present to mint fresh child W3C `traceparent` headers automatically inside microservices while remaining 100% browser/edge-safe.
- **Zero-Overhead Lean Preservation**: `createApp()` never allocates `AsyncLocalStorage`, `AbortController`, or probe routes unless opted in. `ctx.signal` attaches disconnect listeners lazily on first read, and `WebContext` preserves Bun's native C++ `req.json()` fast path whenever neither `rawBody()` nor `maxBodyBytes` is active.
- **Automatic CORS Preflight Synthesis**: When `cors()` middleware is mounted on any route tree, `compileRouterTree()` synthesizes matching `OPTIONS` routes (running only middleware up to `cors()`) for paths without an explicit `@Options`/`@All` handler — avoiding `405` failures without adding runtime router overhead.
