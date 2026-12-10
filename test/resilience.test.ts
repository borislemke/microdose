import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { describe, it } from 'node:test'
import {
  type Context,
  Get,
  Post,
  Router,
  createApp,
  isProblemDetails,
  unauthorized,
} from '../src/index.js'
import {
  MemoryIdempotencyStore,
  MemoryRateLimitStore,
  bodyLimit,
  cors,
  idempotency,
  problemDetails,
  rateLimit,
  securityHeaders,
  timeout,
  webhookHmac,
  xPoweredBy,
} from '../src/middleware_entry.js'

describe('Phase 4 — Microservice Resilience & Security Middlewares (microdose/middleware)', () => {
  it('bodyLimit rejects oversized bodies with 413 while preserving ctx.json() for valid payloads', async () => {
    assert.throws(() => bodyLimit({ maxBytes: -1 }), RangeError)

    @Router()
    class LimitRouter {
      @Post('/data')
      async data(ctx: Context) {
        const body = await ctx.json<{ ok: boolean }>()
        return ctx.json({ echoed: body.ok })
      }
    }

    const app = createApp(LimitRouter, {
      use: [problemDetails(), bodyLimit({ maxBytes: 32 })],
    })

    const ok = await app.fetch(
      new Request('http://localhost/data', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      }),
    )
    assert.equal(ok.status, 200)
    assert.deepStrictEqual(await ok.json(), { echoed: true })

    const tooBig = await app.fetch(
      new Request('http://localhost/data', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true, pad: 'x'.repeat(64) }),
      }),
    )
    assert.equal(tooBig.status, 413)
    assert.equal(tooBig.headers.get('content-type'), 'application/problem+json; charset=utf-8')
  })

  it('timeout aborts ctx.signal and returns 504 without unhandled rejections', async () => {
    assert.throws(() => timeout({ ms: 0 }), RangeError)
    let sawAbort = false

    @Router()
    class TimeoutRouter {
      @Get('/fast')
      fast(ctx: Context) {
        return ctx.json({ fast: true })
      }

      @Get('/slow')
      async slow(ctx: Context) {
        ctx.signal.addEventListener(
          'abort',
          () => {
            sawAbort = true
          },
          { once: true },
        )
        await new Promise((r) => {
          const t = setTimeout(r, 120)
          t.unref?.()
        })
        throw new Error('late rejection after timeout must not be unhandled')
      }
    }

    const app = createApp(TimeoutRouter, {
      use: [problemDetails(), timeout({ ms: 35, message: 'Timed out' })],
    })

    const rFast = await app.fetch(new Request('http://localhost/fast'))
    assert.equal(rFast.status, 200)

    const rSlow = await app.fetch(new Request('http://localhost/slow'))
    assert.equal(rSlow.status, 504)
    const p504 = await rSlow.json()
    assert.ok(isProblemDetails(p504))
    assert.equal(p504.detail, 'Timed out')
    assert.equal(sawAbort, true)
  })

  it('cors handles preflight OPTIONS, allowlists, credentials reflection, Vary, and Web Response', async () => {
    @Router()
    class CorsRouter {
      @Get('/json')
      json(ctx: Context) {
        return ctx.json({ ok: true })
      }

      @Get('/raw')
      raw() {
        return new Response('raw', { status: 200 })
      }
    }

    const app = createApp(CorsRouter, {
      use: [
        cors({
          origin: ['https://app.example.com', /^https:\/\/.*\.trusted\.dev$/],
          credentials: true,
          exposedHeaders: ['X-Request-Id'],
          maxAge: 600,
        }),
      ],
    })

    // Allowed preflight
    const preflight = await app.fetch(
      new Request('http://localhost/json', {
        method: 'OPTIONS',
        headers: {
          origin: 'https://sub.trusted.dev',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'Authorization, Content-Type',
        },
      }),
    )
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://sub.trusted.dev')
    assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true')
    assert.equal(
      preflight.headers.get('access-control-allow-headers'),
      'Authorization, Content-Type',
    )
    assert.equal(preflight.headers.get('access-control-max-age'), '600')
    assert.ok(preflight.headers.get('vary')?.includes('Origin'))

    // Allowed normal request (Payload + raw Web Response)
    const allowed = await app.fetch(
      new Request('http://localhost/json', { headers: { origin: 'https://app.example.com' } }),
    )
    assert.equal(allowed.status, 200)
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://app.example.com')
    assert.equal(allowed.headers.get('access-control-expose-headers'), 'X-Request-Id')
    assert.equal(allowed.headers.get('vary'), 'Origin')

    const allowedRaw = await app.fetch(
      new Request('http://localhost/raw', { headers: { origin: 'https://app.example.com' } }),
    )
    assert.equal(allowedRaw.headers.get('access-control-allow-origin'), 'https://app.example.com')

    // Disallowed origin gets no allow-origin header, still varies on Origin
    const denied = await app.fetch(
      new Request('http://localhost/json', { headers: { origin: 'https://evil.example' } }),
    )
    assert.equal(denied.status, 200)
    assert.equal(denied.headers.get('access-control-allow-origin'), null)
    assert.equal(denied.headers.get('vary'), 'Origin')

    // Wildcard + credentials reflects origin safely instead of emitting '*'
    const credWildcard = createApp(CorsRouter, { use: [cors({ origin: '*', credentials: true })] })
    const reflected = await credWildcard.fetch(
      new Request('http://localhost/json', { headers: { origin: 'https://any.dev' } }),
    )
    assert.equal(reflected.headers.get('access-control-allow-origin'), 'https://any.dev')
    assert.equal(reflected.headers.get('access-control-allow-credentials'), 'true')

    // Standalone stateful /g RegExp must not alternate true/false across requests
    const regexApp = createApp(CorsRouter, {
      use: [cors({ origin: /^https:\/\/app\.example\.com$/g })],
    })
    const reg1 = await regexApp.fetch(
      new Request('http://localhost/json', { headers: { origin: 'https://app.example.com' } }),
    )
    const reg2 = await regexApp.fetch(
      new Request('http://localhost/json', { headers: { origin: 'https://app.example.com' } }),
    )
    assert.equal(reg1.headers.get('access-control-allow-origin'), 'https://app.example.com')
    assert.equal(reg2.headers.get('access-control-allow-origin'), 'https://app.example.com')

    // Async origin function & origin: false & CORS headers on thrown errors
    @Router()
    class ErrCorsRouter {
      @Get('/boom')
      boom() {
        throw unauthorized('nope')
      }
    }
    const asyncFnApp = createApp(ErrCorsRouter, {
      use: [
        cors({
          origin: async (origin) => (origin === 'https://dyn.dev' ? origin : false),
        }),
      ],
    })
    const errRes = await asyncFnApp.fetch(
      new Request('http://localhost/boom', { headers: { origin: 'https://dyn.dev' } }),
    )
    assert.equal(errRes.status, 401)
    assert.equal(errRes.headers.get('access-control-allow-origin'), 'https://dyn.dev')
    assert.equal(errRes.headers.get('vary'), 'Origin')

    const disabledApp = createApp(CorsRouter, { use: [cors({ origin: false })] })
    const disabledRes = await disabledApp.fetch(
      new Request('http://localhost/json', { headers: { origin: 'https://any.dev' } }),
    )
    assert.equal(disabledRes.headers.get('access-control-allow-origin'), null)
  })

  it('rateLimit emits standard RateLimit headers, returns 429 with Retry-After, and bounds MemoryRateLimitStore', async () => {
    const store = new MemoryRateLimitStore({ maxEntries: 3 })

    @Router()
    class RateRouter {
      @Get('/limited')
      limited(ctx: Context) {
        return ctx.json({ ok: true })
      }
    }

    const app = createApp(RateRouter, {
      use: [
        problemDetails(),
        rateLimit({
          limit: 2,
          windowMs: 1_000,
          store,
          skip: (ctx) => ctx.get('x-bypass') === '1',
        }),
      ],
    })

    const r1 = await app.fetch(
      new Request('http://localhost/limited', { headers: { 'x-forwarded-for': '10.0.0.1' } }),
    )
    assert.equal(r1.status, 200)
    assert.equal(r1.headers.get('ratelimit-limit'), '2')
    assert.equal(r1.headers.get('ratelimit-remaining'), '1')

    const r2 = await app.fetch(
      new Request('http://localhost/limited', { headers: { 'x-forwarded-for': '10.0.0.1' } }),
    )
    assert.equal(r2.status, 200)
    assert.equal(r2.headers.get('ratelimit-remaining'), '0')

    const r3 = await app.fetch(
      new Request('http://localhost/limited', { headers: { 'x-forwarded-for': '10.0.0.1' } }),
    )
    assert.equal(r3.status, 429)
    assert.ok(Number(r3.headers.get('retry-after')) >= 1)

    // Bypass skips rate limiter
    const rSkip = await app.fetch(
      new Request('http://localhost/limited', {
        headers: { 'x-forwarded-for': '10.0.0.1', 'x-bypass': '1' },
      }),
    )
    assert.equal(rSkip.status, 200)

    // Bounded maxEntries eviction prevents unbounded growth
    for (let i = 0; i < 6; i++) {
      store.increment(`ip-${i}`, 60_000)
    }
    assert.ok(store.size <= 3)
  })

  it('idempotency replays responses once, blocks concurrent duplicates (409), blocks payload mismatches (409), and releases on 500', async () => {
    let executions = 0
    let failOnce = true
    let enterSlow!: () => void
    const enteredSlow = new Promise<void>((r) => {
      enterSlow = r
    })
    let releaseSlow!: () => void
    const releaseSlowPromise = new Promise<void>((r) => {
      releaseSlow = r
    })

    @Router()
    class PayRouter {
      @Post('/charges')
      async charge(ctx: Context) {
        executions++
        const body = await ctx.json<{ amount: number; slow?: boolean; flaky?: boolean }>()
        if (body.flaky && failOnce) {
          failOnce = false
          throw new Error('transient gateway failure')
        }
        if (body.slow) {
          enterSlow()
          await releaseSlowPromise
        }
        return ctx
          .set('x-charge-seq', String(executions))
          .json({ seq: executions, amount: body.amount }, 201)
      }
    }

    const store = new MemoryIdempotencyStore({ maxEntries: 50 })
    const app = createApp(PayRouter, {
      use: [
        problemDetails(),
        idempotency({
          store,
          requireKey: true,
          keyPrefix: (ctx) => ctx.get('x-tenant') ?? 'default',
        }),
      ],
    })

    // Missing required key -> 400
    const rMissing = await app.fetch(
      new Request('http://localhost/charges', { method: 'POST', body: '{"amount":10}' }),
    )
    assert.equal(rMissing.status, 400)

    // First call executes handler
    const rFirst = await app.fetch(
      new Request('http://localhost/charges', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'k-1',
          'x-tenant': 't1',
        },
        body: JSON.stringify({ amount: 500 }),
      }),
    )
    assert.equal(rFirst.status, 201)
    assert.equal(rFirst.headers.get('idempotency-replayed'), null)
    assert.deepStrictEqual(await rFirst.json(), { seq: 1, amount: 500 })

    // Replay returns cached response without re-executing handler
    const rReplay = await app.fetch(
      new Request('http://localhost/charges', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'k-1',
          'x-tenant': 't1',
        },
        body: JSON.stringify({ amount: 500 }),
      }),
    )
    assert.equal(rReplay.status, 201)
    assert.equal(rReplay.headers.get('idempotency-replayed'), 'true')
    assert.equal(rReplay.headers.get('x-charge-seq'), '1')
    assert.deepStrictEqual(await rReplay.json(), { seq: 1, amount: 500 })
    assert.equal(executions, 1)

    // Same key with DIFFERENT payload -> 409 Conflict
    const rMismatch = await app.fetch(
      new Request('http://localhost/charges', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'k-1',
          'x-tenant': 't1',
        },
        body: JSON.stringify({ amount: 999 }),
      }),
    )
    assert.equal(rMismatch.status, 409)
    const mismatchBody = (await rMismatch.json()) as Record<string, unknown>
    assert.equal(mismatchBody.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH')

    // Concurrent in-flight request with same key -> 409 Conflict
    const pSlow = app.fetch(
      new Request('http://localhost/charges', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'k-concurrent',
          'x-tenant': 't1',
        },
        body: JSON.stringify({ amount: 100, slow: true }),
      }),
    )
    await enteredSlow
    const rConcurrent = await app.fetch(
      new Request('http://localhost/charges', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'k-concurrent',
          'x-tenant': 't1',
        },
        body: JSON.stringify({ amount: 100, slow: true }),
      }),
    )
    assert.equal(rConcurrent.status, 409)
    const concBody = (await rConcurrent.json()) as Record<string, unknown>
    assert.equal(concBody.code, 'IDEMPOTENCY_IN_FLIGHT')
    releaseSlow()
    const slowRes = await pSlow
    assert.equal(slowRes.status, 201)

    // Transient 500 releases lock so retry succeeds!
    const rFail = await app.fetch(
      new Request('http://localhost/charges', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'k-flaky',
        },
        body: JSON.stringify({ amount: 25, flaky: true }),
      }),
    )
    assert.equal(rFail.status, 500)

    const rRetry = await app.fetch(
      new Request('http://localhost/charges', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'k-flaky',
        },
        body: JSON.stringify({ amount: 25, flaky: true }),
      }),
    )
    assert.equal(rRetry.status, 201)
  })

  it('idempotency replays raw Web Responses, preserves multi Set-Cookie, releases non-throwing 5xx, checks query string, and prevents expired lock clobber', async () => {
    assert.throws(() => idempotency({ ttlMs: 0 }), RangeError)

    let webCalls = 0
    let payloadCookieCalls = 0
    let status500Calls = 0

    @Router()
    class EdgeIdemRouter {
      @Post('/web-response')
      webResponse() {
        webCalls++
        const headers = new Headers({ 'content-type': 'application/json' })
        headers.append('set-cookie', 'a=1; Path=/')
        headers.append('set-cookie', 'b=2; Path=/')
        return new Response(JSON.stringify({ webCalls }), { status: 201, headers })
      }

      @Post('/payload-cookies')
      payloadCookies(ctx: Context) {
        payloadCookieCalls++
        return ctx
          .append('set-cookie', 'c=3; Path=/')
          .append('set-cookie', 'd=4; Path=/')
          .json({ payloadCookieCalls }, 201)
      }

      @Post('/status-500')
      status500(ctx: Context) {
        status500Calls++
        if (status500Calls === 1) {
          return ctx.sendStatus(500)
        }
        return ctx.json({ recovered: true }, 200)
      }
    }

    const store = new MemoryIdempotencyStore({ maxEntries: 50 })
    const app = createApp(EdgeIdemRouter, {
      use: [problemDetails(), idempotency({ store, ttlMs: 60_000 })],
    })

    // Raw Web Response caching + multi-Set-Cookie replay
    const w1 = await app.fetch(
      new Request('http://localhost/web-response', {
        method: 'POST',
        headers: { 'idempotency-key': 'w-1' },
        body: '{"x":1}',
      }),
    )
    assert.equal(w1.status, 201)
    assert.deepStrictEqual(await w1.json(), { webCalls: 1 })

    const w2 = await app.fetch(
      new Request('http://localhost/web-response', {
        method: 'POST',
        headers: { 'idempotency-key': 'w-1' },
        body: '{"x":1}',
      }),
    )
    assert.equal(w2.status, 201)
    assert.equal(w2.headers.get('idempotency-replayed'), 'true')
    assert.deepStrictEqual(await w2.json(), { webCalls: 1 })
    assert.deepStrictEqual(w2.headers.getSetCookie(), ['a=1; Path=/', 'b=2; Path=/'])
    assert.equal(webCalls, 1)

    // Query string difference with same key -> 409 Conflict
    const wQueryMismatch = await app.fetch(
      new Request('http://localhost/web-response?dryRun=true', {
        method: 'POST',
        headers: { 'idempotency-key': 'w-1' },
        body: '{"x":1}',
      }),
    )
    assert.equal(wQueryMismatch.status, 409)

    // Multi Set-Cookie replay on Payload
    const p1 = await app.fetch(
      new Request('http://localhost/payload-cookies', {
        method: 'POST',
        headers: { 'idempotency-key': 'p-1' },
        body: '{}',
      }),
    )
    assert.equal(p1.status, 201)
    const p2 = await app.fetch(
      new Request('http://localhost/payload-cookies', {
        method: 'POST',
        headers: { 'idempotency-key': 'p-1' },
        body: '{}',
      }),
    )
    assert.equal(p2.headers.get('idempotency-replayed'), 'true')
    assert.deepStrictEqual(p2.headers.getSetCookie(), ['c=3; Path=/', 'd=4; Path=/'])
    assert.equal(payloadCookieCalls, 1)

    // Non-throwing 500 Payload releases key so subsequent retry succeeds
    const s1 = await app.fetch(
      new Request('http://localhost/status-500', {
        method: 'POST',
        headers: { 'idempotency-key': 's-1' },
        body: '{}',
      }),
    )
    assert.equal(s1.status, 500)
    const s2 = await app.fetch(
      new Request('http://localhost/status-500', {
        method: 'POST',
        headers: { 'idempotency-key': 's-1' },
        body: '{}',
      }),
    )
    assert.equal(s2.status, 200)
    assert.deepStrictEqual(await s2.json(), { recovered: true })

    // TTL expiry re-acquisition + lock token prevents stale caller from clobbering newer lock
    const shortStore = new MemoryIdempotencyStore()
    const acqA = shortStore.acquire('exp-key', 'fp-1', 15)
    assert.equal(acqA.kind, 'acquired')
    await new Promise((r) => setTimeout(r, 25))
    const acqB = shortStore.acquire('exp-key', 'fp-1', 5_000)
    assert.equal(acqB.kind, 'acquired')
    // Late release from caller A with stale token MUST NOT delete caller B's in-flight lock
    shortStore.release('exp-key', acqA.token)
    const acqC = shortStore.acquire('exp-key', 'fp-1', 5_000)
    assert.equal(acqC.kind, 'existing')
    assert.equal(acqC.record.state, 'in_flight')
  })

  it('webhookHmac verifies timing-safe raw-body HMAC with key rotation, replay-window timestamp, and ctx.json() reuse', async () => {
    const oldSecret = 'whsec_old_123'
    const newSecret = 'whsec_new_456'

    @Router()
    class WebhookRouter {
      @Post('/events')
      async events(ctx: Context) {
        const body = await ctx.json<{ event: string }>()
        return ctx.json({ accepted: body.event })
      }
    }

    const app = createApp(WebhookRouter, {
      use: [
        problemDetails(),
        webhookHmac({
          secret: [newSecret, oldSecret],
          header: 'x-hub-signature-256',
          prefix: 'sha256=',
          timestampHeader: 'x-webhook-timestamp',
          toleranceSec: 60,
          buildPayload: (raw, ctx) =>
            `${ctx.getLower('x-webhook-timestamp')}.${new TextDecoder().decode(raw)}`,
        }),
      ],
    })

    const bodyText = JSON.stringify({ event: 'order.paid' })
    const nowSec = Math.floor(Date.now() / 1000)

    const sign = (secret: string, ts: number, body: string): string =>
      `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`

    // Valid with new secret
    const rNew = await app.fetch(
      new Request('http://localhost/events', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': String(nowSec),
          'x-hub-signature-256': sign(newSecret, nowSec, bodyText),
        },
        body: bodyText,
      }),
    )
    assert.equal(rNew.status, 200)
    assert.deepStrictEqual(await rNew.json(), { accepted: 'order.paid' })

    // Valid with rotated old secret
    const rOld = await app.fetch(
      new Request('http://localhost/events', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': String(nowSec),
          'x-hub-signature-256': sign(oldSecret, nowSec, bodyText),
        },
        body: bodyText,
      }),
    )
    assert.equal(rOld.status, 200)

    // Invalid signature -> 401
    const rBad = await app.fetch(
      new Request('http://localhost/events', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': String(nowSec),
          'x-hub-signature-256': sign('wrong-secret', nowSec, bodyText),
        },
        body: bodyText,
      }),
    )
    assert.equal(rBad.status, 401)

    // Expired timestamp outside tolerance window -> 401
    const oldTs = nowSec - 600
    const rStale = await app.fetch(
      new Request('http://localhost/events', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': String(oldTs),
          'x-hub-signature-256': sign(newSecret, oldTs, bodyText),
        },
        body: bodyText,
      }),
    )
    assert.equal(rStale.status, 401)

    // Missing header -> 401
    const rMissing = await app.fetch(
      new Request('http://localhost/events', { method: 'POST', body: bodyText }),
    )
    assert.equal(rMissing.status, 401)

    // Uppercase hex signature is accepted cleanly
    const upperSig = `sha256=${createHmac('sha256', newSecret).update(`${nowSec}.${bodyText}`).digest('hex').toUpperCase()}`
    const rUpper = await app.fetch(
      new Request('http://localhost/events', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-webhook-timestamp': String(nowSec),
          'x-hub-signature-256': upperSig,
        },
        body: bodyText,
      }),
    )
    assert.equal(rUpper.status, 200)

    assert.throws(() => webhookHmac({ secret: 's', header: 'x-sig', toleranceSec: -1 }), RangeError)
    assert.throws(() => webhookHmac({ secret: '', header: 'x-sig' }), /at least one non-empty/)
    assert.throws(() => webhookHmac({ secret: [], header: 'x-sig' }), /at least one non-empty/)
    assert.throws(
      () => webhookHmac({ secret: [undefined, null, ''], header: 'x-sig' }),
      /at least one non-empty/,
    )
  })

  it('webhookHmac supports sparse multi-secret arrays, dynamic async secret resolvers, fail-closed missing secrets, and skip predicates', async () => {
    const primarySecret = 'meta_app_secret'
    const secondarySecret = 'meta_ig_secret'
    const tenantSecrets: Record<string, readonly (string | undefined)[]> = {
      org1: [primarySecret, undefined],
      org2: [undefined, secondarySecret],
      empty: [undefined, ''],
    }
    let allowUnsigned = false

    @Router()
    class DynamicWebhookRouter {
      @Post('/hooks/:orgId')
      async receive(ctx: Context) {
        const body = await ctx.json<{ msg: string }>()
        return ctx.json({ orgId: ctx.params.orgId, msg: body.msg })
      }
    }

    // 1. Static sparse multi-secret array ignores null/undefined/empty slots while keeping valid secrets
    const staticSparseApp = createApp(DynamicWebhookRouter, {
      use: [
        problemDetails(),
        webhookHmac({
          secret: [undefined, null, '', primarySecret, secondarySecret],
          header: 'x-hub-signature-256',
          prefix: 'sha256=',
        }),
      ],
    })

    const payload = JSON.stringify({ msg: 'hello' })
    const signBody = (secret: string): string =>
      `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`

    const rPrimary = await staticSparseApp.fetch(
      new Request('http://localhost/hooks/org1', {
        method: 'POST',
        headers: { 'x-hub-signature-256': signBody(primarySecret) },
        body: payload,
      }),
    )
    assert.equal(rPrimary.status, 200)

    const rSecondary = await staticSparseApp.fetch(
      new Request('http://localhost/hooks/org1', {
        method: 'POST',
        headers: { 'x-hub-signature-256': signBody(secondarySecret) },
        body: payload,
      }),
    )
    assert.equal(rSecondary.status, 200)

    // Length-mismatched signature rejected cleanly
    const rShortSig = await staticSparseApp.fetch(
      new Request('http://localhost/hooks/org1', {
        method: 'POST',
        headers: { 'x-hub-signature-256': 'sha256=deadbeef' },
        body: payload,
      }),
    )
    assert.equal(rShortSig.status, 401)

    // 2. Dynamic async resolver + skip predicate
    const dynamicApp = createApp(DynamicWebhookRouter, {
      use: [
        problemDetails(),
        webhookHmac({
          header: 'x-hub-signature-256',
          prefix: 'sha256=',
          secret: async (ctx) => tenantSecrets[ctx.params.orgId ?? ''],
          skip: async () => allowUnsigned,
        }),
      ],
    })

    const rOrg1 = await dynamicApp.fetch(
      new Request('http://localhost/hooks/org1', {
        method: 'POST',
        headers: { 'x-hub-signature-256': signBody(primarySecret) },
        body: payload,
      }),
    )
    assert.equal(rOrg1.status, 200)
    assert.deepStrictEqual(await rOrg1.json(), { orgId: 'org1', msg: 'hello' })

    const rOrg2 = await dynamicApp.fetch(
      new Request('http://localhost/hooks/org2', {
        method: 'POST',
        headers: { 'x-hub-signature-256': signBody(secondarySecret) },
        body: payload,
      }),
    )
    assert.equal(rOrg2.status, 200)

    // Wrong tenant secret -> 401
    const rWrongTenant = await dynamicApp.fetch(
      new Request('http://localhost/hooks/org2', {
        method: 'POST',
        headers: { 'x-hub-signature-256': signBody(primarySecret) },
        body: payload,
      }),
    )
    assert.equal(rWrongTenant.status, 401)

    // Unconfigured tenant fails closed with 401 WEBHOOK_SECRET_MISSING
    const rUnconfigured = await dynamicApp.fetch(
      new Request('http://localhost/hooks/empty', {
        method: 'POST',
        headers: { 'x-hub-signature-256': signBody(primarySecret) },
        body: payload,
      }),
    )
    assert.equal(rUnconfigured.status, 401)
    const missingSecretBody = (await rUnconfigured.json()) as Record<string, unknown>
    assert.equal(missingSecretBody.code, 'WEBHOOK_SECRET_MISSING')

    // Unknown tenant returning undefined also fails closed
    const rUnknown = await dynamicApp.fetch(
      new Request('http://localhost/hooks/unknown', {
        method: 'POST',
        body: payload,
      }),
    )
    assert.equal(rUnknown.status, 401)

    // skip() returning true bypasses signature check cleanly
    allowUnsigned = true
    const rSkipped = await dynamicApp.fetch(
      new Request('http://localhost/hooks/unknown', {
        method: 'POST',
        body: payload,
      }),
    )
    assert.equal(rSkipped.status, 200)
    assert.deepStrictEqual(await rSkipped.json(), { orgId: 'unknown', msg: 'hello' })
  })

  it('securityHeaders sets OWASP defaults, supports overrides/CSP/Permissions-Policy/Web Response, strips X-Powered-By, and decorates errors', async () => {
    @Router()
    class SecRouter {
      @Get('/ok')
      ok(ctx: Context) {
        return ctx.json({ ok: true })
      }

      @Get('/custom-frame')
      customFrame(ctx: Context) {
        return ctx.set('x-frame-options', 'ALLOW-FROM https://trusted.example').text('embed')
      }

      @Get('/raw')
      raw() {
        return new Response('raw', {
          status: 200,
          headers: { 'x-powered-by': 'legacy', 'x-frame-options': 'SAMEORIGIN' },
        })
      }

      @Get('/fail')
      fail() {
        throw unauthorized('denied')
      }
    }

    // 1. Default options (including removing x-powered-by from downstream middleware)
    const defaultApp = createApp(SecRouter, {
      use: [securityHeaders(), xPoweredBy('microdose')],
    })

    const rOk = await defaultApp.fetch(new Request('http://localhost/ok'))
    assert.equal(rOk.status, 200)
    assert.equal(rOk.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(rOk.headers.get('x-frame-options'), 'SAMEORIGIN')
    assert.equal(rOk.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(
      rOk.headers.get('strict-transport-security'),
      'max-age=15552000; includeSubDomains',
    )
    assert.equal(rOk.headers.get('cross-origin-opener-policy'), 'same-origin')
    assert.equal(rOk.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert.equal(rOk.headers.get('cross-origin-embedder-policy'), null)
    assert.equal(rOk.headers.get('origin-agent-cluster'), '?1')
    assert.equal(rOk.headers.get('x-dns-prefetch-control'), 'off')
    assert.equal(rOk.headers.get('x-download-options'), 'noopen')
    assert.equal(rOk.headers.get('x-permitted-cross-domain-policies'), 'none')
    assert.equal(rOk.headers.get('x-xss-protection'), '0')
    assert.equal(rOk.headers.get('x-powered-by'), null)

    // Route-level header overrides are preserved
    const rCustom = await defaultApp.fetch(new Request('http://localhost/custom-frame'))
    assert.equal(rCustom.headers.get('x-frame-options'), 'ALLOW-FROM https://trusted.example')
    assert.equal(rCustom.headers.get('x-content-type-options'), 'nosniff')

    // Raw Web Response gets defaults, preserves explicit header, and strips x-powered-by
    const rRaw = await defaultApp.fetch(new Request('http://localhost/raw'))
    assert.equal(rRaw.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(rRaw.headers.get('x-frame-options'), 'SAMEORIGIN')
    assert.equal(rRaw.headers.get('x-powered-by'), null)

    // Error responses ALSO receive security headers via _addErrorPostHook
    const rErr = await defaultApp.fetch(new Request('http://localhost/fail'))
    assert.equal(rErr.status, 401)
    assert.equal(rErr.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(rErr.headers.get('x-frame-options'), 'SAMEORIGIN')

    // 2. Custom overrides + CSP object + CSP-Report-Only string + Permissions-Policy + COEP + disabling headers
    const customApp = createApp(SecRouter, {
      use: [
        securityHeaders({
          xFrameOptions: 'DENY',
          xXssProtection: '1; mode=block',
          referrerPolicy: 'strict-origin-when-cross-origin',
          crossOriginEmbedderPolicy: true,
          strictTransportSecurity: false,
          xDnsPrefetchControl: '  ',
          removePoweredBy: false,
          contentSecurityPolicy: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", 'https://cdn.example.com'],
            baseUri: "'none'",
            upgradeInsecureRequests: [],
          },
          contentSecurityPolicyReportOnly: "default-src 'none'",
          permissionsPolicy: {
            camera: false,
            fullscreen: true,
            geolocation: ['self', 'https://maps.example.com'],
            microphone: ['none'],
            autoplay: ['*'],
            usb: '()',
          },
        }),
        xPoweredBy('microdose'),
      ],
    })

    const rCustomCfg = await customApp.fetch(new Request('http://localhost/ok'))
    assert.equal(rCustomCfg.headers.get('x-frame-options'), 'DENY')
    assert.equal(rCustomCfg.headers.get('x-xss-protection'), '1; mode=block')
    assert.equal(rCustomCfg.headers.get('referrer-policy'), 'strict-origin-when-cross-origin')
    assert.equal(rCustomCfg.headers.get('cross-origin-embedder-policy'), 'require-corp')
    assert.equal(rCustomCfg.headers.get('strict-transport-security'), null)
    assert.equal(rCustomCfg.headers.get('x-dns-prefetch-control'), null)
    assert.equal(rCustomCfg.headers.get('x-powered-by'), 'microdose')
    assert.equal(
      rCustomCfg.headers.get('content-security-policy'),
      "default-src 'self'; script-src 'self' https://cdn.example.com; base-uri 'none'; upgrade-insecure-requests",
    )
    assert.equal(
      rCustomCfg.headers.get('content-security-policy-report-only'),
      "default-src 'none'",
    )
    assert.equal(
      rCustomCfg.headers.get('permissions-policy'),
      'camera=(), fullscreen=*, geolocation=(self "https://maps.example.com"), microphone=(), autoplay=*, usb=()',
    )

    // 3. Full no-op when all headers disabled and removePoweredBy: false
    const noopApp = createApp(SecRouter, {
      use: [
        securityHeaders({
          crossOriginEmbedderPolicy: false,
          crossOriginOpenerPolicy: false,
          crossOriginResourcePolicy: false,
          originAgentCluster: false,
          referrerPolicy: false,
          strictTransportSecurity: false,
          xContentTypeOptions: false,
          xDnsPrefetchControl: false,
          xDownloadOptions: false,
          xFrameOptions: false,
          xPermittedCrossDomainPolicies: false,
          xXssProtection: false,
          contentSecurityPolicy: false,
          contentSecurityPolicyReportOnly: false,
          permissionsPolicy: false,
          removePoweredBy: false,
        }),
      ],
    })
    const rNoop = await noopApp.fetch(new Request('http://localhost/ok'))
    assert.equal(rNoop.status, 200)
    assert.equal(rNoop.headers.get('x-content-type-options'), null)
    assert.equal(rNoop.headers.get('x-frame-options'), null)
  })
})
