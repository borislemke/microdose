import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  Context,
  Get,
  HttpError,
  HttpStatus,
  type Middleware,
  type RequestSource,
  Router,
  Use,
  badRequest,
  composePipeline,
  createApp,
  etag,
  forbidden,
  internalServerError,
  isPayload,
  methodNotAllowed,
  notAcceptable,
  notFound,
  unauthorized,
  xPoweredBy,
} from '../src/index.js'

function createTestSource(init?: {
  url?: string
  method?: string
  headers?: Record<string, string>
  body?: string
  withNativeJson?: boolean
}): RequestSource {
  const method = init?.method ?? 'GET'
  const url = init?.url ?? 'http://localhost/test'
  const headers = new Map<string, string>()
  for (const [k, v] of Object.entries(init?.headers ?? {})) {
    headers.set(k.toLowerCase(), v)
  }
  const body = init?.body ?? ''
  const bytes = new TextEncoder().encode(body)

  const source: RequestSource = {
    getHeader: (name) => headers.get(name.toLowerCase()) ?? null,
    readText: async () => body,
    readArrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    getRequest: () =>
      new Request(url, {
        method,
        headers: Object.fromEntries(headers.entries()),
        ...(method !== 'GET' && method !== 'HEAD' ? { body } : {}),
      }),
  }

  if (init?.withNativeJson) {
    source.readJson = async <T = unknown>() => JSON.parse(body) as T
  }

  return source
}

describe('HttpError factories', () => {
  it('constructs standard HTTP errors with expected statuses, messages, and headers', () => {
    const cases: Array<[HttpError, number, string]> = [
      [badRequest('bad input'), HttpStatus.BAD_REQUEST, 'bad input'],
      [unauthorized(), HttpStatus.UNAUTHORIZED, 'Unauthorized'],
      [forbidden('denied'), HttpStatus.FORBIDDEN, 'denied'],
      [notFound(), HttpStatus.NOT_FOUND, 'Not Found'],
      [notAcceptable('no match', { vary: 'Accept' }), HttpStatus.NOT_ACCEPTABLE, 'no match'],
      [internalServerError(), HttpStatus.INTERNAL_SERVER_ERROR, 'Internal Server Error'],
    ]

    for (const [err, status, msg] of cases) {
      assert.ok(err instanceof HttpError)
      assert.ok(err instanceof Error)
      assert.equal(err.name, 'HttpError')
      assert.equal(err.status, status)
      assert.equal(err.message, msg)
    }

    const mna = methodNotAllowed(['GET', 'HEAD'])
    assert.equal(mna.status, HttpStatus.METHOD_NOT_ALLOWED)
    assert.equal(mna.headers?.allow, 'GET, HEAD')

    const custom = new HttpError(499)
    assert.equal(custom.message, 'Error')
  })
})

describe('Context request readers, lazy path, locals, and payload headers', () => {
  it('extracts lazy path for origin-form and absolute-form URLs', () => {
    const originCtx = new Context('GET', null, '/items/42?sort=asc', 'sort=asc', {}, null)
    assert.equal(originCtx.path, '/items/42')

    const absCtx = new Context('GET', null, 'http://example.com/a/b?x=1', 'x=1', {}, null)
    assert.equal(absCtx.path, '/a/b')

    const rootAbsCtx = new Context('GET', null, 'http://example.com', '', {}, null)
    assert.equal(rootAbsCtx.path, '/')

    assert.equal(originCtx.get('Accept'), null)
    assert.equal(absCtx.request.method, 'GET')
  })

  it('supports locals, readText/text, arrayBuffer, readJson fallback, and request accessor', async () => {
    const source = createTestSource({
      url: 'http://localhost/echo',
      method: 'POST',
      headers: { 'X-Trace': 'abc123', 'Content-Type': 'application/json' },
      body: '{"ok":true}',
    })
    const ctx = new Context('POST', '/echo', 'http://localhost/echo', '', {}, source)

    ctx.locals.userId = 'u_1'
    assert.equal(ctx.locals.userId, 'u_1')
    assert.equal(ctx.get('x-trace'), 'abc123')
    assert.equal(await ctx.readText(), '{"ok":true}')
    assert.equal(await ctx.text(), '{"ok":true}')
    assert.equal((await ctx.arrayBuffer()).byteLength, 11)
    assert.deepStrictEqual(await ctx.json<{ ok: boolean }>(), { ok: true })
    assert.equal(ctx.request.headers.get('x-trace'), 'abc123')

    // Invalid JSON via readText fallback throws 400 HttpError
    const badCtx = new Context(
      'POST',
      '/echo',
      'http://localhost/echo',
      '',
      {},
      createTestSource({ method: 'POST', body: '{invalid' }),
    )
    await assert.rejects(
      () => badCtx.json(),
      (err: unknown) => err instanceof HttpError && err.status === 400,
    )

    // Invalid JSON via native readJson throws 400 HttpError
    const badNativeCtx = new Context(
      'POST',
      '/echo',
      'http://localhost/echo',
      '',
      {},
      createTestSource({ method: 'POST', body: '{invalid', withNativeJson: true }),
    )
    await assert.rejects(
      () => badNativeCtx.json(),
      (err: unknown) => err instanceof HttpError && err.status === 400,
    )

    // Null source defaults cleanly
    const nullCtx = new Context('GET', '/', 'http://localhost/', '', {}, null)
    assert.equal(await nullCtx.readText(), '')
    assert.equal((await nullCtx.arrayBuffer()).byteLength, 0)
  })

  it('supports payload.headers Map replacement and ctx.format async error rollback', async () => {
    const ctx = new Context(
      'GET',
      '/item',
      'http://localhost/item',
      '',
      {},
      createTestSource({ headers: { Accept: 'application/json' } }),
    )

    const payload = ctx.text('hello')
    payload.headers = new Map<string, string | string[]>([
      ['X-Custom', 'one'],
      ['Set-Cookie', ['a=1', 'b=2']],
    ])
    assert.equal(payload.headers.get('x-custom'), 'one')
    assert.equal(payload.hasArrayHeader, true)
    assert.equal(payload.headers.has('X-CUSTOM'), true)
    payload.headers.delete('X-Custom')
    assert.equal(payload.headers.has('x-custom'), false)

    await assert.rejects(
      () =>
        Promise.resolve(
          ctx.format({
            'application/json': async () => {
              throw new Error('async format boom')
            },
          }),
        ),
      /async format boom/,
    )
  })
})

