import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { describe, it } from 'node:test'
import {
  type Context,
  type ContextOf,
  Get,
  Handle,
  Options,
  Post,
  Router,
  type StandardJSONSchemaV1,
  type StandardSchemaV1,
  cors,
  createLogger,
  createService,
  defineContract,
  isProblemDetails,
  rateLimit,
  route,
  serveService,
  unauthorized,
} from '../src/index.js'

const runtimes: Array<'node' | 'bun'> = typeof Bun !== 'undefined' ? ['node', 'bun'] : ['node']

const pingResponseSchema: StandardSchemaV1<{ ok: boolean }> &
  StandardJSONSchemaV1<{ ok: boolean }> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (v) => ({ value: v as { ok: boolean } }),
    jsonSchema: {
      input: () => ({ type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }),
      output: () => ({ type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }),
    },
  },
}

const pingContract = defineContract('/v1', {
  ping: route.get('/ping', { summary: 'Ping', response: pingResponseSchema }),
})

@Router(pingContract)
class PingRouter {
  @Handle(pingContract.ping)
  ping(_ctx: ContextOf<typeof pingContract.ping>) {
    return { ok: true }
  }
}

@Router('/v1/extra')
class ExtraRouter {
  @Get('/info')
  info(ctx: Context) {
    return ctx.json({ extra: true, traceId: (ctx.locals.trace as { traceId: string }).traceId })
  }
}

