# Changelog

All notable changes to `microdose` are documented in this file.

The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.2.0] - 2026-12-10

Additive security & webhook middleware release — 100% backwards-compatible with `v2.1.0`.

### Added

- **`securityHeaders()` Middleware (`microdose/middleware` & `microdose`)**:
  - Zero-dependency HTTP security headers middleware with OWASP-aligned defaults (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Strict-Transport-Security`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, `Origin-Agent-Cluster`, `X-DNS-Prefetch-Control`, `X-Download-Options`, `X-Permitted-Cross-Domain-Policies`, `X-XSS-Protection`, plus opt-in `Cross-Origin-Embedder-Policy`, `Content-Security-Policy`, `Content-Security-Policy-Report-Only`, and `Permissions-Policy`).
  - Supports structured camelCase directive maps or raw strings for CSP and `Permissions-Policy`, strips `X-Powered-By` by default (`removePoweredBy`), preserves route-level header overrides, pre-compiles header tuples once at boot, and decorates both normal and thrown error responses.
- **Dynamic & Sparse Multi-Secret `webhookHmac()` Support**:
  - Extended `webhookHmac({ secret, skip })` to accept sparse optional secret arrays (`readonly (string | null | undefined)[]` such as `[process.env.PRIMARY_SECRET, process.env.SECONDARY_SECRET]`), async per-request secret resolvers (`WebhookHmacSecretResolver` for multi-tenant secrets and live rotation), and a `skip(ctx)` predicate.
  - Fails closed with `401 Unauthorized` (`WEBHOOK_SECRET_MISSING`) whenever a dynamic resolver yields no active secrets, and performs constant-time dummy verification even on signature length mismatches.

## [2.1.0] - 2026-12-10

Production-ready, zero-dependency, contract-first microservice expansion — 100% additive and backwards-compatible with `v2.0.0`.

### Added

- **Production Microservice Facade (`createService` / `serveService`)**:
  - Built-in Kubernetes probes: `/healthz` (non-blocking liveness), `/startupz` (`503` → `200` after `onStart`), and `/readyz` (parallel cached dependency checks with in-flight deduplication and automatic `503 draining` flip on shutdown).
  - Coordinated `SIGTERM` / `SIGINT` graceful shutdown (`readyz → 503` → `preStopDelayMs` → HTTP drain → reverse-order `onShutdown` hooks → clean signal listener teardown).
  - Multi-router array support (`routes: [RouterA, RouterB]`) and automatic `/openapi.json` mounting from `contracts`.
- **Contract-First Vertical Slice (Zero Codegen, Standard Schema v1)**:
  - `defineContract(prefix, operations)` + `route.{get,post,put,patch,delete,head,options}` compatible with Zod, Valibot, ArkType, Yup, Typia, and custom Standard Schema v1 validators.
  - `@Router(contract)` and Stage 3 `@Handle(op, { validateResponse })` decorator with compile-time `ContextOf<Op>` / `ResponseOf<Op>` enforcement and exhaustive `422` RFC 9457 validation.
  - Browser/edge-safe `microdose/client` subpath (`createClient`, `ServiceClientError`, zero `node:*` imports, zero `Buffer` references) with automatic W3C `traceparent` child-span forwarding, per-call timeouts, exponential-backoff jitter retries honoring `Retry-After`, and RFC 9457 decoding.
  - Browser/edge-safe `microdose/openapi` subpath (`generateOpenApi`) generating OpenAPI 3.1.0 documents via `StandardJSONSchemaV1` (`draft-2020-12`).
- **Observability & RFC 9457 Problem Details**:
  - Strict W3C Trace Context (`traceparent`/`tracestate`) + `AsyncLocalStorage` (`traceContext`, `getTraceContext`, `runWithTraceContext`, `parseTraceparent`).
  - Zero-dependency NDJSON structured logger (`createLogger`, `requestLogger`) with automatic trace correlation, secret redaction, circular/BigInt/Error serialization, and pluggable sink.
  - RFC 9457 `application/problem+json` support (`problemErrorHandler`, `problemDetails`, `toProblemDetails`, `sendProblem`, `ctx.problem()`) and extended `HttpError` factories (`conflict`, `payloadTooLarge`, `unprocessableContent`, `validationError`, `tooManyRequests`, `serviceUnavailable`, `gatewayTimeout`).
- **Server Hardening & Graceful Drain**:
  - Graceful `server.close({ force?, timeoutMs? })` and `server.inFlight` tracking on both Bun and Node.
  - Bounded request body limits (`maxBodyBytes` → `413` across `Content-Length`, chunked transfer encoding, and `app.fetch()`), Node Slowloris hardening (`headersTimeoutMs`, `requestTimeoutMs`, `keepAliveTimeoutMs`, `maxRequestsPerSocket`), Bun `idleTimeoutSec`.
  - Lazy `ctx.signal: AbortSignal` (linked to client disconnects and `timeout()` middleware) and cached `ctx.rawBody()` (allowing `webhookHmac()`, `idempotency()`, `bodyLimit()`, and `ctx.json()` to share a single read).
- **Resilience & Security Middleware (`microdose/middleware`)**:
  - `bodyLimit`, `timeout`, `cors` (with automatic `OPTIONS` preflight route synthesis), `rateLimit` (`RateLimitStore` + bounded `MemoryRateLimitStore`), `idempotency` (`IdempotencyStore` + bounded `MemoryIdempotencyStore` + SHA-256 body fingerprint + `409` protection), `webhookHmac` (constant-time raw-body HMAC with key rotation and replay-window timestamp validation), and `problemDetails`.
- **Subpath Exports & Examples**:
  - Added conditional ESM exports: `microdose`, `microdose/client`, `microdose/openapi`, and `microdose/middleware`.
  - Added runnable two-service example in `example/microservice/` and production guide in `docs/microservices.md`.

## [2.0.0] - 2026-12-10

Complete ground-up rewrite of `microdose` for modern TypeScript, **Bun 1.3+**, and **Node 22+**.

### Added

- **Native TC39 Stage 3 Decorators**: `@Router`, `@Get`, `@Post`, `@Put`, `@Patch`, `@Delete`, `@Head`, `@Options`, `@All`, and `@Use` (usable on both classes and methods) backed by `WeakMap` metadata and native Stage 3 metadata chains — no `experimentalDecorators` or `reflect-metadata`.
- **Zero-Dependency Core**: `"dependencies": {}` with zero transitive runtime packages.
- **Dual-Runtime Native Adapters**:
  - **Bun**: AOT compilation into `Bun.serve({ routes })` for static and native `:param` routes (with mixed-segment shadow prevention and automatic `HEAD` mapping) plus Web Fetch fallback.
  - **Node**: Direct `node:http` hot path with zero `Request`/`Response` allocation on standard `Payload` routes, lazy Web `Request` construction when `ctx.request` is accessed, and streaming body support.
- **Web Standard `app.fetch(req)` & Multi-Instance Isolation**: `createApp(RootRouter, options)` returns an isolated `App` with `app.fetch(req)` and `app.listen(options)` (plus `serve()` shorthand) returning a `Server` handle with graceful `server.close()`.
- **Two-Tier `RadixRouter`**: O(1) static `Map` lookup plus radix trie with deterministic `static > pattern > :param > *` precedence, mixed-segment params (e.g. `/files/doc-:id.pdf`), optional `strictRouting`, and RFC-compliant `405 Method Not Allowed` with sorted `Allow` header.
- **Opt-In RFC 9110 Built-In Middleware**:
  - `etag({ weak, retainedHeaders })`: Zero-copy SHA-1 weak/strong ETag (`W/"<hexLen>-<27-char-b64>"`, byte-identical to Express 5) with `If-None-Match` / `If-Modified-Since` / `Cache-Control: no-cache` conditional `304 Not Modified` handling and sync post-hook pipeline collapse.
  - `xPoweredBy(value?)`: Configurable `X-Powered-By` response header.
- **RFC 9110 Content Negotiation**: `ctx.accepts(...)`, `ctx.format({ ... })` (auto-sets `Vary: Accept` and throws `406 Not Acceptable` if unmatched without `default`), `parseAccept()`, and `negotiateAccept()`.
- **Structured HTTP Errors & Status Exports**: `HttpError`, helper factories (`badRequest`, `unauthorized`, `forbidden`, `notFound`, `methodNotAllowed`, `notAcceptable`, `internalServerError`), `HttpStatus`, and `STATUS_TEXT`.
- **Verification & Fair Benchmarking Infrastructure**:
  - Dual-runtime `node:test` + `bun test` suite, compile-time TypeScript contract tests (`test/types.test.ts`), and `>=85%` coverage thresholds.
  - Strict package checks via `publint --strict`, `@arethetypeswrong/cli`, and isolated tarball consumer smoke tests across Node, Bun, `NodeNext`, and `Bundler`.
  - Parity-verified dual-runtime `oha` benchmark suite in [BENCHMARK.md](./BENCHMARK.md).
  - Full documentation suite ([docs/api.md](./docs/api.md), [docs/architecture.md](./docs/architecture.md), [docs/migration-v2.md](./docs/migration-v2.md)) and OSS governance files.

### Changed

- **ESM-Only Package**: Requires `"type": "module"`, **Node >= 22.0.0** or **Bun >= 1.3.10**.
- **Return-Value `Context` Handler API**: Route handlers receive `(ctx: Context)` and return a `Payload`, Web `Response`, or plain value instead of mutating `(req, res)`.
- **Lean by Default**: No implicit `ETag` or `X-Powered-By` headers unless explicitly enabled via middleware.
- **Strict TypeScript Contracts**: Compiled with `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `noImplicitOverride`, and `verbatimModuleSyntax`.

### Removed

- Legacy v0.8 `u`-prefixed API (`uApp`, `uRouter`, `uMethod`, `uMiddleware`, `uRequest`, `uRequeste`, `uResponse`, `RequestBuilder`, `ResponseBuilder`, `HTTPStatusCodes`).
- `uApp.bootstrap()`, `uApp.TURBO_MODE`, and `uApp.defaultRoute` (replaced by `createApp()` / `serve()` with `notFound` and `onError` options).
- Legacy `experimentalDecorators` support and Express/Connect `(req, res, next)` middleware compatibility.
- Runtime dependency on `parseurl`.
- Legacy `tslint`, `.travis.yml`, `nodemon`, and old 2018 single-route benchmark scripts.

### Fixed

- Root wildcard routes (`/*`) no longer shadow `/`.
- Duplicate router class names across modules/scopes no longer collide (uses `WeakMap` class identity instead of `constructor.name`).
- Router methods preserve `this` binding on instantiated router classes.
- Accurate UTF-8 byte `Content-Length` for multi-byte strings (emojis, CJK, etc.).
- Falsy primitive payloads (`0`, `false`) serialize properly instead of being dropped.
- Async onion middleware `next()` execution order and double-call protection (`next() called multiple times`).
- Query string parser ignores prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
- Server bind failures (`EADDRINUSE`) reject `listen()` cleanly rather than crashing the process.

## [0.8.1] - 2018-08-23

### Changed

- Refactored router and method registry internals (`a0d03fd`, `3938907`).

## [0.8.0] - 2018-08-23

### Changed

- Optimized request and response builder hot paths and removed unnecessary type assertions (`a059b01`, `e435755`).

## [0.7.5] - 2018-08-22

### Changed

- Reduced router complexity, fixed `tslint` errors, and updated 2018 Node.js benchmark results (`26895b3`, `53092e5`, `e0595af`).

## [0.7.0] - 2018-08-22

### Added

- Middleware chaining support on routers (`49af45f`), response `sendStatus` (`04fcc6f`), and initial v0.7 production-ready Node.js decorator release (`f8106d5`).

## [0.6.42] - 2017-05-27

### Added

- Initial MIT-licensed TypeScript HTTP micro-framework for Node.js with decorator routing and `parseurl` integration (`815ee8e`, `14dbc02`).

[Unreleased]: https://github.com/borislemke/microdose/compare/v2.2.0...HEAD
[2.2.0]: https://github.com/borislemke/microdose/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/borislemke/microdose/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/borislemke/microdose/compare/3938907...v2
[0.8.1]: https://github.com/borislemke/microdose/commit/a0d03fd
[0.8.0]: https://github.com/borislemke/microdose/commit/a059b01
[0.7.5]: https://github.com/borislemke/microdose/commit/e0595af
[0.7.0]: https://github.com/borislemke/microdose/commit/f8106d5
[0.6.42]: https://github.com/borislemke/microdose/commit/14dbc02
