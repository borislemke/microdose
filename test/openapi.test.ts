import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  type StandardJSONSchemaV1,
  type StandardSchemaV1,
  defineContract,
  route,
} from '../src/client_entry.js'
import { generateOpenApi } from '../src/openapi_entry.js'

function jsonSchemaFixture<T>(
  inputSchema: Record<string, unknown>,
  outputSchema: Record<string, unknown> = inputSchema,
): StandardSchemaV1<T, T> & StandardJSONSchemaV1<T, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'fixture',
      validate: (value) => ({ value: value as T }),
      jsonSchema: {
        input: () => ({ $schema: 'https://json-schema.org/draft/2020-12/schema', ...inputSchema }),
        output: () => ({
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          ...outputSchema,
        }),
      },
    },
  }
}

describe('Phase 2 — OpenAPI 3.1.0 Generator (microdose/openapi)', () => {
  it('contains zero node:* imports across openapi_entry.ts graph', () => {
    const thisFile = fileURLToPath(import.meta.url)
    const ext = thisFile.endsWith('.js') ? '.js' : '.ts'
    const srcDir = resolve(dirname(thisFile), '..', 'src')
    const visited = new Set<string>()
    const queue = [join(srcDir, `openapi_entry${ext}`)]
    const importRegex = /(?:from|import)\s+['"]([^'"]+)['"]/g

    while (queue.length > 0) {
      const current = queue.pop()
      if (!current || visited.has(current)) continue
      visited.add(current)

      const content = readFileSync(current, 'utf8')
      const runtimeOnly = content.replace(/^\s*import\s+type\b[\s\S]*?['"][^'"]+['"]\s*$/gm, '')
      for (const match of runtimeOnly.matchAll(importRegex)) {
        const spec = match[1]
        if (!spec) continue
        assert.ok(!spec.startsWith('node:'), `OpenAPI module ${current} must not import "${spec}"`)
        if (spec.startsWith('.')) {
          queue.push(resolve(dirname(current), spec.replace(/\.js$/, ext)))
        }
      }
    }
  })

  it('generates valid OpenAPI 3.1.0 paths, parameters, requestBody, responses, and RFC 9457 default error', () => {
    const plainValidatorOnly: StandardSchemaV1<{ note: string }> = {
      '~standard': {
        version: 1,
        vendor: 'minimal',
        validate: (v) => ({ value: v as { note: string } }),
      },
    }

    const ordersContract = defineContract('/v1/orders', {
      getOrder: route.get('/:id', {
        summary: 'Fetch an order',
        description: 'Returns a single order by ID.',
        tags: ['orders'],
        params: jsonSchemaFixture<{ id: string }>({
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        }),
        query: jsonSchemaFixture<{ expand?: string }>({
          type: 'object',
          properties: { expand: { type: 'string' } },
        }),
        headers: jsonSchemaFixture<{ 'x-tenant': string }>({
          type: 'object',
          required: ['x-tenant'],
          properties: { 'x-tenant': { type: 'string' } },
        }),
        response: jsonSchemaFixture<{ id: string; total: number }>({
          type: 'object',
          required: ['id', 'total'],
          properties: { id: { type: 'string' }, total: { type: 'integer' } },
        }),
      }),
      createOrder: route.post('/', {
        summary: 'Create order',
        status: 201,
        body: plainValidatorOnly,
        response: jsonSchemaFixture<{ id: string }>({
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        }),
      }),
      deleteOrder: route.delete('/:id', {
        status: 204,
        deprecated: true,
      }),
    })

    const doc = generateOpenApi([ordersContract], {
      title: 'Orders Service',
      version: '1.0.0',
      description: 'Internal orders API',
      servers: [{ url: 'https://orders.internal' }],
    })

    assert.equal(doc.openapi, '3.1.0')
    assert.equal(doc.info.title, 'Orders Service')
    assert.equal(doc.info.version, '1.0.0')
    assert.equal(doc.servers?.[0]?.url, 'https://orders.internal')

    const itemPath = doc.paths['/v1/orders/{id}']
    assert.ok(itemPath, 'expected /v1/orders/{id} path')
    const getOp = itemPath.get as Record<string, unknown>
    assert.equal(getOp.operationId, 'getOrder')
    assert.equal(getOp.summary, 'Fetch an order')
    assert.deepStrictEqual(getOp.tags, ['orders'])

    const params = getOp.parameters as Array<Record<string, unknown>>
    assert.equal(params.length, 3)
    assert.deepStrictEqual(params[0], {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    })
    assert.deepStrictEqual(params[1], {
      name: 'expand',
      in: 'query',
      required: false,
      schema: { type: 'string' },
    })
    assert.deepStrictEqual(params[2], {
      name: 'x-tenant',
      in: 'header',
      required: true,
      schema: { type: 'string' },
    })

    const getResponses = getOp.responses as Record<string, Record<string, unknown>>
    const ok200 = getResponses['200']?.content as Record<string, Record<string, unknown>>
    assert.equal('$schema' in (ok200['application/json']?.schema as Record<string, unknown>), false)
    assert.ok(getResponses.default?.content)
    assert.ok(
      'application/problem+json' in (getResponses.default?.content as Record<string, unknown>),
    )

    // Fallback {} schema when body lacks StandardJSONSchemaV1
    const createOp = doc.paths['/v1/orders']?.post as Record<string, unknown>
    assert.deepStrictEqual(createOp.requestBody, {
      required: true,
      content: { 'application/json': { schema: {} } },
    })
    assert.ok('201' in (createOp.responses as Record<string, unknown>))

    // 204 response omits content and keeps deprecated: true
    const delOp = itemPath.delete as Record<string, unknown>
    assert.equal(delOp.deprecated, true)
    assert.deepStrictEqual((delOp.responses as Record<string, unknown>)['204'], {
      description: 'No Content',
    })
  })

  it('guarantees unique operationIds across multiple contracts and falls back gracefully when jsonSchema throws', () => {
    // Simulates Zod 4 throwing on z.date()/z.transform() unless libraryOptions.unrepresentable: 'any' is passed
    const zod4LikeDateSchema: StandardSchemaV1<{ id: string; at: Date }> &
      StandardJSONSchemaV1<{ id: string; at: Date }> = {
      '~standard': {
        version: 1,
        vendor: 'zod',
        validate: (v) => ({ value: v as { id: string; at: Date } }),
        jsonSchema: {
          input: (opts) => {
            if (opts.libraryOptions?.unrepresentable !== 'any') {
              throw new Error('Date cannot be represented in JSON Schema')
            }
            return {
              type: 'object',
              required: ['id', 'at'],
              properties: { id: { type: 'string' }, at: {} },
            }
          },
          output: (opts) => {
            if (opts.libraryOptions?.unrepresentable !== 'any') {
              throw new Error('Date cannot be represented in JSON Schema')
            }
            return {
              type: 'object',
              required: ['id', 'at'],
              properties: { id: { type: 'string' }, at: {} },
            }
          },
        },
      },
    }

    const alwaysThrowsSchema: StandardSchemaV1<unknown> & StandardJSONSchemaV1<unknown> = {
      '~standard': {
        version: 1,
        vendor: 'strict',
        validate: (v) => ({ value: v }),
        jsonSchema: {
          input: () => {
            throw new Error('unsupported')
          },
          output: () => {
            throw new Error('unsupported')
          },
        },
      },
    }

    const ordersContract = defineContract('/v1/orders', {
      list: route.get('/', { response: zod4LikeDateSchema }),
    })
    const usersContract = defineContract('/v1/users', {
      list: route.get('/', { body: alwaysThrowsSchema }),
    })

    const doc = generateOpenApi([ordersContract, usersContract], {
      title: 'Multi-Contract API',
      version: '1.0.0',
    })

    const ordersList = doc.paths['/v1/orders']?.get as Record<string, unknown>
    const usersList = doc.paths['/v1/users']?.get as Record<string, unknown>
    assert.notEqual(
      ordersList.operationId,
      usersList.operationId,
      'OpenAPI 3.1 requires unique operationId across all contracts',
    )
    assert.equal(ordersList.operationId, 'v1_orders_list')
    assert.equal(usersList.operationId, 'v1_users_list')

    const ordersSchema = (
      (ordersList.responses as Record<string, Record<string, unknown>>)['200']?.content as Record<
        string,
        Record<string, unknown>
      >
    )['application/json']?.schema as Record<string, unknown>
    assert.deepStrictEqual(ordersSchema, {
      type: 'object',
      required: ['id', 'at'],
      properties: { id: { type: 'string' }, at: {} },
    })

    // Hard-throwing schema falls back cleanly to {} instead of crashing OpenAPI generation
    assert.deepStrictEqual(usersList.requestBody, {
      required: true,
      content: { 'application/json': { schema: {} } },
    })
  })
})
