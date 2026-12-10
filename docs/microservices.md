# Production Microservices Guide

`microdose` v2.1 pairs its lean dual-runtime core (`createApp` / `serve`) with an additive, zero-dependency production microservice toolkit (`createService` / `serveService`, contract-first RPC, OpenAPI 3.1, W3C tracing, NDJSON logging, Kubernetes probes, graceful shutdown, and resilience middleware).

## Subpath Exports

| Entry point | Runtime safety | Contents |
|---|---|---|
| `microdose` | Bun & Node | Complete server core, `createService`, `serveService`, decorators (`@Router`, `@Handle`, `@Get`..`@All`, `@Use`), contracts, client, OpenAPI, middlewares |
| `microdose/client` | **Browser, Edge, Bun, Node (0 `node:*` imports)** | `defineContract`, `route.*`, `createClient`, `ServiceClientError`, Standard Schema v1 helpers & types |
| `microdose/openapi` | **Browser, Edge, Bun, Node (0 `node:*` imports)** | `generateOpenApi` (OpenAPI 3.1.0 via Standard JSON Schema v1) |
| `microdose/middleware` | Bun & Node | `bodyLimit`, `timeout`, `cors`, `securityHeaders`, `rateLimit`, `idempotency`, `webhookHmac`, `problemDetails`, `traceContext`, `requestLogger`, `etag`, `xPoweredBy` |

---

## 1. Contract-First Services & Typed RPC (Zero Codegen)

Share a single contract module across services and browser/edge consumers using any **Standard Schema v1** library (`zod`, `valibot`, `arktype`, `yup`, `typia`, or hand-written validators):

```ts
// contracts/orders.ts (safe to import in browsers via microdose/client)
import { defineContract, route } from 'microdose/client'
import { z } from 'zod' // or valibot / arktype / custom StandardSchemaV1

export const ordersContract = defineContract('/v1/orders', {
  get: route.get('/:id', {
    summary: 'Fetch an order',
    params: z.object({ id: z.string().min(1) }),
    response: z.object({ id: z.string(), sku: z.string(), qty: z.number() }),
  }),
  create: route.post('/', {
    summary: 'Create an order',
    body: z.object({ sku: z.string(), qty: z.number().int().positive() }),
    response: z.object({ id: z.string(), sku: z.string(), qty: z.number() }),
    status: 201,
  }),
})
```

### Server Implementation (`@Router(contract)` + `@Handle(op)`)

```ts
import { type ContextOf, Handle, Router, notFound, serveService } from 'microdose'
import { idempotency } from 'microdose/middleware'
import { ordersContract } from './contracts/orders.js'

@Router(ordersContract)
class OrdersController {
  @Handle(ordersContract.get)
  get(ctx: ContextOf<typeof ordersContract.get>) {
    // ctx.params.id is validated & typed!
    return { id: ctx.params.id, sku: 'SIGNET-925', qty: 1 }
  }

  @Handle(ordersContract.create, { validateResponse: true })
  create(ctx: ContextOf<typeof ordersContract.create>) {
    // ctx.body is validated & typed; HTTP status defaults to 201 from contract
    return { id: 'ord-1', sku: ctx.body.sku, qty: ctx.body.qty }
  }
}

const running = await serveService({
  name: 'orders-service',
  version: '1.0.0',
  routes: [OrdersController],
  contracts: [ordersContract], // auto-mounts GET /openapi.json (OpenAPI 3.1.0)
  use: [idempotency()],
  port: 3001,
})
```

### Inter-Service Client (`microdose/client`)

```ts
import { ServiceClientError, createClient } from 'microdose/client'
import { ordersContract } from './contracts/orders.js'

const orders = createClient(ordersContract, {
  baseUrl: 'http://orders-service:3001',
  timeoutMs: 3_000,
  retries: { maxAttempts: 3, baseDelayMs: 100 },
})

// Automatic child-span W3C traceparent + x-request-id forwarding when called inside a microdose service!
const order = await orders.create(
  { body: { sku: 'SIGNET-925', qty: 2 } },
  { headers: { 'Idempotency-Key': 'order-req-42' } },
)
```

---

## 2. Kubernetes Probes & Graceful `SIGTERM` Drain

`createService()` / `serveService()` automatically configures:

