import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { describe, it } from 'node:test'

function rawGet(
  url: string,
  headers: Record<string, string>,
): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    req.on('error', reject)
    req.end()
  })
}
import {
  type Context,
  Delete,
  Get,
  Options,
  Patch,
  Post,
  Put,
  Router,
  Use,
  etag,
  serve,
  xPoweredBy,
} from '../src/index.js'

@Router('/nested')
class NestedRouter {
  @Get('/info')
  info(ctx: Context) {
    return ctx.json({ nested: true, header: ctx.get('X-Custom-Check') })
  }
}

@Router({ children: [NestedRouter] })
class FullTestRouter {
  @Get('/')
  root(ctx: Context) {
    return ctx.html('Hello world!')
  }

  @Get('/*')
  catchAll(ctx: Context) {
    return ctx.json({ wildcard: ctx.params['*'] })
  }

  @Post('/verbs')
  postVerb(ctx: Context) {
    return ctx.text('POST', 201)
  }

  @Put('/verbs')
  putVerb(ctx: Context) {
    return ctx.text('PUT')
  }

  @Patch('/verbs')
  patchVerb(ctx: Context) {
    return ctx.text('PATCH')
  }

  @Delete('/verbs')
  deleteVerb(ctx: Context) {
    return ctx.empty(204)
  }

  @Options('/verbs')
  optionsVerb(ctx: Context) {
    return ctx.set('Allow', 'POST, PUT, PATCH, DELETE, OPTIONS').empty(204)
  }

  @Get('/send/utf8')
  sendUtf8(ctx: Context) {
    return ctx.send('🚀🔥')
  }

  @Get('/send/zero')
  sendZero(ctx: Context) {
    return ctx.send(0)
  }

  @Get('/send/false')
  sendFalse(ctx: Context) {
    return ctx.send(false)
  }

  @Get('/send/number')
  sendNumber(ctx: Context) {
    return ctx.send(123)
  }

  @Get('/send/true')
  sendTrue(ctx: Context) {
    return ctx.send(true)
  }

  @Get('/send/null')
  sendNull(ctx: Context) {
    return ctx.send(null)
  }

  @Get('/send/binary')
  sendBinary(ctx: Context) {
    return ctx.send(new Uint8Array([1, 2, 3, 4]))
  }

  @Get('/send/custom-ct')
  sendCustomCt(ctx: Context) {
    return ctx.set('Content-Type', 'application/vnd.custom+json').send({ ok: true })
  }

  @Get('/send/plain-return')
  plainReturn() {
    return { plain: true }
  }

  @Get('/send/multi-header')
  multiHeader(ctx: Context) {
    return ctx.append('Set-Cookie', 'a=1').append('Set-Cookie', 'b=2').text('cookies')
  }

  @Get('/send/204')
  send204(ctx: Context) {
    return ctx.sendStatus(204)
  }

  @Get('/format/:id')
  formatItem(ctx: Context) {
    const id = ctx.params.id ?? ''
    return ctx.format({
      'application/json': () => ctx.json({ id, format: 'json' }),
      'text/html': () => ctx.html(`<p>${id}</p>`),
      'text/plain': () => ctx.text(`item:${id}`),
    })
  }

  @Get('/format-default')
  formatDefault(ctx: Context) {
    return ctx.format({
      'application/json': () => ctx.json({ ok: true }),
      default: () => ctx.text('fallback'),
    })
  }

  @Post('/parse-json')
  async parseJson(ctx: Context) {
    const body = await ctx.json<{ name: string }>()
    return ctx.json({ ok: true, name: body.name }, 201)
  }

  @Get('/crash-sync')
  crashSync() {
    throw new Error('secret internal stack')
  }

  @Get('/crash-async')
  async crashAsync() {
    await Promise.resolve()
    throw new Error('async secret failure')
  }
}

@Use(xPoweredBy('microdose'), etag())
@Router()
class ParityRouter {
  @Get('/items/:id')
  item(ctx: Context) {
    const id = ctx.params.id ?? ''
    return ctx.format({
      'application/json': () => ctx.json({ id, kind: 'item' }),
      'text/html': () => ctx.html(`<h1>Item ${id}</h1>`),
      'text/plain': () => ctx.text(`Item ${id}`),
    })
  }
}

const runtimes: Array<'node' | 'bun'> = typeof Bun !== 'undefined' ? ['node', 'bun'] : ['node']

