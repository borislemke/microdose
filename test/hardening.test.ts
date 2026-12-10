import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { createConnection } from 'node:net'
import { describe, it } from 'node:test'
import {
  type Context,
  Get,
  HttpError,
  Post,
  Router,
  conflict,
  createApp,
  gatewayTimeout,
  isProblemDetails,
  payloadTooLarge,
  problemErrorHandler,
  serviceUnavailable,
  tooManyRequests,
  unprocessableContent,
  validationError,
} from '../src/index.js'

const runtimes: Array<'node' | 'bun'> = typeof Bun !== 'undefined' ? ['node', 'bun'] : ['node']

describe('Phase 1 — Server Hardening, Graceful Drain, ctx.signal & RFC 9457', () => {
  it('constructs extended HttpError factories with status, headers, code, and issues', () => {
    const c = conflict('duplicate key', { code: 'DUPLICATE', extensions: { field: 'email' } })
    assert.equal(c.status, 409)
    assert.equal(c.code, 'DUPLICATE')
    assert.deepStrictEqual(c.extensions, { field: 'email' })

    const p = payloadTooLarge()
    assert.equal(p.status, 413)

    const u = unprocessableContent('bad entity', [{ path: ['age'], message: 'must be positive' }])
    assert.equal(u.status, 422)
    assert.equal(u.issues?.length, 1)

    const v = validationError([{ path: ['body', 'name'], message: 'Required', code: 'required' }])
    assert.equal(v.status, 422)
    assert.equal(v.code, 'VALIDATION_ERROR')
    assert.equal(v.issues?.[0]?.message, 'Required')

    const r = tooManyRequests(12.2, 'slow down')
    assert.equal(r.status, 429)
    assert.equal(r.headers?.['retry-after'], '13')

    const s = serviceUnavailable('draining', 5)
    assert.equal(s.status, 503)
    assert.equal(s.headers?.['retry-after'], '5')

    const g = gatewayTimeout('upstream timeout')
    assert.equal(g.status, 504)
  })

  it('serializes RFC 9457 problem+json, redacts internal errors by default, and supports ctx.problem()', async () => {
    const observed: unknown[] = []

    @Router()
    class ProblemRouter {
      @Get('/validation')
      failValidation() {
        throw validationError([{ path: ['body', 'email'], message: 'Invalid email' }])
      }

      @Get('/crash')
      crash() {
        throw new Error('secret database password leaked')
      }

      @Get('/direct')
      direct(ctx: Context) {
        return ctx.problem({
          type: 'https://example.com/probs/out-of-credit',
          title: 'You do not have enough credit.',
          status: 403,
          detail: 'Your current balance is 30, but that costs 50.',
          balance: 30,
        })
      }

      @Get('/rate-limited')
      rateLimited() {
        throw tooManyRequests(30, 'Too many requests')
      }
    }

    const app = createApp(ProblemRouter, {
      onError: problemErrorHandler({
        onError: (err) => {
          observed.push(err)
          throw new Error('observer failure should not crash response')
        },
      }),
    })

    const rVal = await app.fetch(new Request('http://localhost/validation'))
    assert.equal(rVal.status, 422)
    assert.equal(rVal.headers.get('content-type'), 'application/problem+json; charset=utf-8')
    const valBody = await rVal.json()
    assert.ok(isProblemDetails(valBody))
    assert.equal(valBody.status, 422)
    assert.equal(valBody.instance, '/validation')
    assert.equal(valBody.code, 'VALIDATION_ERROR')
    assert.deepStrictEqual(valBody.issues, [{ path: ['body', 'email'], message: 'Invalid email' }])

    const rCrash = await app.fetch(new Request('http://localhost/crash'))
    assert.equal(rCrash.status, 500)
    assert.equal(rCrash.headers.get('content-type'), 'application/problem+json; charset=utf-8')
    const crashBody = (await rCrash.json()) as Record<string, unknown>
    assert.equal(crashBody.title, 'Internal Server Error')
    assert.equal(crashBody.detail, undefined)
    assert.ok(!JSON.stringify(crashBody).includes('secret database password'))
    assert.equal(observed.length, 2)

    const debugApp = createApp(ProblemRouter, {
      onError: problemErrorHandler({ exposeInternalErrors: true }),
    })
    const rDebug = await debugApp.fetch(new Request('http://localhost/crash'))
    assert.equal(rDebug.status, 500)
    const debugBody = (await rDebug.json()) as Record<string, unknown>
    assert.equal(debugBody.detail, 'secret database password leaked')

    const rDirect = await app.fetch(new Request('http://localhost/direct'))
    assert.equal(rDirect.status, 403)
    assert.equal(rDirect.headers.get('content-type'), 'application/problem+json; charset=utf-8')
    const directBody = (await rDirect.json()) as Record<string, unknown>
    assert.equal(directBody.type, 'https://example.com/probs/out-of-credit')
    assert.equal(directBody.instance, '/direct')
    assert.equal(directBody.balance, 30)

    const r429 = await app.fetch(new Request('http://localhost/rate-limited'))
    assert.equal(r429.status, 429)
    assert.equal(r429.headers.get('retry-after'), '30')
  })

  it('enforces maxBodyBytes on app.fetch() and caches rawBody() + ctx.json() cleanly', async () => {
    @Router()
    class BodyRouter {
      @Post('/reuse')
      async reuse(ctx: Context) {
        const raw1 = await ctx.rawBody()
        const raw2 = await ctx.rawBody()
        const parsed = await ctx.json<{ hello: string }>()
        const text = await ctx.text()
        return ctx.json({
          len1: raw1.byteLength,
          len2: raw2.byteLength,
          hello: parsed.hello,
          textLen: text.length,
        })
      }
    }

    const app = createApp(BodyRouter, {
      maxBodyBytes: 64,
      onError: problemErrorHandler(),
    })

    const okPayload = JSON.stringify({ hello: 'world' })
    const rOk = await app.fetch(
      new Request('http://localhost/reuse', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: okPayload,
      }),
    )
    assert.equal(rOk.status, 200)
    assert.deepStrictEqual(await rOk.json(), {
      len1: okPayload.length,
      len2: okPayload.length,
      hello: 'world',
      textLen: okPayload.length,
    })

    const bigPayload = JSON.stringify({ hello: 'x'.repeat(200) })
    const rBig = await app.fetch(
      new Request('http://localhost/reuse', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: bigPayload,
      }),
    )
    assert.equal(rBig.status, 413)
    assert.equal(rBig.headers.get('content-type'), 'application/problem+json; charset=utf-8')
  })

  for (const runtime of runtimes) {
    describe(`${runtime} runtime hardening`, () => {
      it('drains active in-flight requests cleanly on graceful server.close()', async () => {
        let enteredSlow!: () => void
        const enteredPromise = new Promise<void>((r) => {
          enteredSlow = r
        })
        let releaseSlow!: () => void
        const releasePromise = new Promise<void>((r) => {
          releaseSlow = r
        })

        @Router()
        class DrainRouter {
          @Get('/slow')
          async slow(ctx: Context) {
            enteredSlow()
            await releasePromise
            return ctx.text('finished')
          }

          @Get('/fast')
          fast(ctx: Context) {
            return ctx.text('ok')
          }
        }

        const app = createApp(DrainRouter)
        const server = await app.listen({
          port: 0,
          hostname: '127.0.0.1',
          runtime,
          headersTimeoutMs: 10_000,
          keepAliveTimeoutMs: 5_000,
          requestTimeoutMs: 15_000,
          maxRequestsPerSocket: 100,
          idleTimeoutSec: 15,
        })

        // Warm up an idle keep-alive connection first
        const warm = await fetch(`${server.url}/fast`)
        assert.equal(await warm.text(), 'ok')

        // Start active slow request
        const slowFetch = fetch(`${server.url}/slow`)
        await enteredPromise
        assert.equal(server.inFlight, 1)

        // Begin graceful close while slow request is still running (verify concurrent close() also waits!)
        let close1Resolved = false
        let close2Resolved = false
        const closePromise1 = server.close({ timeoutMs: 5_000 }).then(() => {
          close1Resolved = true
        })
        const closePromise2 = server.close({ timeoutMs: 5_000 }).then(() => {
          close2Resolved = true
        })

        await new Promise((r) => setTimeout(r, 30))
        assert.equal(close1Resolved, false, 'graceful close must wait for in-flight request')
        assert.equal(
          close2Resolved,
          false,
          'concurrent server.close() must also wait for in-flight request',
        )

        const drainStart = Date.now()
        releaseSlow()
        const slowRes = await slowFetch
        assert.equal(slowRes.status, 200)
        if (runtime === 'node') {
          assert.equal(slowRes.headers.get('connection'), 'close')
        }
        assert.equal(await slowRes.text(), 'finished')

        await Promise.all([closePromise1, closePromise2])
        const drainElapsed = Date.now() - drainStart
        assert.ok(
          drainElapsed < 1_000,
          `expected graceful drain after last response < 1000ms, got ${drainElapsed}ms`,
        )
        assert.equal(close1Resolved, true)
        assert.equal(close2Resolved, true)
        assert.equal(server.inFlight, 0)
      })

      it('enforces maxBodyBytes (413) for both Content-Length and chunked bodies and supports rawBody()+json() reuse', async () => {
        @Router()
        class LimitRouter {
          @Post('/upload')
          async upload(ctx: Context) {
            const raw = await ctx.rawBody()
            const parsed = await ctx.json<{ msg: string }>()
            return ctx.json({ bytes: raw.byteLength, msg: parsed.msg })
          }
        }

        const app = createApp(LimitRouter, { onError: problemErrorHandler() })
        const server = await app.listen({
          port: 0,
          hostname: '127.0.0.1',
          runtime,
          maxBodyBytes: 64,
        })

        try {
          const smallRes = await fetch(`${server.url}/upload`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ msg: 'tiny' }),
          })
          assert.equal(smallRes.status, 200)
          assert.deepStrictEqual(await smallRes.json(), { bytes: 14, msg: 'tiny' })

          // Oversized with Content-Length
          const overClRes = await fetch(`${server.url}/upload`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ msg: 'a'.repeat(128) }),
          })
          assert.equal(overClRes.status, 413)

          // Oversized chunked transfer encoding
          const chunkedStatus = await new Promise<number>((resolve, reject) => {
            const req = httpRequest(
              `${server.url}/upload`,
              {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'transfer-encoding': 'chunked',
                },
              },
              (res) => {
                res.resume()
                res.once('end', () => resolve(res.statusCode ?? 0))
              },
            )
            req.on('error', reject)
            req.write('{"msg":"')
            req.write('x'.repeat(120))
            req.write('"}')
            req.end()
          })
          assert.equal(chunkedStatus, 413)
        } finally {
          await server.close({ force: true })
        }
      })

      it('aborts ctx.signal when client disconnects mid-request', async () => {
        let signalAborted!: () => void
        const abortedPromise = new Promise<void>((r) => {
          signalAborted = r
        })
        let handlerStarted!: () => void
        const startedPromise = new Promise<void>((r) => {
          handlerStarted = r
        })

        @Router()
        class AbortRouter {
          @Get('/stream')
          async stream(ctx: Context) {
            ctx.signal.addEventListener('abort', () => signalAborted(), { once: true })
            handlerStarted()
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 2_000)
              t.unref?.()
              ctx.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(t)
                  resolve()
                },
                { once: true },
              )
            })
            return ctx.text('done')
          }
        }

        const app = createApp(AbortRouter)
        const server = await app.listen({ port: 0, hostname: '127.0.0.1', runtime })

        try {
          const sock = createConnection(server.port, '127.0.0.1', () => {
            sock.write(
              `GET /stream HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
            )
          })
          sock.on('error', () => {})

          await startedPromise
          sock.destroy()

          await Promise.race([
            abortedPromise,
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('ctx.signal did not abort on disconnect')), 1_500),
            ),
          ])
        } finally {
          await server.close({ force: true })
        }
      })

      it('force-closes stuck requests when graceful close timeoutMs expires', async () => {
        let entered!: () => void
        const enteredPromise = new Promise<void>((r) => {
          entered = r
        })

        @Router()
        class StuckRouter {
          @Get('/hang')
          async hang(ctx: Context) {
            entered()
            await new Promise((r) => {
              const t = setTimeout(r, 10_000)
              t.unref?.()
            })
            return ctx.text('never')
          }
        }

        const app = createApp(StuckRouter)
        const server = await app.listen({ port: 0, hostname: '127.0.0.1', runtime })

        const ac = new AbortController()
        const hangingFetch = fetch(`${server.url}/hang`, { signal: ac.signal }).catch(() => null)
        await enteredPromise

        const t0 = Date.now()
        await server.close({ timeoutMs: 80 })
        const elapsed = Date.now() - t0
        assert.ok(elapsed < 1_000, `expected close timeout < 1000ms, got ${elapsed}ms`)
        ac.abort()
        await hangingFetch
      })
    })
  }
})
