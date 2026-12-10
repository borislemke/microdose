import { createClient } from '../../src/client_entry.js'
import {
  type Context,
  Get,
  Post,
  Router,
  type ServiceApp,
  createService,
  getTraceContext,
} from '../../src/index.js'
import { cors, rateLimit, timeout } from '../../src/middleware_entry.js'
import { ordersContract } from './contracts.js'

export function createGatewayService(ordersBaseUrl: string): ServiceApp {
  const ordersClient = createClient(ordersContract, {
    baseUrl: ordersBaseUrl,
    timeoutMs: 2_000,
    retries: { maxAttempts: 3, baseDelayMs: 50 },
  })

  @Router('/gateway')
  class GatewayController {
    @Get('/orders')
    async listOrders(ctx: Context) {
      const data = await ordersClient.list()
      return ctx.json({ traceId: getTraceContext()?.traceId ?? null, ...data })
    }

    @Post('/checkout')
    async checkout(ctx: Context) {
      const body = await ctx.json<{ sku: string; quantity: number }>()
      const idempotencyKey = ctx.get('idempotency-key')
      // Active W3C traceparent + x-request-id propagate automatically to ordersClient!
      const order = await ordersClient.create(
        { body },
        idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : undefined,
      )
      return ctx.json({ traceId: getTraceContext()?.traceId ?? null, order }, 201)
    }
  }

  return createService({
    name: 'gateway-service',
    version: '2.1.0',
    routes: [GatewayController],
    use: [
      cors({ origin: '*' }),
      timeout({ ms: 5_000 }),
      rateLimit({ limit: 100, windowMs: 60_000 }),
    ],
  })
}