- **`GET /healthz`**: Trivial, non-blocking liveness probe (`200 { status: 'ok', service, uptimeSec }`).
- **`GET /startupz`**: Returns `503` while `hooks.onStart` runs, flipping to `200` once startup completes.
- **`GET /readyz`**: Runs configured `readinessChecks` in parallel with per-check `timeoutMs` (default `3s`), result caching (`cacheTtlMs` default `5s`), and **in-flight deduplication** (preventing K8s probe stampedes against databases). Instantly flips to `503 { status: 'draining' }` the moment shutdown begins.
- **Ordered Shutdown Sequence**:
  1. Detach OS signal listeners (`SIGTERM`, `SIGINT`).
  2. Flip `/readyz` to `503 draining`.
  3. Wait `shutdown.preStopDelayMs` (set e.g. `3_000` in Kubernetes so kube-proxy removes the pod IP before draining).
  4. Drain in-flight HTTP requests via graceful `server.close({ timeoutMs: drainTimeoutMs })`.
  5. Execute `hooks.onShutdown` in **reverse (LIFO)** order (closing queues/workers before DB pools).

```ts
await serveService({
  name: 'billing-service',
  routes: [BillingController],
  probes: {
    readinessChecks: [
      { name: 'postgres', timeoutMs: 2_000, cacheTtlMs: 5_000, check: () => db.ping() },
      { name: 'redis-cache', critical: false, check: () => redis.ping() },
    ],
  },
  shutdown: {
    preStopDelayMs: 3_000,
    drainTimeoutMs: 15_000,
  },
  hooks: {
    onStart: [() => db.connect(), () => worker.start()],
    onShutdown: [() => db.disconnect(), () => worker.stop()], // runs worker.stop() first, then db.disconnect()
  },
})
```

---

## 3. W3C Trace Context, NDJSON Logging & RFC 9457 Errors

- **Tracing**: `traceContext()` parses W3C `traceparent` / `tracestate` (strictly rejecting all-zero IDs and version `ff`), mints a fresh span ID per hop, echoes `traceparent` and `x-request-id`, stores context in `AsyncLocalStorage` (`getTraceContext()`), and feeds `createClient()` automatically.
- **Structured Logging**: `createLogger()` emits single-line NDJSON auto-enriched with `traceId`, `spanId`, and `requestId`, redacts sensitive keys (`authorization`, `password`, `token`, `secret`, `cookie`), and accepts any custom `write` sink or compatible `Logger` (such as Pino).
- **RFC 9457 `application/problem+json`**: `createService()` installs `problemErrorHandler()` by default (and `createApp()` users can opt in via `problemDetails()` middleware or `onError: problemErrorHandler()`). Unknown internal errors redact stack traces/messages unless `exposeInternalErrors: true`.

---

## 4. Resilience & Security Middleware (`microdose/middleware`)

- `bodyLimit({ maxBytes })` — Rejects oversized requests with `413` while caching `ctx.rawBody()` so downstream `ctx.json()` stays readable.
- `timeout({ ms })` — Links an abort controller into `ctx.signal` and returns `504 Gateway Timeout` on expiry without unhandled rejections.
- `cors({ origin, credentials, methods, allowedHeaders, exposedHeaders, maxAge })` — Automatically synthesizes `OPTIONS` preflight routes so browsers never hit `405 Method Not Allowed`.
- `securityHeaders({ xContentTypeOptions, xFrameOptions, referrerPolicy, strictTransportSecurity, contentSecurityPolicy, permissionsPolicy, removePoweredBy, ... })` — Sets OWASP-aligned HTTP security headers on both success and error responses while preserving route-level overrides and stripping `X-Powered-By` by default.
- `rateLimit({ limit, windowMs, key, store, skip })` — Emits standard `RateLimit-*` + `Retry-After` headers; defaults to bounded `MemoryRateLimitStore` (`maxEntries: 10_000`), pluggable with Redis via `RateLimitStore`.
- `idempotency({ header, ttlMs, methods, store, requireKey, keyPrefix })` — SHA-256 request body fingerprinting (`409` on payload mismatch or concurrent in-flight duplicate), replays cached responses with `Idempotency-Replayed: true`, releases keys on 5xx errors; pluggable via `IdempotencyStore`.
- `webhookHmac({ secret, header, algorithm, encoding, prefix, timestampHeader, toleranceSec, buildPayload, skip })` — Constant-time raw-body HMAC verification supporting single secrets, sparse multi-secret arrays, async per-request secret resolvers, replay-window timestamps, and `skip` predicates without consuming `ctx.json()`.

See the runnable two-service example in [`example/microservice/`](../example/microservice/).
