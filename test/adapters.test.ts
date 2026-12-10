import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { createConnection } from 'node:net'
import { describe, it } from 'node:test'
import {
  type Context,
  Get,
  HttpError,
  type Middleware,
  Post,
  Router,
  Use,
  badRequest,
  createApp,
  etag,
  isPayload,
  xPoweredBy,
} from '../src/index.js'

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

const mapCookieMw: Middleware = async (_ctx, next) => {
  const res = await next()
  if (isPayload(res)) {
    res.headers.set('Set-Cookie', ['c1=one', 'c2=two'])
    res.headers.set('ETag', '"map-etag"')
    res.headers.set('Cache-Control', 'public, max-age=30')
  }
  return res
}

@Use(xPoweredBy('microdose'), etag())
@Router()
class AdapterTestRouter {
  @Get('/')
  root(ctx: Context) {
    return ctx.html('Hello world!')
  }

  @Get('/users/:id')
  user(ctx: Context) {
    return ctx.json({ id: ctx.params.id, fields: ctx.query.fields ?? null })
  }

  @Get('/accounts/:id/profile')
  accountProfile(ctx: Context) {
    return ctx.json({ route: 'profile', params: ctx.params })
  }

  @Get('/accounts/:accountId/settings')
  accountSettings(ctx: Context) {
    return ctx.json({ route: 'settings', params: ctx.params })
  }

  @Post('/echo')
  async echo(ctx: Context) {
    const body = await ctx.json<{ msg: string }>()
    return ctx.json({ received: body.msg }, 201)
  }

  @Post('/echo-web-request')
  async echoWebRequest(ctx: Context) {
    const raw = await ctx.request.text()
    return ctx.json({ body: raw })
  }

  @Post('/chunked')
  async chunked(ctx: Context) {
    const buf = await ctx.arrayBuffer()
    return ctx.json({ bytes: buf.byteLength })
  }

  @Get('/files/doc-:id.pdf')
  mixed(ctx: Context) {
    return ctx.text(`doc:${ctx.params.id}`)
  }

  @Get('/files/:name')
  fileByName(ctx: Context) {
    return ctx.text(`file:${ctx.params.name}`)
  }

  @Get('/raw')
  rawResponse() {
    return new Response('raw-body', { status: 200, headers: { 'content-type': 'text/plain' } })
  }

  @Get('/json-undef')
  jsonUndef(ctx: Context) {
    return ctx.json(undefined)
  }

  @Get('/send-fn')
  sendFn(ctx: Context) {
    return ctx.send((() => {}) as unknown)
  }

  @Get('/format-throw')
  formatThrow(ctx: Context) {
    return ctx.format({
      'application/json': () => {
        throw badRequest('bad format handler')
      },
    })
  }

  @Get('/dirty-throw')
  dirtyThrow(ctx: Context) {
    ctx
      .status(201)
      .set('Content-Type', 'application/json')
      .set('X-Leak', 'secret')
      .append('Set-Cookie', 'sid=leaked')
    throw new Error('internal crash')
  }

  @Get('/map-headers')
  @Use(mapCookieMw)
  mapHeaders(ctx: Context) {
    return ctx.text('map-ok')
  }

  @Get('/boom')
  boom() {
    throw new HttpError(418, "I'm a Teapot")
  }
}

const runtimes: Array<'node' | 'bun'> = typeof Bun !== 'undefined' ? ['node', 'bun'] : ['node']