for (const runtime of runtimes) {
  describe(`HTTP integration (${runtime})`, () => {
    it('supports all HTTP verbs, lean defaults, and wildcards without root shadowing', async () => {
      const server = await serve(FullTestRouter, {
        port: 0,
        hostname: '127.0.0.1',
        runtime,
      })

      try {
        // Lean defaults: NO ETag, NO X-Powered-By
        const root = await fetch(`${server.url}/`)
        assert.equal(root.status, 200)
        assert.equal(await root.text(), 'Hello world!')
        assert.equal(root.headers.get('etag'), null)
        assert.equal(root.headers.get('x-powered-by'), null)

        // Wildcard catches multi-segment paths without shadowing /
        const wild = await fetch(`${server.url}/some/deep/path`)
        assert.equal(wild.status, 200)
        assert.deepStrictEqual(await wild.json(), { wildcard: 'some/deep/path' })

        // Verbs
        assert.equal((await fetch(`${server.url}/verbs`, { method: 'POST' })).status, 201)
        assert.equal(await (await fetch(`${server.url}/verbs`, { method: 'PUT' })).text(), 'PUT')
        assert.equal(
          await (await fetch(`${server.url}/verbs`, { method: 'PATCH' })).text(),
          'PATCH',
        )
        const del = await fetch(`${server.url}/verbs`, { method: 'DELETE' })
        assert.equal(del.status, 204)
        assert.equal((await del.text()).length, 0)

        const opts = await fetch(`${server.url}/verbs`, { method: 'OPTIONS' })
        assert.equal(opts.status, 204)

        // Unknown / unmapped verb on nested route does not crash server
        const headNested = await fetch(`${server.url}/nested/info`, {
          method: 'HEAD',
          headers: { 'x-custom-check': 'case-ok' },
        })
        assert.equal(headNested.status, 200)
        assert.equal((await headNested.text()).length, 0)

        // Case-insensitive header lookup
        const nested = await fetch(`${server.url}/nested/info`, {
          headers: { 'x-custom-check': 'case-ok' },
        })
        assert.deepStrictEqual(await nested.json(), { nested: true, header: 'case-ok' })
      } finally {
        await server.close()
      }
    })

    it('handles all ctx.send() v0.8 edge cases correctly', async () => {
      const server = await serve(FullTestRouter, {
        port: 0,
        hostname: '127.0.0.1',
        runtime,
      })

      try {
        // Multi-byte UTF-8 Content-Length = 8 bytes (NOT 4 UTF-16 code units!)
        const utf8 = await fetch(`${server.url}/send/utf8`)
        assert.equal(utf8.headers.get('content-length'), '8')
        assert.equal(await utf8.text(), '🚀🔥')

        // Falsy primitives 0 and false
        const zero = await fetch(`${server.url}/send/zero`)
        assert.equal(zero.headers.get('content-type'), 'application/json; charset=utf-8')
        assert.equal(await zero.text(), '0')

        const fls = await fetch(`${server.url}/send/false`)
        assert.equal(fls.headers.get('content-type'), 'application/json; charset=utf-8')
        assert.equal(await fls.text(), 'false')

        // Truthy primitives 123 and true
        assert.equal(await (await fetch(`${server.url}/send/number`)).text(), '123')
        assert.equal(await (await fetch(`${server.url}/send/true`)).text(), 'true')

        // null -> 0 bytes
        const nul = await fetch(`${server.url}/send/null`)
        assert.equal(nul.headers.get('content-length'), '0')
        assert.equal((await nul.text()).length, 0)

        // Uint8Array -> raw binary application/octet-stream
        const bin = await fetch(`${server.url}/send/binary`)
        assert.equal(bin.headers.get('content-type'), 'application/octet-stream')
        assert.equal(bin.headers.get('content-length'), '4')
        assert.deepStrictEqual(
          new Uint8Array(await bin.arrayBuffer()),
          new Uint8Array([1, 2, 3, 4]),
        )

        // Custom Content-Type never clobbered
        const customCt = await fetch(`${server.url}/send/custom-ct`)
        assert.equal(customCt.headers.get('content-type'), 'application/vnd.custom+json')
        assert.deepStrictEqual(await customCt.json(), { ok: true })

        // Plain return value
        const plain = await fetch(`${server.url}/send/plain-return`)
        assert.deepStrictEqual(await plain.json(), { plain: true })

        // Multiple headers via append()
        const multi = await fetch(`${server.url}/send/multi-header`)
        assert.deepStrictEqual(multi.headers.getSetCookie(), ['a=1', 'b=2'])

        // 204 sends empty body
        const r204 = await fetch(`${server.url}/send/204`)
        assert.equal(r204.status, 204)
        assert.equal((await r204.text()).length, 0)
      } finally {
        await server.close()
      }
    })

    it('negotiates content via ctx.format(), handles invalid JSON 400, and catches sync/async 500s', async () => {
      const server = await serve(FullTestRouter, {
        port: 0,
        hostname: '127.0.0.1',
        runtime,
      })

      try {
        const asJson = await fetch(`${server.url}/format/7`, {
          headers: { Accept: 'application/json;q=0.9, text/html;q=0.5' },
        })
        assert.equal(asJson.status, 200)
        assert.equal(asJson.headers.get('vary'), 'Accept')
        assert.equal(asJson.headers.get('content-type'), 'application/json; charset=utf-8')
        assert.deepStrictEqual(await asJson.json(), { id: '7', format: 'json' })

        const asHtml = await fetch(`${server.url}/format/7`, {
          headers: { Accept: 'text/html' },
        })
        assert.equal(asHtml.headers.get('content-type'), 'text/html; charset=utf-8')
        assert.equal(await asHtml.text(), '<p>7</p>')

        const asText = await fetch(`${server.url}/format/7`, {
          headers: { Accept: 'text/plain' },
        })
        assert.equal(asText.headers.get('content-type'), 'text/plain; charset=utf-8')
        assert.equal(await asText.text(), 'item:7')

        const r406 = await fetch(`${server.url}/format/7`, {
          headers: { Accept: 'image/png' },
        })
        assert.equal(r406.status, 406)

        const defFmt = await fetch(`${server.url}/format-default`, {
          headers: { Accept: 'image/png' },
        })
        assert.equal(defFmt.status, 200)
        assert.equal(await defFmt.text(), 'fallback')

        // Invalid JSON -> 400 Bad Request
        const badJson = await fetch(`${server.url}/parse-json`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{broken',
        })
        assert.equal(badJson.status, 400)

        // Valid JSON -> 201
        const goodJson = await fetch(`${server.url}/parse-json`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Alice' }),
        })
        assert.equal(goodJson.status, 201)
        assert.deepStrictEqual(await goodJson.json(), { ok: true, name: 'Alice' })

        // Sync and async errors -> 500 without leaking internal error message
        const e1 = await fetch(`${server.url}/crash-sync`)
        assert.equal(e1.status, 500)
        assert.equal(await e1.text(), 'Internal Server Error')

        const e2 = await fetch(`${server.url}/crash-async`)
        assert.equal(e2.status, 500)
        assert.equal(await e2.text(), 'Internal Server Error')
      } finally {
        await server.close()
      }
    })

    it('supports Parity mode (ETag + 304 + Vary + X-Powered-By), custom notFound/onError, multi-instance isolation, and EADDRINUSE', async () => {
      const server1 = await serve(ParityRouter, {
        port: 0,
        hostname: '127.0.0.1',
        runtime,
        notFound: (ctx) => ctx.json({ missing: ctx.path }, 404),
        onError: (err, ctx) =>
          ctx.json({ caught: err instanceof Error ? err.message : 'err' }, 406),
      })

      @Router()
      class IsolatedRouter {
        @Get('/only-in-two')
        only() {
          return 'two'
        }
      }

      const server2 = await serve(IsolatedRouter, {
        port: 0,
        hostname: '127.0.0.1',
        runtime,
      })

      try {
        // Parity route with negotiation + ETag + 304
        const res = await fetch(`${server1.url}/items/99`, {
          headers: { Accept: 'application/json' },
        })
        assert.equal(res.status, 200)
        assert.equal(res.headers.get('vary'), 'Accept')
        assert.equal(res.headers.get('x-powered-by'), 'microdose')
        const tag = res.headers.get('etag')
        assert.ok(tag && /^W\/"[0-9a-f]+-.{27}"$/.test(tag))

        const res304 = await rawGet(`${server1.url}/items/99`, {
          Accept: 'application/json',
          'If-None-Match': tag,
        })
        assert.equal(res304.status, 304)
        assert.equal(res304.headers.etag, tag)
        assert.equal(res304.headers.vary, 'Accept')
        assert.equal(res304.headers['x-powered-by'], 'microdose')
        assert.equal(res304.body.length, 0)

        // Custom notFound receives full Context
        const nf = await fetch(`${server1.url}/only-in-two`)
        assert.equal(nf.status, 404)
        assert.deepStrictEqual(await nf.json(), { missing: '/only-in-two' })

        // Multi-instance isolation: server2 has /only-in-two, does NOT have /items/99
        assert.equal(await (await fetch(`${server2.url}/only-in-two`)).text(), 'two')
        assert.equal((await fetch(`${server2.url}/items/99`)).status, 404)

        // EADDRINUSE rejects cleanly instead of crashing the process
        await assert.rejects(() =>
          serve(IsolatedRouter, {
            port: server1.port,
            hostname: '127.0.0.1',
            runtime,
          }),
        )
      } finally {
        await server1.close()
        await server2.close()
      }
    })
  })
}
