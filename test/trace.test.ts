import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setAmbientTraceProvider } from '../src/ambient_trace.js'
import {
  type Context,
  Get,
  Router,
  type StandardSchemaV1,
  createApp,
  createClient,
  defineContract,
  generateSpanId,
  generateTraceId,
  getTraceContext,
  parseTraceparent,
  route,
  runWithTraceContext,
  traceContext,
} from '../src/index.js'

const passthrough = <T>(): StandardSchemaV1<T, T> => ({
  '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v as T }) },
})

describe('Phase 3 — W3C Trace Context & AsyncLocalStorage', () => {
  it('validates W3C traceparent headers strictly per specification', () => {
    const valid = parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')
    assert.deepStrictEqual(valid, {
      version: '00',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: '01',
    })

    // Future version (>00, !=ff) may carry trailing fields
    const future = parseTraceparent('01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00-extra')
    assert.equal(future?.version, '01')

    // Invalid cases per W3C spec
    assert.equal(parseTraceparent(null), null)
    assert.equal(parseTraceparent(''), null)
    assert.equal(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'), null)
    assert.equal(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'), null)
    assert.equal(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01'), null)
    assert.equal(
      parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra'),
      null,
    )
    assert.equal(parseTraceparent('00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01'), null)

    assert.match(generateTraceId(), /^[0-9a-f]{32}$/)
    assert.match(generateSpanId(), /^[0-9a-f]{16}$/)
  })

  it('propagates W3C traceparent through AsyncLocalStorage and automatically into createClient() calls', async () => {
    const downstreamContract = defineContract('/downstream', {
      ping: route.get('/ping', {
        response: passthrough<{ traceparent: string | null; requestId: string | null }>(),
      }),
    })

    let downstreamCapturedTrace: string | null = null
    let downstreamCapturedReqId: string | null = null

    const client = createClient(downstreamContract, {
      baseUrl: 'http://downstream.internal',
      fetch: async (_input, init) => {
        const hdrs = new Headers(init?.headers)
        downstreamCapturedTrace = hdrs.get('traceparent')
        downstreamCapturedReqId = hdrs.get('x-request-id')
        return Response.json({
          traceparent: downstreamCapturedTrace,
          requestId: downstreamCapturedReqId,
        })
      },
    })

    @Router()
    class TraceRouter {
      @Get('/hop')
      async hop(ctx: Context) {
        const ambient = getTraceContext()
        assert.ok(ambient)
        await new Promise((r) => setTimeout(r, 5))
        const afterAwait = getTraceContext()
        assert.equal(afterAwait?.traceId, ambient.traceId)
        const downstream = await client.ping()
        return ctx.json({
          traceId: ambient.traceId,
          spanId: ambient.spanId,
          parentSpanId: ambient.parentSpanId ?? null,
          requestId: ambient.requestId,
          downstream,
        })
      }
    }

    const app = createApp(TraceRouter, { use: [traceContext()] })

    const incomingTraceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const incomingParentSpan = '00f067aa0ba902b7'
    const res = await app.fetch(
      new Request('http://localhost/hop', {
        headers: {
          traceparent: `00-${incomingTraceId}-${incomingParentSpan}-01`,
          'x-request-id': 'req-ext-77',
        },
      }),
    )

    assert.equal(res.status, 200)
    const body = (await res.json()) as {
      traceId: string
      spanId: string
      parentSpanId: string | null
      requestId: string
      downstream: { traceparent: string; requestId: string }
    }

    assert.equal(body.traceId, incomingTraceId)
    assert.equal(body.parentSpanId, incomingParentSpan)
    assert.notEqual(body.spanId, incomingParentSpan)
    assert.equal(body.requestId, 'req-ext-77')
    assert.equal(res.headers.get('traceparent'), `00-${incomingTraceId}-${body.spanId}-01`)
    assert.equal(res.headers.get('x-request-id'), 'req-ext-77')

    // Downstream RPC client automatically got same traceId and a fresh child spanId
    assert.ok(body.downstream.traceparent.startsWith(`00-${incomingTraceId}-`))
    assert.notEqual(body.downstream.traceparent.split('-')[2], body.spanId)
    assert.equal(body.downstream.requestId, 'req-ext-77')
  })

  it('supports runWithTraceContext isolation and echoHeaders: false', async () => {
    const manualTrace = {
      traceId: generateTraceId(),
      spanId: generateSpanId(),
      traceFlags: '01',
      traceparent: '',
      requestId: 'manual-1',
    }
    const inside = runWithTraceContext(manualTrace, () => getTraceContext()?.requestId)
    assert.equal(inside, 'manual-1')
    assert.equal(getTraceContext(), undefined)

    @Router()
    class NoEchoRouter {
      @Get('/quiet')
      quiet(ctx: Context) {
        return ctx.json({ reqId: ctx.locals.requestId })
      }
    }

    const app = createApp(NoEchoRouter, { use: [traceContext({ echoHeaders: false })] })
    const res = await app.fetch(new Request('http://localhost/quiet'))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('traceparent'), null)
    assert.equal(res.headers.get('x-request-id'), null)
    const body = (await res.json()) as { reqId: string }
    assert.ok(body.reqId.length > 0)
  })

  it('re-registers ambient trace provider automatically if previously cleared', async () => {
    const pingContract = defineContract('/ping', {
      check: route.get('/', {
        response: passthrough<{ traceparent: string | null }>(),
      }),
    })

    const client = createClient(pingContract, {
      baseUrl: 'http://ping.internal',
      fetch: async (_input, init) => {
        const hdrs = new Headers(init?.headers)
        return Response.json({ traceparent: hdrs.get('traceparent') })
      },
    })

    @Router()
    class RecoverRouter {
      @Get('/recover')
      async recover(ctx: Context) {
        const downstream = await client.check()
        return ctx.json({ downstream })
      }
    }

    const app = createApp(RecoverRouter, { use: [traceContext()] })

    // Simulate another module/test clearing the ambient trace provider after traceContext() was created
    setAmbientTraceProvider(undefined)

    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const res = await app.fetch(
      new Request('http://localhost/recover', {
        headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
      }),
    )
    assert.equal(res.status, 200)
    const body = (await res.json()) as { downstream: { traceparent: string | null } }
    assert.ok(
      body.downstream.traceparent?.startsWith(`00-${traceId}-`),
      'traceContext() must re-register the ambient trace provider when cleared',
    )
  })
})
