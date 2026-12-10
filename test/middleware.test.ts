import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { payloadToResponse } from '../src/adapters/shared.js'
import { compileRouterTree } from '../src/compiler.js'
import { Context, type RequestSource, isPayload } from '../src/context.js'
import { Get, Router } from '../src/decorators.js'
import { type Middleware, composePipeline } from '../src/middleware.js'
import { etag } from '../src/middlewares/etag.js'
import { xPoweredBy } from '../src/middlewares/x_powered_by.js'

function mockContext(method = 'GET', path = '/', headers: Record<string, string> = {}): Context {
  const lowerHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    lowerHeaders[k.toLowerCase()] = v
  }
  const source: RequestSource = {
    getHeader: (name) => lowerHeaders[name] ?? null,
    readText: async () => '',
    readArrayBuffer: async () => new ArrayBuffer(0),
    getRequest: () => new Request(`http://localhost${path}`, { method, headers }),
  }
  return new Context(method, path, path, '', {}, source)
}

describe('Middleware pipeline & built-ins', () => {
  it('never mutates shared router middleware across sibling routes (v0.8 reverse() regression)', async () => {
    const order1: string[] = []
    const order2: string[] = []
    let active = order1

    const mw1: Middleware = async (_ctx, next) => {
      active.push('mw1')
      return next()
    }
    const mw2: Middleware = async (_ctx, next) => {
      active.push('mw2')
      return next()
    }

    @Router({ use: [mw1, mw2] })
    class SiblingRouter {
      @Get('/one')
      one(ctx: Context) {
        active.push('one')
        return ctx.text('1')
      }

      @Get('/two')
      two(ctx: Context) {
        active.push('two')
        return ctx.text('2')
      }
    }

    const routes = compileRouterTree(SiblingRouter)
    assert.equal(routes.length, 2)

    await routes[0]?.pipeline(mockContext('GET', '/one'))
    active = order2
    await routes[1]?.pipeline(mockContext('GET', '/two'))

    assert.deepStrictEqual(order1, ['mw1', 'mw2', 'one'])
    assert.deepStrictEqual(order2, ['mw1', 'mw2', 'two'])
  })

  it('rejects double next() invocation and propagates thrown errors', async () => {
    const doubleNext: Middleware = async (_ctx, next) => {
      await next()
      return next()
    }

    const pipe = composePipeline([doubleNext], (ctx) => ctx.text('ok'))
    await assert.rejects(
      () => Promise.resolve(pipe(mockContext())),
      /next\(\) called multiple times/,
    )

    const throwing: Middleware = async () => {
      throw new Error('boom')
    }
    const errPipe = composePipeline([throwing], (ctx) => ctx.text('ok'))
    await assert.rejects(() => Promise.resolve(errPipe(mockContext())), /boom/)
  })

  it('executes zero-middleware sync handlers synchronously without Promise allocation', () => {
    const pipe = composePipeline([], (ctx) => ctx.text('fast'))
    const result = pipe(mockContext())
    assert.equal(result instanceof Promise, false)
    assert.ok(isPayload(result))
    assert.equal(result.body, 'fast')
  })

  it('applies etag() + xPoweredBy() with 304 Not Modified and header retention', async () => {
    const pipe = composePipeline([xPoweredBy('microdose'), etag()], (ctx) => {
      return ctx
        .set('Cache-Control', 'public, max-age=60')
        .set('X-Custom', 'drop-on-304')
        .html('Hello world!')
    })

    const res200 = await pipe(mockContext('GET', '/'))
    assert.ok(isPayload(res200))
    assert.equal(res200.status, 200)
    assert.equal(res200.headers.get('etag'), 'W/"c-00hq6RNueFa8QiEjhep5cJRHWAI"')
    assert.equal(res200.headers.get('x-powered-by'), 'microdose')

    const res304 = await pipe(
      mockContext('GET', '/', { 'If-None-Match': 'W/"c-00hq6RNueFa8QiEjhep5cJRHWAI"' }),
    )
    assert.ok(isPayload(res304))
    assert.equal(res304.status, 304)
    assert.equal(res304.body, null)
    assert.equal(res304.contentType, null)
    assert.equal(res304.headers.get('etag'), 'W/"c-00hq6RNueFa8QiEjhep5cJRHWAI"')
    assert.equal(res304.headers.get('cache-control'), 'public, max-age=60')
    assert.equal(res304.headers.get('x-powered-by'), 'microdose')
    assert.equal(res304.headers.has('x-custom'), false)
  })

  it('also computes ETag on raw Web Response fallback and on POST 201', async () => {
    const pipeWeb = composePipeline([etag()], () => new Response('Hello world!'))
    const resWeb = await pipeWeb(mockContext('GET', '/'))
    assert.ok(resWeb instanceof Response)
    assert.equal(resWeb.headers.get('etag'), 'W/"c-00hq6RNueFa8QiEjhep5cJRHWAI"')

    const resWeb304 = await pipeWeb(
      mockContext('GET', '/', { 'If-None-Match': 'W/"c-00hq6RNueFa8QiEjhep5cJRHWAI"' }),
    )
    assert.ok(resWeb304 instanceof Response)
    assert.equal(resWeb304.status, 304)
    assert.equal(await resWeb304.text(), '')

    // POST 201 gets ETag but does NOT trigger 304 even if If-None-Match matches
    const pipePost = composePipeline([etag()], (ctx) => ctx.json({ ok: true }, 201))
    const postRes = await pipePost(mockContext('POST', '/users', { 'If-None-Match': '*' }))
    assert.ok(isPayload(postRes))
    assert.equal(postRes.status, 201)
    assert.ok(typeof postRes.headers.get('etag') === 'string')
  })

  it('keeps payload.headers Map in sync when user middleware mutates payload.headers directly', async () => {
    const customHeaderMw: Middleware = async (_ctx, next) => {
      const res = await next()
      if (isPayload(res)) {
        res.headers.set('x-from-map', 'yes')
      }
      return res
    }

    const pipe = composePipeline([xPoweredBy('microdose'), etag(), customHeaderMw], (ctx) =>
      ctx.set('x-from-ctx', 'ok').html('Hello world!'),
    )

    const res = await pipe(mockContext('GET', '/'))
    assert.ok(isPayload(res))
    assert.equal(res.headers.get('x-from-ctx'), 'ok')
    assert.equal(res.headers.get('x-from-map'), 'yes')
    assert.equal(res.headers.get('etag'), 'W/"c-00hq6RNueFa8QiEjhep5cJRHWAI"')
    assert.equal(res.headers.get('x-powered-by'), 'microdose')
  })

  it('normalizes mixed-case keys and array headers mutated directly on payload.headers Map', async () => {
    const mutateMapMw: Middleware = async (_ctx, next) => {
      const res = await next()
      if (isPayload(res)) {
        res.headers.set('ETag', '"custom-etag"')
        res.headers.set('Cache-Control', 'max-age=60')
        res.headers.set('Set-Cookie', ['a=1', 'b=2'])
      }
      return res
    }

    const pipe = composePipeline([etag(), mutateMapMw], (ctx) => ctx.text('hello'))

    const res200 = await pipe(mockContext('GET', '/'))
    assert.ok(isPayload(res200))
    assert.equal(res200.headers.get('etag'), '"custom-etag"')
    const web200 = payloadToResponse(res200, false)
    assert.equal(web200.headers.get('etag'), '"custom-etag"')
    assert.deepStrictEqual(web200.headers.getSetCookie(), ['a=1', 'b=2'])

    const res304 = await pipe(mockContext('GET', '/', { 'If-None-Match': '"custom-etag"' }))
    assert.ok(isPayload(res304))
    assert.equal(res304.status, 304)
    assert.equal(res304.headers.get('etag'), '"custom-etag"')
    assert.equal(res304.headers.get('cache-control'), 'max-age=60')
    assert.equal(res304.headers.has('set-cookie'), false)
  })
})