describe('Runtime adapters', () => {
  it('supports direct Web Standard app.fetch() without opening a socket', async () => {
    const app = createApp(AdapterTestRouter)
    const res = await app.fetch(new Request('http://localhost/users/alice%201?fields=name'))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-powered-by'), 'microdose')
    assert.match(res.headers.get('etag') ?? '', /^W\/"[0-9a-f]+-.{27}"$/)
    assert.deepStrictEqual(await res.json(), { id: 'alice 1', fields: 'name' })
  })

  for (const runtime of runtimes) {
    describe(`${runtime} adapter over real TCP socket`, () => {
      it('handles GET, HEAD, POST JSON, mixed params, raw Response, 304, 405, 404, HttpError', async () => {
        const app = createApp(AdapterTestRouter)
        const server = await app.listen({ port: 0, hostname: '127.0.0.1', runtime })

        try {
          assert.equal(server.runtime, runtime)
          assert.ok(server.port > 0)

          // GET / + trailing slash normalization
          const r1 = await fetch(`${server.url}/`)
          assert.equal(r1.status, 200)
          assert.equal(await r1.text(), 'Hello world!')
          const expectedEtag = 'W/"c-00hq6RNueFa8QiEjhep5cJRHWAI"'
          assert.equal(r1.headers.get('etag'), expectedEtag)
          assert.equal(r1.headers.get('content-length'), '12')
          assert.equal(r1.headers.get('content-type'), 'text/html; charset=utf-8')
          assert.equal(r1.headers.get('x-powered-by'), 'microdose')

          // HEAD /
          const rHead = await fetch(`${server.url}/`, { method: 'HEAD' })
          assert.equal(rHead.status, 200)
          assert.equal((await rHead.text()).length, 0)
          assert.equal(rHead.headers.get('content-length'), '12')
          assert.equal(rHead.headers.get('etag'), expectedEtag)

          // 304 Not Modified (use node:http directly to avoid undici fetch auto-adding Cache-Control: no-cache)
          const r304 = await rawGet(`${server.url}/`, { 'If-None-Match': expectedEtag })
          assert.equal(r304.status, 304)
          assert.equal(r304.body.length, 0)
          assert.equal(r304.headers.etag, expectedEtag)
          assert.equal(r304.headers['x-powered-by'], 'microdose')

          // Dynamic :param + URL decoding + trailing slash + query
          const rUser = await fetch(`${server.url}/users/john%20doe/?fields=name,role`)
          assert.equal(rUser.status, 200)
          assert.deepStrictEqual(await rUser.json(), { id: 'john doe', fields: 'name,role' })

          // POST JSON
          const rPost = await fetch(`${server.url}/echo`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ msg: 'ping' }),
          })
          assert.equal(rPost.status, 201)
          assert.deepStrictEqual(await rPost.json(), { received: 'ping' })
          assert.match(rPost.headers.get('etag') ?? '', /^W\/"[0-9a-f]+-.{27}"$/)

          // Mixed segment route MUST beat sibling :param route on BOTH Bun and Node!
          const rMixed = await fetch(`${server.url}/files/doc-99.pdf`)
          assert.equal(rMixed.status, 200)
          assert.equal(await rMixed.text(), 'doc:99')

          const rFileParam = await fetch(`${server.url}/files/readme.txt`)
          assert.equal(rFileParam.status, 200)
          assert.equal(await rFileParam.text(), 'file:readme.txt')

          // Conflicting :param names at same depth
          assert.deepStrictEqual(await (await fetch(`${server.url}/accounts/7/profile`)).json(), {
            route: 'profile',
            params: { id: '7' },
          })
          assert.deepStrictEqual(await (await fetch(`${server.url}/accounts/7/settings`)).json(), {
            route: 'settings',
            params: { accountId: '7' },
          })

          // Lazy Web Request body works on BOTH Node and Bun
          const rWebReq = await fetch(`${server.url}/echo-web-request`, {
            method: 'POST',
            body: 'streamed-body',
          })
          assert.equal(rWebReq.status, 200)
          assert.deepStrictEqual(await rWebReq.json(), { body: 'streamed-body' })

          // Large chunked POST body (200KB)
          const bigBody = 'x'.repeat(200_000)
          const chunkedRes = await new Promise<{ status: number; body: string }>(
            (resolve, reject) => {
              const req = httpRequest(
                `${server.url}/chunked`,
                { method: 'POST', headers: { 'Transfer-Encoding': 'chunked' } },
                (res) => {
                  const chunks: Buffer[] = []
                  res.on('data', (c: Buffer) => chunks.push(c))
                  res.on('end', () =>
                    resolve({
                      status: res.statusCode ?? 0,
                      body: Buffer.concat(chunks).toString('utf8'),
                    }),
                  )
                },
              )
              req.on('error', reject)
              for (let i = 0; i < bigBody.length; i += 16384) {
                req.write(bigBody.slice(i, i + 16384))
              }
              req.end()
            },
          )
          assert.equal(chunkedRes.status, 200)
          assert.deepStrictEqual(JSON.parse(chunkedRes.body), { bytes: 200_000 })

          // ctx.json(undefined) returns "null" (not 400); ctx.send(fn) returns "null" (not 500)
          const rUndef = await fetch(`${server.url}/json-undef`)
          assert.equal(rUndef.status, 200)
          assert.equal(await rUndef.text(), 'null')

          const rFn = await fetch(`${server.url}/send-fn`)
          assert.equal(rFn.status, 200)
          assert.equal(await rFn.text(), 'null')

          // ctx.format() throwing must NOT leak application/json Content-Type
          const rFmtErr = await fetch(`${server.url}/format-throw`, {
            headers: { Accept: 'application/json' },
          })
          assert.equal(rFmtErr.status, 400)
          assert.equal(rFmtErr.headers.get('content-type'), 'text/plain; charset=utf-8')
          assert.equal(await rFmtErr.text(), 'bad format handler')

          // Handler throwing after setting headers must NOT leak them on default 500
          const rDirty = await fetch(`${server.url}/dirty-throw`)
          assert.equal(rDirty.status, 500)
          assert.equal(rDirty.headers.get('content-type'), 'text/plain; charset=utf-8')
          assert.equal(rDirty.headers.get('x-leak'), null)
          assert.equal(rDirty.headers.get('set-cookie'), null)

          // payload.headers Map mixed-case + array Set-Cookie + 304 retention
          const rMap = await fetch(`${server.url}/map-headers`)
          assert.equal(rMap.status, 200)
          assert.equal(rMap.headers.get('etag'), '"map-etag"')
          assert.deepStrictEqual(rMap.headers.getSetCookie(), ['c1=one', 'c2=two'])

          const rMap304 = await rawGet(`${server.url}/map-headers`, {
            'If-None-Match': '"map-etag"',
          })
          assert.equal(rMap304.status, 304)
          assert.equal(rMap304.headers.etag, '"map-etag"')
          assert.equal(rMap304.headers['cache-control'], 'public, max-age=30')

          // RFC 9112 absolute-form HTTP/1.1 request target
          const absRaw = await new Promise<string>((resolve, reject) => {
            const sock = createConnection(server.port, '127.0.0.1', () => {
              sock.write(
                `GET http://127.0.0.1:${server.port}/users/77?fields=id HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
              )
            })
            let data = ''
            sock.on('data', (d) => {
              data += d.toString()
            })
            sock.on('end', () => resolve(data))
            sock.on('error', reject)
          })
          assert.ok(absRaw.startsWith('HTTP/1.1 200'))
          assert.deepStrictEqual(JSON.parse(absRaw.split('\r\n\r\n')[1] ?? '{}'), {
            id: '77',
            fields: 'id',
          })

          // Raw Web Response
          const rRaw = await fetch(`${server.url}/raw`)
          assert.equal(rRaw.status, 200)
          assert.equal(await rRaw.text(), 'raw-body')
          assert.match(rRaw.headers.get('etag') ?? '', /^W\/"[0-9a-f]+-.{27}"$/)

          // 405 Method Not Allowed + Allow header
          const r405 = await fetch(`${server.url}/users/42`, { method: 'DELETE' })
          assert.equal(r405.status, 405)
          assert.equal(r405.headers.get('allow'), 'GET, HEAD')

          // 404 Not Found
          const r404 = await fetch(`${server.url}/does-not-exist`)
          assert.equal(r404.status, 404)

          // HttpError 418
          const r418 = await fetch(`${server.url}/boom`)
          assert.equal(r418.status, 418)
          assert.equal(await r418.text(), "I'm a Teapot")
        } finally {
          await server.close()
        }
      })
    })
  }
})
