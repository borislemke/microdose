import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { getAmbientTraceProvider, setAmbientTraceProvider } from '../src/ambient_trace.js'
import {
  type FetchLike,
  ServiceClientError,
  type StandardSchemaV1,
  createClient,
  defineContract,
  route,
} from '../src/client_entry.js'
import { type ContextOf, Handle, Router, createApp, problemErrorHandler } from '../src/index.js'

function passthrough<T>(): StandardSchemaV1<T, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value) => ({ value: value as T }),
    },
  }
}

const strictItemSchema: StandardSchemaV1<{ id: string; total: number }> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate(value) {
      const rec = value as Record<string, unknown>
      if (typeof rec?.id !== 'string' || typeof rec?.total !== 'number') {
        return { issues: [{ path: ['total'], message: 'total must be a number' }] }
      }
      return { value: { id: rec.id, total: rec.total } }
    },
  },
}

const itemsContract = defineContract('/v1/items', {
  list: route.get('/', {
    query: passthrough<{ tag?: string[]; page?: number } | undefined>(),
    response: passthrough<{ items: string[]; query: Record<string, string | string[]> }>(),
  }),
  get: route.get('/:id', {
    params: passthrough<{ id: string }>(),
    response: strictItemSchema,
  }),
  create: route.post('/', {
    body: passthrough<{ name: string }>(),
    response: passthrough<{
      id: string
      name: string
      traceparent: string | null
      tracestate: string | null
      requestId: string | null
      auth: string | null
    }>(),
    status: 201,
  }),
  createIdempotent: route.post('/idempotent', {
    body: passthrough<{ name: string }>(),
    response: passthrough<{ ok: boolean }>(),
    idempotent: true,
  }),
  remove: route.delete('/:id', {
    params: passthrough<{ id: string }>(),
    status: 204,
  }),
})