describe('Pipeline multi-hook collapse, direct built-in middleware, and error-handler resilience', () => {
  it('collapses 3+ consecutive sync post-hooks and handles direct middleware invocation', async () => {
    const addHeader =
      (name: string, val: string): Middleware =>
      async (_ctx, next) => {
        const res = await next()
        if (isPayload(res)) {
          res.headers.set(name, val)
        }
        return res
      }

    // 3+ sync post-hooks triggers runHooksFrom()
    const syncPipeline = composePipeline(
      [xPoweredBy('outer'), etag(), xPoweredBy('inner')],
      (ctx) => ctx.text('triple-hook'),
    )
    const ctx1 = new Context('GET', '/', 'http://localhost/', '', {}, createTestSource())
    const out1 = await syncPipeline(ctx1)
    assert.ok(isPayload(out1))
    assert.equal(out1.headers.get('x-powered-by'), 'inner')
    const etag1 = out1.headers.get('etag')
    assert.ok(typeof etag1 === 'string' && etag1.startsWith('W/"'))

    // Async route with 3+ sync post-hooks
    const asyncPipeline = composePipeline(
      [xPoweredBy('outer'), etag(), xPoweredBy('inner')],
      async (ctx) => ctx.text('async-triple'),
    )
    const out2 = await asyncPipeline(
      new Context('GET', '/', 'http://localhost/', '', {}, createTestSource()),
    )
    assert.ok(isPayload(out2))
    const etag2 = out2.headers.get('etag')
    assert.ok(typeof etag2 === 'string' && etag2.startsWith('W/"'))

    // Direct async invocation of etag() and xPoweredBy() (bypassing sync hook collapse)
    const etagMw = etag()
    const xpbMw = xPoweredBy('direct')
    const directRes = await xpbMw(ctx1, async () => {
      const inner = await etagMw(ctx1, async () => ctx1.empty(204))
      assert.ok(isPayload(inner))
      return inner
    })
    assert.ok(isPayload(directRes))
    assert.equal(directRes.status, 204)
    assert.equal(directRes.headers.get('etag'), undefined)
    assert.equal(directRes.headers.get('x-powered-by'), 'direct')

    // Sync-throwing middleware rejects cleanly
    const boomMw: Middleware = () => {
      throw new Error('sync mw crash')
    }
    const boomPipeline = composePipeline([addHeader('x-a', '1'), boomMw], (ctx) => ctx.text('ok'))
    await assert.rejects(() => Promise.resolve(boomPipeline(ctx1)), /sync mw crash/)
  })

  it('recovers with 500 when custom onError throws synchronously or rejects asynchronously', async () => {
    @Use(xPoweredBy('microdose'))
    @Router()
    class BrokenErrorRouter {
      @Get('/boom')
      boom() {
        throw new Error('route crash')
      }

      @Get('/map-headers')
      mapHeaders(ctx: Context) {
        const p = ctx.json({ ok: true })
        p.headers.set('X-Single', 'yes')
        return p
      }

      @Get('/map-array-headers')
      mapArrayHeaders(ctx: Context) {
        const p = ctx.json({ ok: true })
        p.headers.set('Set-Cookie', ['k1=v1', 'k2=v2'])
        return p
      }
    }

    const syncBroken = createApp(BrokenErrorRouter, {
      onError: () => {
        throw new Error('onError sync crash')
      },
    })
    const res1 = await syncBroken.fetch(new Request('http://localhost/boom'))
    assert.equal(res1.status, 500)

    const asyncBroken = createApp(BrokenErrorRouter, {
      onError: async () => {
        throw new Error('onError async crash')
      },
    })
    const res2 = await asyncBroken.fetch(new Request('http://localhost/boom'))
    assert.equal(res2.status, 500)

    // Exercise materialized Map header serialization in payloadToResponse (single & array)
    const mapSingle = await syncBroken.fetch(new Request('http://localhost/map-headers'))
    assert.equal(mapSingle.status, 200)
    assert.equal(mapSingle.headers.get('x-single'), 'yes')

    const mapArr = await syncBroken.fetch(new Request('http://localhost/map-array-headers'))
    assert.equal(mapArr.status, 200)
    assert.deepStrictEqual(mapArr.headers.getSetCookie(), ['k1=v1', 'k2=v2'])
  })
})
