import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  type Context,
  Get,
  Router,
  badRequest,
  createApp,
  createLogger,
  generateSpanId,
  generateTraceId,
  requestLogger,
  runWithTraceContext,
  traceContext,
} from '../src/index.js'

describe('Phase 3 — Zero-Dep NDJSON Structured Logger', () => {
  it('emits NDJSON enriched with AsyncLocalStorage trace IDs, redacts secrets, handles circular/BigInt/Error', () => {
    const lines: Record<string, unknown>[] = []
    const logger = createLogger({
      service: 'billing',
      level: 'info',
      write: (line) => {
        lines.push(JSON.parse(line) as Record<string, unknown>)
      },
    })

    logger.debug('filtered out')
    assert.equal(lines.length, 0)

    const traceId = generateTraceId()
    const spanId = generateSpanId()
    const cyclic: Record<string, unknown> = { ok: true, amount: 42n }
    cyclic.self = cyclic

    runWithTraceContext(
      {
        traceId,
        spanId,
        traceFlags: '01',
        traceparent: `00-${traceId}-${spanId}-01`,
        requestId: 'req-log-1',
      },
      () => {
        const child = logger.child?.({ component: 'checkout' }) ?? logger
        child.info('payment_attempt', {
          authorization: 'Bearer super-secret',
          nested: { password: 'p1', token: 't1', safe: 'visible' },
          cyclic,
          err: badRequest('card declined'),
        })
      },
    )

    assert.equal(lines.length, 1)
    const entry = lines[0] as Record<string, unknown>
    assert.equal(entry.level, 'info')
    assert.equal(entry.service, 'billing')
    assert.equal(entry.component, 'checkout')
    assert.equal(entry.traceId, traceId)
    assert.equal(entry.spanId, spanId)
    assert.equal(entry.requestId, 'req-log-1')
    assert.equal(entry.authorization, '[REDACTED]')
    assert.deepStrictEqual(entry.nested, {
      password: '[REDACTED]',
      token: '[REDACTED]',
      safe: 'visible',
    })
    assert.deepStrictEqual(entry.cyclic, { ok: true, amount: '42', self: '[Circular]' })
    const errObj = entry.err as Record<string, unknown>
    assert.equal(errObj.name, 'HttpError')
    assert.equal(errObj.status, 400)
    assert.equal(errObj.message, 'card declined')
  })

  it('requestLogger logs 2xx as info, 4xx as warn, 5xx as error, and skips probe paths', async () => {
    const lines: Record<string, unknown>[] = []
    const logger = createLogger({
      service: 'api',
      write: (line) => {
        lines.push(JSON.parse(line) as Record<string, unknown>)
      },
    })

    @Router()
    class LogRouter {
      @Get('/healthz')
      health(ctx: Context) {
        return ctx.text('ok')
      }

      @Get('/ok')
      ok(ctx: Context) {
        return ctx.json({ ok: true })
      }

      @Get('/bad')
      bad() {
        throw badRequest('nope')
      }

      @Get('/boom')
      boom() {
        throw new Error('kaboom')
      }
    }

    const app = createApp(LogRouter, {
      use: [traceContext(), requestLogger({ logger })],
    })

    await app.fetch(new Request('http://localhost/healthz'))
    assert.equal(lines.length, 0, '/healthz should be skipped by default')

    await app.fetch(new Request('http://localhost/ok'))
    await app.fetch(new Request('http://localhost/bad'))
    await app.fetch(new Request('http://localhost/boom'))

    assert.equal(lines.length, 3)
    assert.equal(lines[0]?.level, 'info')
    assert.equal(lines[0]?.status, 200)
    assert.ok(typeof lines[0]?.traceId === 'string')
    assert.equal(lines[1]?.level, 'warn')
    assert.equal(lines[1]?.status, 400)
    assert.equal(lines[2]?.level, 'error')
    assert.equal(lines[2]?.status, 500)
  })

  it('preserves shared non-circular object references (DAG), serializes Error.cause, RegExp, and URL', () => {
    const lines: Record<string, unknown>[] = []
    const logger = createLogger({
      service: 'orders',
      write: (line) => {
        lines.push(JSON.parse(line) as Record<string, unknown>)
      },
    })

    const shared = { id: 'usr-1', role: 'admin' }
    const rootCause = new Error('connection refused')
    const wrapped = new Error('query failed', { cause: rootCause })
    // Self-cyclic cause chain must not stack-overflow
    const cyclicErr = new Error('outer') as Error & { cause?: unknown }
    cyclicErr.cause = cyclicErr

    logger.error('dag_and_errors', {
      actor: shared,
      target: shared,
      pattern: /^ord-\d+$/i,
      endpoint: new URL('https://orders.internal/v1'),
      err: wrapped,
      cyclicErr,
    })

    assert.equal(lines.length, 1)
    const entry = lines[0] as Record<string, unknown>
    assert.deepStrictEqual(entry.actor, { id: 'usr-1', role: 'admin' })
    assert.deepStrictEqual(entry.target, { id: 'usr-1', role: 'admin' })
    assert.equal(entry.pattern, '/^ord-\\d+$/i')
    assert.equal(entry.endpoint, 'https://orders.internal/v1')
    const errObj = entry.err as Record<string, unknown>
    const causeObj = errObj.cause as Record<string, unknown>
    assert.equal(causeObj.message, 'connection refused')
    const cyclicObj = entry.cyclicErr as Record<string, unknown>
    assert.equal((cyclicObj.cause as Record<string, unknown>).circular, true)
  })
})
