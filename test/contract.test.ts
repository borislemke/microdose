import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  type ContextOf,
  Handle,
  Router,
  type StandardJSONSchemaV1,
  type StandardSchemaV1,
  createApp,
  defineContract,
  hasStandardJsonSchema,
  isContract,
  isContractOperation,
  isProblemDetails,
  isStandardSchema,
  problemErrorHandler,
  route,
  toJsonSchema,
} from '../src/index.js'

function makeSchema<Input, Output = Input>(
  validate: (
    val: unknown,
  ) => { value: Output } | { issues: Array<{ message: string; path?: PropertyKey[] }> },
  jsonSchema?: { input: Record<string, unknown>; output?: Record<string, unknown> },
): StandardSchemaV1<Input, Output> & Partial<StandardJSONSchemaV1<Input, Output>> {
  const std: Record<string, unknown> = {
    version: 1,
    vendor: 'test-schema',
    validate,
  }
  if (jsonSchema) {
    std.jsonSchema = {
      input: () => jsonSchema.input,
      output: () => jsonSchema.output ?? jsonSchema.input,
    }
  }
  return { '~standard': std } as unknown as StandardSchemaV1<Input, Output> &
    Partial<StandardJSONSchemaV1<Input, Output>>
}

const idParamsSchema = makeSchema<{ id: string }, { id: number }>((val) => {
  const rec = val as Record<string, unknown>
  const parsed = Number(rec?.id)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return { issues: [{ path: ['id'], message: 'id must be a positive integer' }] }
  }
  return { value: { id: parsed } }
})

const listQuerySchema = makeSchema<{ limit?: string }, { limit: number }>((val) => {
  const rec = (val ?? {}) as Record<string, unknown>
  const raw = rec.limit === undefined ? 10 : Number(rec.limit)
  if (!Number.isInteger(raw) || raw < 1 || raw > 100) {
    return { issues: [{ path: ['limit'], message: 'limit must be between 1 and 100' }] }
  }
  return { value: { limit: raw } }
})

const authHeaderSchema = makeSchema<{ 'x-tenant': string }>((val) => {
  const rec = (val ?? {}) as Record<string, unknown>
  if (typeof rec['x-tenant'] !== 'string' || rec['x-tenant'].length === 0) {
    return { issues: [{ path: ['x-tenant'], message: 'x-tenant header is required' }] }
  }
  return { value: { 'x-tenant': rec['x-tenant'] } }
})

const createOrderBodySchema = makeSchema<{ sku: string; qty: number }>((val) => {
  if (typeof val !== 'object' || val === null) {
    return { issues: [{ message: 'body must be an object' }] }
  }
  const rec = val as Record<string, unknown>
  const issues: Array<{ path: PropertyKey[]; message: string }> = []
  if (typeof rec.sku !== 'string' || rec.sku.length < 2) {
    issues.push({ path: ['sku'], message: 'sku must be at least 2 chars' })
  }
  if (typeof rec.qty !== 'number' || !Number.isInteger(rec.qty) || rec.qty <= 0) {
    issues.push({ path: ['qty'], message: 'qty must be a positive integer' })
  }
  if (issues.length > 0) return { issues }
  return { value: { sku: rec.sku as string, qty: rec.qty as number } }
})

const orderResponseSchema = makeSchema<{ id: number; sku: string; qty: number; tenant?: string }>(
  (val) => {
    const rec = val as Record<string, unknown>
    if (
      typeof rec?.id !== 'number' ||
      typeof rec?.sku !== 'string' ||
      typeof rec?.qty !== 'number'
    ) {
      return { issues: [{ path: ['id'], message: 'invalid order response' }] }
    }
    return {
      value: {
        id: rec.id,
        sku: rec.sku,
        qty: rec.qty,
        ...(typeof rec.tenant === 'string' ? { tenant: rec.tenant } : {}),
      },
    }
  },
)

const ordersContract = defineContract('/v1/orders', {
  list: route.get('/', {
    query: listQuerySchema,
    response: makeSchema<{ items: Array<{ id: number }>; limit: number }>((v) => ({
      value: v as { items: Array<{ id: number }>; limit: number },
    })),
  }),
  get: route.get('/:id', {
    params: idParamsSchema,
    response: orderResponseSchema,
  }),
  create: route.post('/', {
    headers: authHeaderSchema,
    body: createOrderBodySchema,
    response: orderResponseSchema,
    status: 201,
  }),
  remove: route.delete('/:id', {
    params: idParamsSchema,
    status: 204,
  }),
  brokenResponse: route.get('/broken/:id', {
    params: idParamsSchema,
    response: orderResponseSchema,
  }),
})

@Router(ordersContract)
class OrdersController {
  @Handle(ordersContract.list)
  list(ctx: ContextOf<typeof ordersContract.list>) {
    return { items: [{ id: 1 }], limit: ctx.query.limit }
  }

  @Handle(ordersContract.get)
  get(ctx: ContextOf<typeof ordersContract.get>) {
    return { id: ctx.params.id, sku: 'RING-01', qty: 1 }
  }