describe('Phase 3 — createService(), serveService(), Probes & Graceful Shutdown', () => {
  it('mounts /healthz, /startupz, cached deduplicated /readyz, /openapi.json, and RFC 9457 404s', async () => {
    let dbCheckCalls = 0
    let dbHealthy = true
    let cacheHealthy = false

    const svc = createService({
      name: 'orders-service',
      version: '1.2.3',
      routes: [PingRouter, ExtraRouter],
      contracts: [pingContract],
      logging: false,
      probes: {
        readinessChecks: [
          {
            name: 'postgres',
            cacheTtlMs: 200,
            check: async () => {
              dbCheckCalls++
              await new Promise((r) => setTimeout(r, 20))
              return dbHealthy
            },
          },
          {
            name: 'optional-cache',
            critical: false,
            cacheTtlMs: 0,
            check: () => cacheHealthy,
          },
        ],
      },
    })

    // /healthz is always 200
    const rHealth = await svc.fetch(new Request('http://localhost/healthz'))
    assert.equal(rHealth.status, 200)
    const healthJson = (await rHealth.json()) as Record<string, unknown>
    assert.equal(healthJson.status, 'ok')
    assert.equal(healthJson.service, 'orders-service')
    assert.equal(healthJson.version, '1.2.3')

    // /startupz is 503 before start, 200 after markStarted()
    const rStartBefore = await svc.fetch(new Request('http://localhost/startupz'))
    assert.equal(rStartBefore.status, 503)
    svc.probes.markStarted()
    const rStartAfter = await svc.fetch(new Request('http://localhost/startupz'))
    assert.equal(rStartAfter.status, 200)

    // 10 concurrent /readyz calls deduplicate into 1 postgres check and report degraded (non-critical cache failed)
    const concurrent = await Promise.all(
      Array.from({ length: 10 }, () => svc.fetch(new Request('http://localhost/readyz'))),
    )
    assert.equal(dbCheckCalls, 1, 'concurrent readiness probes must deduplicate in-flight check')
    for (const r of concurrent) {
      assert.equal(r.status, 200)
    }
    const readyJson = (await concurrent[0]?.json()) as { status: string; ready: boolean }
    assert.equal(readyJson.ready, true)
    assert.equal(readyJson.status, 'degraded')

    // Critical failure after cache reset -> 503 unready
    dbHealthy = false
    cacheHealthy = true
    svc.probes.resetCache()
    const rUnready = await svc.fetch(new Request('http://localhost/readyz'))
    assert.equal(rUnready.status, 503)
    const unreadyJson = (await rUnready.json()) as { status: string; ready: boolean }
    assert.equal(unreadyJson.ready, false)
    assert.equal(unreadyJson.status, 'unready')

    // /openapi.json auto-mounted from contracts
    const rOas = await svc.fetch(new Request('http://localhost/openapi.json'))
    assert.equal(rOas.status, 200)
    const oas = (await rOas.json()) as {
      openapi: string
      info: { title: string }
      paths: Record<string, unknown>
    }
    assert.equal(oas.openapi, '3.1.0')
    assert.equal(oas.info.title, 'orders-service')
    assert.ok('/v1/ping' in oas.paths)

    // Multiple root routers work cleanly
    const rPing = await svc.fetch(new Request('http://localhost/v1/ping'))
    assert.equal(rPing.status, 200)
    assert.deepStrictEqual(await rPing.json(), { ok: true })
    assert.ok(rPing.headers.get('traceparent'))

    const rExtra = await svc.fetch(new Request('http://localhost/v1/extra/info'))
    assert.equal(rExtra.status, 200)
    const extraBody = (await rExtra.json()) as { extra: boolean; traceId: string }
    assert.equal(extraBody.extra, true)
    assert.equal(extraBody.traceId.length, 32)

    // Default 404 is RFC 9457 problem+json
    const r404 = await svc.fetch(new Request('http://localhost/missing'))
    assert.equal(r404.status, 404)
    assert.equal(r404.headers.get('content-type'), 'application/problem+json; charset=utf-8')
    const p404 = await r404.json()
    assert.ok(isProblemDetails(p404))
  })

  for (const runtime of runtimes) {
    it(`executes full lifecycle (onStart -> onReady -> draining /readyz -> HTTP drain -> reverse onShutdown) with zero signal leaks on ${runtime}`, async () => {
      const events: string[] = []
      const logs: Record<string, unknown>[] = []
      let enteredSlow!: () => void
      const enteredPromise = new Promise<void>((r) => {
        enteredSlow = r
      })
      let releaseSlow!: () => void
      const releasePromise = new Promise<void>((r) => {
        releaseSlow = r
      })

      @Router('/work')
      class WorkRouter {
        @Get('/slow')
        async slow(ctx: Context) {
          enteredSlow()
          await releasePromise
          return ctx.json({ drained: true })
        }
      }

      const initialSigtermCount = process.listenerCount('SIGTERM')
      const initialSigintCount = process.listenerCount('SIGINT')

      const running = await serveService({
        name: 'worker-svc',
        version: '2.1.0',
        routes: WorkRouter,
        port: 0,
        hostname: '127.0.0.1',
        runtime,
        logging: {
          logger: createLogger({
            service: 'worker-svc',
            write: (line) => {
              logs.push(JSON.parse(line) as Record<string, unknown>)
            },
          }),
        },
        shutdown: {
          preStopDelayMs: 40,
          drainTimeoutMs: 5_000,
        },
        hooks: {
          onStart: [
            async () => {
              events.push('start:db')
            },
            async () => {
              events.push('start:worker')
            },
          ],
          onReady: [
            (srv) => {
              events.push(`ready:${srv.port > 0}`)
            },
          ],
          onShutdown: [
            async () => {
              events.push('stop:db')
            },
            async () => {
              events.push('stop:worker')
              throw new Error('simulated worker stop error')
            },
          ],
        },
      })

      assert.equal(process.listenerCount('SIGTERM'), initialSigtermCount + 1)
      assert.equal(process.listenerCount('SIGINT'), initialSigintCount + 1)
      assert.deepStrictEqual(events, ['start:db', 'start:worker', 'ready:true'])

      // Start an active slow request
      const slowReq = fetch(`${running.url}/work/slow`)
      await enteredPromise

      // Begin shutdown (also verify idempotent double-call returns same promise)
      const s1 = running.shutdown('SIGTERM')
      const s2 = running.shutdown('SIGTERM')
      assert.equal(s1, s2)

      // During preStopDelayMs, /readyz MUST immediately report 503 draining!
      const rDraining = await fetch(`${running.url}/readyz`)
      assert.equal(rDraining.status, 503)
      const drainBody = (await rDraining.json()) as { status: string }
      assert.equal(drainBody.status, 'draining')

      // Allow slow request to complete during drain
      releaseSlow()
      const slowRes = await slowReq
      assert.equal(slowRes.status, 200)
      assert.deepStrictEqual(await slowRes.json(), { drained: true })

      await s1

      // Reverse order shutdown hooks executed despite first hook throwing
      assert.deepStrictEqual(events, [
        'start:db',
        'start:worker',
        'ready:true',
        'stop:worker',
        'stop:db',
      ])

      // Signal listeners cleanly detached (zero leaks!)
      assert.equal(process.listenerCount('SIGTERM'), initialSigtermCount)
      assert.equal(process.listenerCount('SIGINT'), initialSigintCount)

      // Lifecycle logs recorded
      const msgs = logs.map((l) => l.msg)
      assert.ok(msgs.includes('service_started'))
      assert.ok(msgs.includes('service_shutdown_start'))
      assert.ok(msgs.includes('service_shutdown_hook_error'))
      assert.ok(msgs.includes('service_shutdown_complete'))
    })
  }

  it('preserves CORS, RateLimit, and custom trace/echoHeaders semantics across error responses and multi-router OPTIONS', async () => {
    @Router('/items')
    class GetItemsRouter {
      @Get('/')
      list(ctx: Context) {
        return ctx.json({ ok: true })
      }

      @Get('/secret')
      secret() {
        throw unauthorized('token required')
      }
    }

    @Router('/items')
    class PostItemsRouter {
      @Post('/')
      create(ctx: Context) {
        return ctx.json({ created: true }, 201)
      }
    }

    const svc = createService({
      name: 'error-headers-svc',
      routes: [GetItemsRouter, PostItemsRouter],
      logging: false,
      tracing: { requestIdHeader: 'x-correlation-id', echoHeaders: true },
      use: [
        cors({ origin: 'https://app.example.com', credentials: true }),
        rateLimit({ limit: 5, windowMs: 60_000 }),
      ],
    })

    // 401 error response MUST retain CORS headers, RateLimit headers, and custom x-correlation-id
    const r401 = await svc.fetch(
      new Request('http://localhost/items/secret', {
        headers: { origin: 'https://app.example.com', 'x-correlation-id': 'corr-42' },
      }),
    )
    assert.equal(r401.status, 401)
    assert.equal(r401.headers.get('content-type'), 'application/problem+json; charset=utf-8')
    assert.equal(r401.headers.get('access-control-allow-origin'), 'https://app.example.com')
    assert.equal(r401.headers.get('access-control-allow-credentials'), 'true')
    assert.ok(r401.headers.get('vary')?.includes('Origin'))
    assert.equal(r401.headers.get('ratelimit-limit'), '5')
    assert.equal(r401.headers.get('ratelimit-remaining'), '4')
    assert.equal(r401.headers.get('x-correlation-id'), 'corr-42')
    assert.equal(r401.headers.get('x-request-id'), null)
    assert.ok(r401.headers.get('traceparent'))

    // Multi-router synthesized OPTIONS merges methods from BOTH GetItemsRouter and PostItemsRouter
    const rOpts = await svc.fetch(new Request('http://localhost/items', { method: 'OPTIONS' }))
    assert.equal(rOpts.status, 204)
    const allow = rOpts.headers.get('allow') ?? ''
    assert.ok(allow.includes('GET') && allow.includes('POST') && allow.includes('OPTIONS'))

    // Explicit @Options on a sibling router is NOT clobbered by synthesized preflight
    @Router('/items')
    class ExplicitOptionsRouter {
      @Options('/')
      customOptions(ctx: Context) {
        return ctx.set('x-custom-options', '1').empty(204)
      }
    }
    const svcExplicit = createService({
      name: 'explicit-opts-svc',
      routes: [GetItemsRouter, ExplicitOptionsRouter],
      logging: false,
      use: [cors()],
    })
    const rExplicit = await svcExplicit.fetch(
      new Request('http://localhost/items', { method: 'OPTIONS' }),
    )
    assert.equal(rExplicit.status, 204)
    assert.equal(rExplicit.headers.get('x-custom-options'), '1')

    // tracing: { echoHeaders: false } must NOT leak trace headers on errors either
    const svcQuiet = createService({
      name: 'quiet-trace-svc',
      routes: [GetItemsRouter],
      logging: false,
      tracing: { echoHeaders: false },
    })
    const rQuietErr = await svcQuiet.fetch(new Request('http://localhost/items/secret'))
    assert.equal(rQuietErr.status, 401)
    assert.equal(rQuietErr.headers.get('traceparent'), null)
    assert.equal(rQuietErr.headers.get('x-request-id'), null)
  })

  it('skips preStopDelayMs on force shutdown and returns 503 draining if shutdown begins mid-readyz check', async () => {
    let checkStarted!: () => void
    const checkStartedPromise = new Promise<void>((r) => {
      checkStarted = r
    })
    let releaseCheck!: () => void
    const releaseCheckPromise = new Promise<void>((r) => {
      releaseCheck = r
    })

    @Router()
    class SimpleRouter {
      @Get('/ok')
      ok(ctx: Context) {
        return ctx.json({ ok: true })
      }
    }

    const svc = createService({
      name: 'drain-race-svc',
      routes: [SimpleRouter],
      logging: false,
      shutdown: { signals: false, preStopDelayMs: 500 },
      probes: {
        readinessChecks: [
          {
            name: 'slow-db',
            cacheTtlMs: 0,
            check: async () => {
              checkStarted()
              await releaseCheckPromise
              return true
            },
          },
        ],
      },
    })

    const readyPromise = svc.fetch(new Request('http://localhost/readyz'))
    await checkStartedPromise
    svc.probes.markDraining()
    releaseCheck()
    const readyRes = await readyPromise
    assert.equal(readyRes.status, 503)
    const readyBody = (await readyRes.json()) as { status: string }
    assert.equal(readyBody.status, 'draining')

    const svcForce = createService({
      name: 'force-shutdown-svc',
      routes: [SimpleRouter],
      logging: false,
      shutdown: { signals: false, preStopDelayMs: 500 },
    })
    const running = await svcForce.start({ port: 0, hostname: '127.0.0.1' })
    const t0 = Date.now()
    await running.shutdown('emergency', { force: true })
    assert.ok(Date.now() - t0 < 250, 'force shutdown must skip preStopDelayMs')
  })

  it('handles real OS SIGTERM in a child process with /readyz draining, in-flight drain, reverse onShutdown, and exit code 0', async () => {
    const indexUrl = new URL('../src/index.js', import.meta.url).href
    const childScript = `
import { serveService, Router, Get } from ${JSON.stringify(indexUrl)};
class WorkRouter {
  async slow(ctx) {
    await new Promise((r) => setTimeout(r, 120));
    return ctx.json({ ok: true });
  }
}
const meta = {};
Get('/slow')(WorkRouter.prototype.slow, {
  kind: 'method',
  name: 'slow',
  static: false,
  private: false,
  access: { has: () => true, get: (o) => o.slow },
  addInitializer() {},
  metadata: meta,
});
Router('/work')(WorkRouter, {
  kind: 'class',
  name: 'WorkRouter',
  addInitializer() {},
  metadata: meta,
});
const order = [];
const running = await serveService({
  name: 'sigterm-child',
  routes: WorkRouter,
  port: 0,
  hostname: '127.0.0.1',
  logging: false,
  shutdown: { preStopDelayMs: 50, drainTimeoutMs: 2000 },
  hooks: {
    onShutdown: [
      () => { order.push('db'); console.log('SHUTDOWN_ORDER:' + order.join(',')); },
      () => { order.push('worker'); },
    ],
  },
});
console.log('READY:' + running.url);
`

    const args =
      typeof Bun !== 'undefined' ? ['-e', childScript] : ['--input-type=module', '-e', childScript]

    const outcome = await new Promise<{
      code: number | null
      readyStatus: number
      readyState: string
      slowStatus: number
      stdout: string
    }>((resolve, reject) => {
      const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let triggered = false
      let readyStatus = 0
      let readyState = ''
      let slowPromise: Promise<Response> | null = null

      const safety = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`SIGTERM child timed out. stdout=${stdout} stderr=${stderr}`))
      }, 5_000)

      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
      })

      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString()
        const match = stdout.match(/READY:(http:\/\/[^\s]+)/)
        if (match && !triggered) {
          triggered = true
          const baseUrl = match[1]
          void (async () => {
            try {
              slowPromise = fetch(`${baseUrl}/work/slow`)
              await new Promise((r) => setTimeout(r, 30))
              child.kill('SIGTERM')
              await new Promise((r) => setTimeout(r, 15))
              const rDrain = await fetch(`${baseUrl}/readyz`)
              readyStatus = rDrain.status
              const body = (await rDrain.json()) as { status: string }
              readyState = body.status
            } catch (err) {
              clearTimeout(safety)
              child.kill('SIGKILL')
              reject(err)
            }
          })()
        }
      })

      child.once('exit', (code) => {
        clearTimeout(safety)
        void (async () => {
          const slowRes = slowPromise ? await slowPromise : null
          resolve({
            code,
            readyStatus,
            readyState,
            slowStatus: slowRes?.status ?? 0,
            stdout,
          })
        })()
      })
    })

    assert.equal(outcome.code, 0)
    assert.equal(outcome.readyStatus, 503)
    assert.equal(outcome.readyState, 'draining')
    assert.equal(outcome.slowStatus, 200)
    assert.ok(outcome.stdout.includes('SHUTDOWN_ORDER:worker,db'))
  })
})
