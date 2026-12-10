import {
  type StandardJSONSchemaV1,
  type StandardSchemaV1,
  defineContract,
  route,
} from '../../src/client_entry.js'

export interface Order {
  readonly id: string
  readonly sku: string
  readonly quantity: number
  readonly createdAt: string
}

export interface CreateOrderInput {
  readonly sku: string
  readonly quantity: number
}

function schema<T>(
  validate: (
    value: unknown,
  ) => { value: T } | { issues: Array<{ path?: PropertyKey[]; message: string }> },
  jsonSchema: Record<string, unknown>,
): StandardSchemaV1<T, T> & StandardJSONSchemaV1<T, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'microdose-example',
      validate,
      jsonSchema: {
        input: () => jsonSchema,
        output: () => jsonSchema,
      },
    },
  }
}

const orderParamsSchema = schema<{ id: string }>(
  (val) => {
    const rec = val as Record<string, unknown>
    if (typeof rec?.id !== 'string' || rec.id.length === 0) {
      return { issues: [{ path: ['id'], message: 'Order id is required' }] }
    }
    return { value: { id: rec.id } }
  },
  {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', description: 'Unique order identifier' } },
  },
)

const createOrderBodySchema = schema<CreateOrderInput>(
  (val) => {
    if (typeof val !== 'object' || val === null) {
      return { issues: [{ message: 'Request body must be an object' }] }
    }
    const rec = val as Record<string, unknown>
    const issues: Array<{ path: PropertyKey[]; message: string }> = []
    if (typeof rec.sku !== 'string' || rec.sku.trim().length < 2) {
      issues.push({ path: ['sku'], message: 'sku must be at least 2 characters' })
    }
    if (typeof rec.quantity !== 'number' || !Number.isInteger(rec.quantity) || rec.quantity < 1) {
      issues.push({ path: ['quantity'], message: 'quantity must be a positive integer' })
    }
    if (issues.length > 0) return { issues }
    return { value: { sku: (rec.sku as string).trim(), quantity: rec.quantity as number } }
  },
  {
    type: 'object',
    required: ['sku', 'quantity'],
    properties: {
      sku: { type: 'string', minLength: 2 },
      quantity: { type: 'integer', minimum: 1 },
    },
  },
)

const orderSchema = schema<Order>((val) => ({ value: val as Order }), {
  type: 'object',
  required: ['id', 'sku', 'quantity', 'createdAt'],
  properties: {
    id: { type: 'string' },
    sku: { type: 'string' },
    quantity: { type: 'integer' },
    createdAt: { type: 'string', format: 'date-time' },
  },
})

const orderListSchema = schema<{ items: readonly Order[] }>(
  (val) => ({ value: val as { items: readonly Order[] } }),
  {
    type: 'object',
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'sku', 'quantity', 'createdAt'],
          properties: {
            id: { type: 'string' },
            sku: { type: 'string' },
            quantity: { type: 'integer' },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
  },
)

export const ordersContract = defineContract('/v1/orders', {
  list: route.get('/', {
    summary: 'List all orders',
    tags: ['orders'],
    response: orderListSchema,
  }),
  get: route.get('/:id', {
    summary: 'Get a single order by ID',
    tags: ['orders'],
    params: orderParamsSchema,
    response: orderSchema,
  }),
  create: route.post('/', {
    summary: 'Create an order (supports Idempotency-Key)',
    tags: ['orders'],
    body: createOrderBodySchema,
    response: orderSchema,
    status: 201,
  }),
})
