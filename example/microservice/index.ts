import { createGatewayService } from './gateway-service.js'
import { createOrdersService } from './orders-service.js'

const orders = await createOrdersService().start({ port: 0, hostname: '127.0.0.1' })
const gateway = await createGatewayService(orders.url).start({ port: 0, hostname: '127.0.0.1' })

try {
  // 1. Place an order through the gateway with an Idempotency-Key (auto-propagates traceparent!)
  const checkoutRes = await fetch(`${gateway.url}/gateway/checkout`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': 'demo-order-1',
    },
    body: JSON.stringify({ sku: 'SIGNET-925', quantity: 2 }),
  })
  console.log('Checkout response:', checkoutRes.status, await checkoutRes.json())

  // 2. Inspect generated OpenAPI 3.1 document from orders-service
  const openApiRes = await fetch(`${orders.url}/openapi.json`)
  const doc = (await openApiRes.json()) as { openapi: string; paths: Record<string, unknown> }
  console.log('OpenAPI:', doc.openapi, 'paths:', Object.keys(doc.paths))

  // 3. Probe K8s health & readiness endpoints
  console.log('Healthz:', await (await fetch(`${orders.url}/healthz`)).json())
  console.log('Readyz:', await (await fetch(`${orders.url}/readyz`)).json())
} finally {
  await gateway.shutdown('demo_complete')
  await orders.shutdown('demo_complete')
}