  @Handle(ordersContract.create, { validateResponse: true })
  create(ctx: ContextOf<typeof ordersContract.create>) {
    return {
      id: 42,
      sku: ctx.body.sku,
      qty: ctx.body.qty,
      tenant: ctx.headers['x-tenant'],
    }
  }

  @Handle(ordersContract.remove)
  remove(_ctx: ContextOf<typeof ordersContract.remove>) {
    return undefined
  }

  @Handle(ordersContract.brokenResponse, { validateResponse: true })
  broken(_ctx: ContextOf<typeof ordersContract.brokenResponse>) {
    return { id: 'not-a-number', sku: 'X', qty: 1 } as unknown as {
      id: number
      sku: string
      qty: number
    }
  }
}

describe('Phase 2 — Standard Schema Contracts & @Handle(op)', () => {
  it('validates schema helper guards and contract metadata invariants', () => {
    assert.equal(isStandardSchema(idParamsSchema), true)
    assert.equal(isStandardSchema({}), false)
    assert.equal(hasStandardJsonSchema(idParamsSchema), false)

    const withJson = makeSchema<string>((v) => ({ value: String(v) }), {
      input: { type: 'string' },
    })
    assert.equal(hasStandardJsonSchema(withJson), true)
    assert.deepStrictEqual(toJsonSchema(withJson, 'input'), { type: 'string' })

    assert.equal(isContract(ordersContract), true)
    assert.equal(isContract({}), false)
    assert.equal(isContractOperation(ordersContract.get), true)
    assert.equal(ordersContract.prefix, '/v1/orders')
    assert.equal(ordersContract.get.fullPath, '/v1/orders/:id')
    assert.equal(ordersContract.get.name, 'get')

    assert.throws(() => defineContract('/bad', { prefix: route.get('/') }), /reserved/)
    assert.throws(
      () => defineContract('/bad', { bad: {} as unknown as typeof ordersContract.get }),
      TypeError,
    )
  })

  it('validates params, query, headers, body, sets contract status, and emits 422 RFC 9457 with all issues', async () => {
    const app = createApp(OrdersController, { onError: problemErrorHandler() })

    // Coerced query default
    const rList = await app.fetch(new Request('http://localhost/v1/orders'))
    assert.equal(rList.status, 200)
    assert.deepStrictEqual(await rList.json(), { items: [{ id: 1 }], limit: 10 })

    // Coerced path param
    const rGet = await app.fetch(new Request('http://localhost/v1/orders/7'))
    assert.equal(rGet.status, 200)
    assert.deepStrictEqual(await rGet.json(), { id: 7, sku: 'RING-01', qty: 1 })

    // Invalid path param -> 422 RFC 9457
    const rBadParam = await app.fetch(new Request('http://localhost/v1/orders/abc'))
    assert.equal(rBadParam.status, 422)
    const pBadParam = await rBadParam.json()
    assert.ok(isProblemDetails(pBadParam))
    assert.equal(pBadParam.code, 'VALIDATION_ERROR')
    assert.deepStrictEqual(pBadParam.issues, [
      { path: ['params', 'id'], message: 'id must be a positive integer' },
    ])

    // Valid POST with header + body -> 201 Created
    const rCreate = await app.fetch(
      new Request('http://localhost/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-tenant': 'acme' },
        body: JSON.stringify({ sku: 'GRILLZ-99', qty: 2 }),
      }),
    )
    assert.equal(rCreate.status, 201)
    assert.deepStrictEqual(await rCreate.json(), {
      id: 42,
      sku: 'GRILLZ-99',
      qty: 2,
      tenant: 'acme',
    })

    // Multiple failures across headers + body collected together in single 422 response
    const rMultiFail = await app.fetch(
      new Request('http://localhost/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sku: 'A', qty: -5 }),
      }),
    )
    assert.equal(rMultiFail.status, 422)
    const multiBody = await rMultiFail.json()
    assert.ok(isProblemDetails(multiBody))
    assert.equal(multiBody.issues?.length, 3)

    // Malformed JSON -> 400 Bad Request
    const rMalformed = await app.fetch(
      new Request('http://localhost/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-tenant': 'acme' },
        body: '{invalid-json',
      }),
    )
    assert.equal(rMalformed.status, 400)

    // 204 No Content delete
    const rDelete = await app.fetch(
      new Request('http://localhost/v1/orders/7', { method: 'DELETE' }),
    )
    assert.equal(rDelete.status, 204)
    assert.equal(await rDelete.text(), '')

    // validateResponse: true catches server contract drift as 500
    const rDrift = await app.fetch(new Request('http://localhost/v1/orders/broken/7'))
    assert.equal(rDrift.status, 500)
    const driftBody = (await rDrift.json()) as Record<string, unknown>
    assert.equal(driftBody.code, 'RESPONSE_VALIDATION_ERROR')
  })

  it('preserves 413 Payload Too Large when body exceeds maxBodyBytes in @Handle routes', async () => {
    const app = createApp(OrdersController, {
      maxBodyBytes: 32,
      onError: problemErrorHandler(),
    })

    const rLarge = await app.fetch(
      new Request('http://localhost/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-tenant': 'acme' },
        body: JSON.stringify({ sku: 'X'.repeat(100), qty: 1 }),
      }),
    )
    assert.equal(rLarge.status, 413)
  })

  it('supports optional empty body schemas, nested parent prefixes, and strict validateResponse on Payload and Web Response', async () => {
    const optionalBodySchema = makeSchema<{ note?: string } | undefined>((val) => {
      if (val === undefined) return { value: undefined }
      if (typeof val !== 'object' || val === null) {
        return { issues: [{ message: 'expected object or undefined' }] }
      }
      const rec = val as Record<string, unknown>
      return { value: typeof rec.note === 'string' ? { note: rec.note } : {} }
    })

    const strictCleanOrder = makeSchema<{ id: number }>((val) => {
      const rec = val as Record<string, unknown>
      if (typeof rec?.id !== 'number') {
        return { issues: [{ path: ['id'], message: 'id must be number' }] }
      }
      // Deliberately strips unknown properties (e.g. secret fields)
      return { value: { id: rec.id } }
    })

    const edgeContract = defineContract('/edge', {
      optionalPost: route.post('/optional', {
        body: optionalBodySchema,
        response: makeSchema<{ got: { note?: string } | null }>((v) => ({
          value: v as { got: { note?: string } | null },
        })),
      }),
      stripPayload: route.get('/strip-payload', { response: strictCleanOrder }),
      badTextPayload: route.get('/bad-text', { response: strictCleanOrder }),
      stripWebRes: route.get('/strip-web', { response: strictCleanOrder }),
      badWebRes: route.get('/bad-web', { response: strictCleanOrder }),
    })

    @Router(edgeContract)
    class EdgeChildRouter {
      @Handle(edgeContract.optionalPost)
      optionalPost(ctx: ContextOf<typeof edgeContract.optionalPost>) {
        return { got: ctx.body ?? null }
      }

      @Handle(edgeContract.stripPayload, { validateResponse: true })
      stripPayload(ctx: ContextOf<typeof edgeContract.stripPayload>) {
        return ctx.json({ id: 7, secretHash: 'do-not-leak' })
      }

      @Handle(edgeContract.badTextPayload, { validateResponse: true })
      badTextPayload(ctx: ContextOf<typeof edgeContract.badTextPayload>) {
        return ctx.text('not json')
      }

      @Handle(edgeContract.stripWebRes, { validateResponse: true })
      stripWebRes() {
        return Response.json({ id: 9, secretHash: 'do-not-leak' })
      }

      @Handle(edgeContract.badWebRes, { validateResponse: true })
      badWebRes() {
        return Response.json({ id: 'invalid' })
      }
    }

    @Router('/mounted', [EdgeChildRouter])
    class ParentRouter {}

    const app = createApp(ParentRouter, { onError: problemErrorHandler() })

    // Empty body succeeds when schema permits undefined
    const rOptEmpty = await app.fetch(
      new Request('http://localhost/mounted/edge/optional', { method: 'POST' }),
    )
    assert.equal(rOptEmpty.status, 200)
    assert.deepStrictEqual(await rOptEmpty.json(), { got: null })

    // JSON body still parses and validates when provided
    const rOptJson = await app.fetch(
      new Request('http://localhost/mounted/edge/optional', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ note: 'hi' }),
      }),
    )
    assert.equal(rOptJson.status, 200)
    assert.deepStrictEqual(await rOptJson.json(), { got: { note: 'hi' } })

    // Payload with validateResponse: true re-serializes stripped/validated output
    const rStrip = await app.fetch(new Request('http://localhost/mounted/edge/strip-payload'))
    assert.equal(rStrip.status, 200)
    assert.deepStrictEqual(await rStrip.json(), { id: 7 })

    // Non-JSON Payload violating object response schema fails with 500 RESPONSE_VALIDATION_ERROR
    const rBadText = await app.fetch(new Request('http://localhost/mounted/edge/bad-text'))
    assert.equal(rBadText.status, 500)
    const badTextJson = (await rBadText.json()) as Record<string, unknown>
    assert.equal(badTextJson.code, 'RESPONSE_VALIDATION_ERROR')

    // Web Response with validateResponse: true strips extra fields and catches drift
    const rStripWeb = await app.fetch(new Request('http://localhost/mounted/edge/strip-web'))
    assert.equal(rStripWeb.status, 200)
    assert.deepStrictEqual(await rStripWeb.json(), { id: 9 })

    const rBadWeb = await app.fetch(new Request('http://localhost/mounted/edge/bad-web'))
    assert.equal(rBadWeb.status, 500)
    const badWebJson = (await rBadWeb.json()) as Record<string, unknown>
    assert.equal(badWebJson.code, 'RESPONSE_VALIDATION_ERROR')
  })
})
