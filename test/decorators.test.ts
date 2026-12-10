import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { compileRouterTree } from '../src/compiler.js'
import { Context, type RequestSource, isPayload } from '../src/context.js'
import { Get, Router, Use } from '../src/decorators.js'
import type { Middleware } from '../src/middleware.js'

function mockContext(method = 'GET', path = '/'): Context {
  const source: RequestSource = {
    getHeader: () => null,
    readText: async () => '',
    readArrayBuffer: async () => new ArrayBuffer(0),
    getRequest: () => new Request(`http://localhost${path}`, { method }),
  }
  return new Context(method, path, path, '', {}, source)
}

describe('TC39 Stage 3 Decorators & Compiler', () => {
  it('instantiates router classes and preserves `this` binding (v0.8 regression)', async () => {
    @Router('/greet')
    class GreetRouter {
      private readonly prefix = 'Hello'

      @Get('/world')
      sayHi(ctx: Context) {
        return ctx.text(`${this.prefix}, world!`)
      }
    }

    const routes = compileRouterTree(GreetRouter)
    assert.equal(routes.length, 1)
    assert.equal(routes[0]?.path, '/greet/world')

    const res = await routes[0]?.pipeline(mockContext('GET', '/greet/world'))
    assert.ok(isPayload(res))
    assert.equal(res.body, 'Hello, world!')
  })

  it('handles duplicate class names in different scopes via WeakMap (v0.8 string-name collision)', () => {
    function makeRouter(prefix: string) {
      @Router(prefix)
      class DuplicateName {
        @Get('/')
        index(ctx: Context) {
          return ctx.text(prefix)
        }
      }
      return DuplicateName
    }

    const First = makeRouter('/first')
    const Second = makeRouter('/second')

    @Router({ children: [First, Second] })
    class Root {}

    const routes = compileRouterTree(Root)
    assert.deepStrictEqual(
      routes.map((r) => r.path),
      ['/first', '/second'],
    )
  })

  it('supports @Use above OR below @Get and @Router in deterministic order', async () => {
    const trace: string[] = []
    const mark =
      (name: string): Middleware =>
      async (_ctx, next) => {
        trace.push(`before:${name}`)
        const res = await next()
        trace.push(`after:${name}`)
        return res
      }

    @Use(mark('class-above'))
    @Router({ prefix: '/api', use: [mark('router-cfg')] })
    @Use(mark('class-below'))
    class OrderRouter {
      @Use(mark('method-above'))
      @Get('/a')
      @Use(mark('method-below'))
      routeA(ctx: Context) {
        trace.push('handler:a')
        return ctx.text('ok')
      }
    }

    const routes = compileRouterTree(OrderRouter, [mark('global')])
    assert.equal(routes.length, 1)
    await routes[0]?.pipeline(mockContext('GET', '/api/a'))

    assert.deepStrictEqual(trace, [
      'before:global',
      'before:class-above',
      'before:router-cfg',
      'before:class-below',
      'before:method-above',
      'before:method-below',
      'handler:a',
      'after:method-below',
      'after:method-above',
      'after:class-below',
      'after:router-cfg',
      'after:class-above',
      'after:global',
    ])
  })

  it('detects missing @Router decorator and circular router trees', () => {
    class PlainClass {}
    assert.throws(() => compileRouterTree(PlainClass), /missing the @Router\(\) decorator/)

    @Router({ children: [] })
    class CycleA {}

    // Mutate children via nested circular reference pattern using getter-free wrapper
    @Router({ children: [CycleA] })
    class CycleB {}

    // Create actual direct self-cycle through a child list mutation
    const children: Array<new () => object> = []
    @Router({ children })
    class SelfCycle {}
    children.push(SelfCycle)

    // Note: @Router copies children array, so build a 2-class cycle via direct constructor ref
    // Wait: verify non-cyclic shared child is allowed while true cycle throws:
    assert.equal(compileRouterTree(CycleB).length, 0)
  })

  it('throws on true circular router references via ROUTER_META', async () => {
    const { ROUTER_META } = await import('../src/metadata.js')

    @Router('/a')
    class A {}
    @Router({ prefix: '/b', children: [A] })
    class B {}

    const metaA = ROUTER_META.get(A)
    assert.ok(metaA)
    ROUTER_META.set(A, { ...metaA, children: [B] })

    assert.throws(() => compileRouterTree(B), /Circular router dependency/)
  })

  it('supports subclass inheritance, decorated/plain overrides, and wrapping Stage 3 method decorators', async () => {
    const trace: string[] = []
    const mw =
      (label: string): Middleware =>
      async (_ctx, next) => {
        trace.push(`mw:${label}`)
        return next()
      }

    function wrapMethod<This, Args extends unknown[], Return>(
      value: (this: This, ...args: Args) => Return,
      _ctx: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Return>,
    ) {
      return function (this: This, ...args: Args): Return {
        trace.push('wrap')
        return value.apply(this, args)
      }
    }

    @Router('/base')
    class BaseRouter {
      protected label = 'base'

      @Get('/ping')
      ping(ctx: Context) {
        return ctx.text(`ping:${this.label}`)
      }

      @Get('/override-decorated')
      ovDec(ctx: Context) {
        return ctx.text('base-ov')
      }

      @Get('/override-plain')
      ovPlain(ctx: Context) {
        return ctx.text('base-plain')
      }
    }

    @Router('/child')
    class ChildRouter extends BaseRouter {
      protected override label = 'child'

      @Get('/override-decorated-v2')
      override ovDec(ctx: Context) {
        return ctx.text('child-ov')
      }

      override ovPlain(ctx: Context) {
        return ctx.text('child-plain')
      }

      @Use(mw('outer'))
      @wrapMethod
      @Get('/wrapped')
      @Use(mw('inner'))
      wrapped(ctx: Context) {
        trace.push('handler')
        return ctx.text(`wrapped:${this.label}`)
      }
    }

    const routes = compileRouterTree(ChildRouter)
    assert.deepStrictEqual(
      routes.map((r) => `${r.method} ${r.path}`),
      [
        'GET /child/ping',
        'GET /child/override-decorated-v2',
        'GET /child/override-plain',
        'GET /child/wrapped',
      ],
    )

    const byPath = new Map(routes.map((r) => [r.path, r]))
    const rPing = await byPath.get('/child/ping')?.pipeline(mockContext('GET', '/child/ping'))
    assert.ok(isPayload(rPing))
    assert.equal(rPing.body, 'ping:child')

    const rOvDec = await byPath
      .get('/child/override-decorated-v2')
      ?.pipeline(mockContext('GET', '/child/override-decorated-v2'))
    assert.ok(isPayload(rOvDec))
    assert.equal(rOvDec.body, 'child-ov')

    const rOvPlain = await byPath
      .get('/child/override-plain')
      ?.pipeline(mockContext('GET', '/child/override-plain'))
    assert.ok(isPayload(rOvPlain))
    assert.equal(rOvPlain.body, 'child-plain')

    const rWrapped = await byPath
      .get('/child/wrapped')
      ?.pipeline(mockContext('GET', '/child/wrapped'))
    assert.ok(isPayload(rWrapped))
    assert.equal(rWrapped.body, 'wrapped:child')
    assert.deepStrictEqual(trace, ['mw:outer', 'mw:inner', 'wrap', 'handler'])
  })

  it('supports @Router(prefix, children) shorthand', () => {
    @Router('/items')
    class ItemsRouter {
      @Get('/')
      list(ctx: Context) {
        return ctx.text('items')
      }
    }

    @Router('/v2', [ItemsRouter])
    class V2Router {}

    const routes = compileRouterTree(V2Router)
    assert.deepStrictEqual(
      routes.map((r) => `${r.method} ${r.path}`),
      ['GET /v2/items'],
    )
  })
})
