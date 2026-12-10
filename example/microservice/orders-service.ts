import {
  type ContextOf,
  Handle,
  Router,
  type ServiceApp,
  createService,
  idempotency,
  notFound,
} from '../../src/index.js'
import { type Order, ordersContract } from './contracts.js'

const ordersStore = new Map<string, Order>()
let seq = 0

@Router(ordersContract)
class OrdersController {
  @Handle(ordersContract.list)
  list(_ctx: ContextOf<typeof ordersContract.list>) {
    return { items: Array.from(ordersStore.values()) }
  }

  @Handle(ordersContract.get)
  get(ctx: ContextOf<typeof ordersContract.get>) {
    const found = ordersStore.get(ctx.params.id)
    if (!found) {
      throw notFound(`Order "${ctx.params.id}" not found`)
    }
    return found
  }

  @Handle(ordersContract.create, { validateResponse: true })
  create(ctx: ContextOf<typeof ordersContract.create>) {
    seq++
    const order: Order = {
      id: `ord-${seq}`,
      sku: ctx.body.sku,
      quantity: ctx.body.quantity,
      createdAt: new Date().toISOString(),
    }
    ordersStore.set(order.id, order)
    return order
  }
}

export function createOrdersService(): ServiceApp {
  return createService({
    name: 'orders-service',
    version: '2.1.0',
    routes: [OrdersController],
    contracts: [ordersContract],
    use: [idempotency()],
    probes: {
      readinessChecks: [
        {
          name: 'orders-store',
          check: () => true,
        },
      ],
    },
    hooks: {
      onShutdown: [
        () => {
          ordersStore.clear()
        },
      ],
    },
  })
}