describe('Phase 2 — Typed RPC Client (microdose/client)', () => {
  it('guarantees zero node:* imports and zero Buffer references across microdose/client module graph', () => {
    const thisFile = fileURLToPath(import.meta.url)
    const ext = thisFile.endsWith('.js') ? '.js' : '.ts'
    const srcDir = resolve(dirname(thisFile), '..', 'src')
    const visited = new Set<string>()
    const queue = [join(srcDir, `client_entry${ext}`)]
    const importRegex = /(?:from|import)\s+['"]([^'"]+)['"]/g

    while (queue.length > 0) {
      const current = queue.pop()
      if (!current || visited.has(current)) continue
      visited.add(current)

      const content = readFileSync(current, 'utf8')
      assert.ok(
        !/\bBuffer\b/.test(content),
        `Browser/edge client module ${current} must not reference Node Buffer`,
      )

      // Strip `import type` statements (erased at emit time) before checking runtime imports
      const runtimeOnly = content.replace(/^\s*import\s+type\b[\s\S]*?['"][^'"]+['"]\s*$/gm, '')
      for (const match of runtimeOnly.matchAll(importRegex)) {
        const spec = match[1]
        if (!spec) continue
        assert.ok(
          !spec.startsWith('node:'),
          `Browser/edge client module ${current} must not import "${spec}"`,
        )
        if (spec.startsWith('.')) {
          const nextPath = resolve(dirname(current), spec.replace(/\.js$/, ext))
          queue.push(nextPath)
        }
      }
    }

    assert.ok(visited.size >= 5, `expected to inspect >= 5 client modules, saw ${visited.size}`)
  })

  it('performs end-to-end typed RPC calls with param encoding, query arrays, dynamic headers, and ambient traceparent propagation', async () => {
    @Router(itemsContract)
    class ItemsRouter {
      @Handle(itemsContract.list)
      list(ctx: ContextOf<typeof itemsContract.list>) {
        return { items: ['a', 'b'], query: ctx.query as Record<string, string | string[]> }
      }

      @Handle(itemsContract.get)
      get(ctx: ContextOf<typeof itemsContract.get>) {
        return { id: ctx.params.id, total: 99 }
      }

      @Handle(itemsContract.create)
      create(ctx: ContextOf<typeof itemsContract.create>) {
        return {
          id: 'item-1',
          name: ctx.body.name,
          traceparent: ctx.get('traceparent'),
          tracestate: ctx.get('tracestate'),
          requestId: ctx.get('x-request-id'),
          auth: ctx.get('authorization'),
        }
      }

      @Handle(itemsContract.remove)
      remove() {
        return undefined
      }
    }

    const app = createApp(ItemsRouter, { onError: problemErrorHandler() })
    const localFetch: FetchLike = (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init)
      return Promise.resolve(app.fetch(req))
    }

    const client = createClient(itemsContract, {
      baseUrl: 'http://items.internal/',
      fetch: localFetch,
      headers: async () => ({ authorization: 'Bearer tok-1' }),
      validateResponse: true,
    })

    const listed = await client.list({ query: { tag: ['gold', 'silver'], page: 2 } })
    assert.deepStrictEqual(listed, {
      items: ['a', 'b'],
      query: { tag: ['gold', 'silver'], page: '2' },
    })

    const fetched = await client.get({ params: { id: 'sku/with space' } })
    assert.deepStrictEqual(fetched, { id: 'sku/with space', total: 99 })

    // Register ambient trace context and verify automatic child-span W3C traceparent forwarding
    const parentTraceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const parentSpanId = '00f067aa0ba902b7'
    const previousProvider = getAmbientTraceProvider()
    setAmbientTraceProvider(() => ({
      traceId: parentTraceId,
      spanId: parentSpanId,
      traceFlags: '01',
      traceparent: `00-${parentTraceId}-${parentSpanId}-01`,
      tracestate: 'vendor=1',
      requestId: 'req-abc-123',
    }))

    try {
      const created = await client.create({ body: { name: 'Signet' } })
      assert.equal(created.name, 'Signet')
      assert.equal(created.auth, 'Bearer tok-1')
      assert.equal(created.tracestate, 'vendor=1')
      assert.equal(created.requestId, 'req-abc-123')
      assert.ok(created.traceparent?.startsWith(`00-${parentTraceId}-`))
      assert.ok(created.traceparent?.endsWith('-01'))
      const childSpan = created.traceparent?.split('-')[2]
      assert.equal(childSpan?.length, 16)
      assert.notEqual(childSpan, parentSpanId, 'downstream RPC must mint a fresh child span ID')
    } finally {
      setAmbientTraceProvider(previousProvider)
    }

    const removed = await client.remove({ params: { id: '1' } })
    assert.equal(removed, undefined)
  })

  it('retries safe/idempotent requests on 503/429 (honoring Retry-After) and refuses to retry unsafe POST without Idempotency-Key', async () => {
    let getCalls = 0
    let postCalls = 0
    let idempotentPostCalls = 0

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = init?.method ?? 'GET'
      if (url.endsWith('/v1/items/retry-me') && method === 'GET') {
        getCalls++
        if (getCalls === 1) {
          return new Response('busy', { status: 429, headers: { 'retry-after': '0' } })
        }
        if (getCalls === 2) {
          return new Response('unavailable', { status: 503 })
        }
        return Response.json({ id: 'retry-me', total: 10 })
      }
      if (url.endsWith('/v1/items') && method === 'POST') {
        postCalls++
        return new Response(
          JSON.stringify({
            type: 'about:blank',
            title: 'Service Unavailable',
            status: 503,
            detail: 'downstream down',
          }),
          { status: 503, headers: { 'content-type': 'application/problem+json' } },
        )
      }
      if (url.endsWith('/v1/items/idempotent') && method === 'POST') {
        idempotentPostCalls++
        if (idempotentPostCalls === 1) {
          return new Response('try again', { status: 503 })
        }
        return Response.json({ ok: true })
      }
      return new Response('not found', { status: 404 })
    }

    const client = createClient(itemsContract, {
      baseUrl: 'http://mock.local',
      fetch: mockFetch,
      retries: { maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 20 },
    })

    // Safe GET retries twice and succeeds on 3rd attempt
    const ok = await client.get({ params: { id: 'retry-me' } })
    assert.deepStrictEqual(ok, { id: 'retry-me', total: 10 })
    assert.equal(getCalls, 3)

    // Unsafe POST does NOT retry and decodes RFC 9457 ServiceClientError
    await assert.rejects(
      () => client.create({ body: { name: 'NoRetry' } }),
      (err: unknown) => {
        assert.ok(err instanceof ServiceClientError)
        assert.equal(err.status, 503)
        assert.equal(err.problem?.detail, 'downstream down')
        return true
      },
    )
    assert.equal(postCalls, 1)

    // POST with Idempotency-Key header IS retried
    postCalls = 0
    await assert.rejects(() =>
      client.create({ body: { name: 'WithKey' } }, { headers: { 'Idempotency-Key': 'key-1' } }),
    )
    assert.equal(postCalls, 3)

    // Operation marked idempotent: true IS retried
    const idemRes = await client.createIdempotent({ body: { name: 'Safe' } })
    assert.deepStrictEqual(idemRes, { ok: true })
    assert.equal(idempotentPostCalls, 2)
  })

  it('enforces client timeoutMs and validateResponse schema checks', async () => {
    const slowFetch: FetchLike = (_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason ?? new Error('aborted')),
        )
      })
    }

    const slowClient = createClient(itemsContract, {
      baseUrl: 'http://slow.local',
      fetch: slowFetch,
      timeoutMs: 30,
    })

    await assert.rejects(() => slowClient.get({ params: { id: '1' } }))

    const badSchemaClient = createClient(itemsContract, {
      baseUrl: 'http://bad.local',
      fetch: async () => Response.json({ id: '1', total: 'wrong-type' }),
      validateResponse: true,
    })

    await assert.rejects(
      () => badSchemaClient.get({ params: { id: '1' } }),
      (err: unknown) =>
        err instanceof ServiceClientError && err.message.includes('total must be a number'),
    )
  })

  it('retries network throws, parses HTTP-date Retry-After, decodes non-problem errors, and preserves empty 200 text/plain', async () => {
    const textContract = defineContract('/v1/misc', {
      emptyText: route.get('/empty', {
        response: {
          '~standard': {
            version: 1,
            vendor: 'test',
            validate: (v) =>
              typeof v === 'string' ? { value: v } : { issues: [{ message: 'expected string' }] },
          },
        } as StandardSchemaV1<string>,
      }),
      flaky: route.get('/flaky', { response: passthrough<{ recovered: boolean }>() }),
      plainErr: route.get('/plain-err'),
      jsonErr: route.get('/json-err'),
    })

    let flakyAttempts = 0
    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/empty')) {
        return new Response('', {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8', 'content-length': '0' },
        })
      }
      if (url.endsWith('/flaky')) {
        flakyAttempts++
        if (flakyAttempts === 1) {
          throw new TypeError('socket hang up')
        }
        if (flakyAttempts === 2) {
          // HTTP-date Retry-After in the past -> 0ms delay
          return new Response('busy', {
            status: 429,
            headers: { 'retry-after': new Date(Date.now() - 1_000).toUTCString() },
          })
        }
        return Response.json({ recovered: true })
      }
      if (url.endsWith('/plain-err')) {
        return new Response('plain error text', {
          status: 502,
          headers: { 'content-type': 'text/plain' },
        })
      }
      return Response.json({ error: 'custom json error' }, { status: 400 })
    }

    const client = createClient(textContract, {
      baseUrl: 'http://mock.local///',
      fetch: mockFetch,
      validateResponse: true,
      retries: { maxAttempts: 3, baseDelayMs: 2, maxDelayMs: 10 },
    })

    // Empty 200 text/plain returns "" (not undefined) and passes string response validation
    const empty = await client.emptyText()
    assert.equal(empty, '')

    // Recovers from network TypeError + HTTP-date Retry-After 429
    const recovered = await client.flaky()
    assert.deepStrictEqual(recovered, { recovered: true })
    assert.equal(flakyAttempts, 3)

    // Non-JSON text/plain error body preserved as ServiceClientError.message
    const noRetryClient = createClient(textContract, {
      baseUrl: 'http://mock.local',
      fetch: mockFetch,
      retries: false,
    })
    await assert.rejects(
      () => noRetryClient.plainErr(),
      (err: unknown) =>
        err instanceof ServiceClientError &&
        err.status === 502 &&
        err.message === 'plain error text',
    )

    // Non-problem JSON error extracts `error` message field
    await assert.rejects(
      () => noRetryClient.jsonErr(),
      (err: unknown) =>
        err instanceof ServiceClientError &&
        err.status === 400 &&
        err.message === 'custom json error',
    )

    // Caller AbortSignal cancels backoff sleep immediately
    const ac = new AbortController()
    let sleepCalls = 0
    const slowBackoffClient = createClient(textContract, {
      baseUrl: 'http://mock.local',
      fetch: async () => {
        sleepCalls++
        setTimeout(() => ac.abort(new Error('caller cancelled')), 10)
        return new Response('retry later', { status: 503, headers: { 'retry-after': '10' } })
      },
      retries: { maxAttempts: 3, baseDelayMs: 5_000, maxDelayMs: 10_000 },
    })
    const t0 = Date.now()
    await assert.rejects(() => slowBackoffClient.flaky(undefined, { signal: ac.signal }))
    assert.ok(Date.now() - t0 < 500, 'caller abort must interrupt retry backoff sleep')
    assert.equal(sleepCalls, 1)
  })
})
