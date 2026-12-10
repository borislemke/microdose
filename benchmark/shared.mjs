import { hash as nodeCryptoHash } from 'node:crypto'
import { fresh } from 'fresh'
import Negotiator from 'negotiator'

const IS_BUN = typeof Bun !== 'undefined'
const BUN_SHA1 = IS_BUN && typeof Bun.SHA1?.hash === 'function' ? Bun.SHA1 : null
const EMPTY_WEAK_ETAG = 'W/"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"'

export const HELLO_HTML = 'Hello world!'
export const SUPPORTED_MEDIA_TYPES = ['application/json', 'text/html', 'text/plain']

export const FILLER_ROUTES = [
  { method: 'GET', path: '/api/v1/orders' },
  { method: 'GET', path: '/api/v1/orders/:id' },
  { method: 'POST', path: '/api/v1/orders' },
  { method: 'GET', path: '/api/v1/products' },
  { method: 'GET', path: '/api/v1/products/:id' },
  { method: 'POST', path: '/api/v1/products' },
  { method: 'GET', path: '/api/v1/invoices' },
  { method: 'GET', path: '/api/v1/invoices/:id' },
  { method: 'GET', path: '/api/v1/sessions' },
  { method: 'DELETE', path: '/api/v1/sessions/:id' },
  { method: 'POST', path: '/api/v1/webhooks/:provider' },
  { method: 'GET', path: '/api/v1/metrics/summary' },
  { method: 'GET', path: '/api/v1/metrics/series/:metric' },
  { method: 'GET', path: '/api/v1/audit/events/:id' },
]

export function getEnvConfig() {
  return {
    port: Number(process.env.PORT ?? 3000),
    host: process.env.HOST ?? '127.0.0.1',
    mode: process.env.MODE === 'lean' ? 'lean' : 'parity',
  }
}

export function buildUserPayload(id, fields) {
  return {
    id,
    name: `User ${id}`,
    fields: fields ?? null,
    active: true,
  }
}

export function buildItemJson(id) {
  return {
    id,
    kind: 'item',
    name: `Item ${id}`,
  }
}

export function buildItemHtml(id) {
  return `<h1>Item ${id}</h1>`
}

export function buildItemText(id) {
  return `Item ${id}`
}

export function buildCreatedUser(body) {
  return {
    created: true,
    name: body?.name ?? '',
    role: body?.role ?? '',
  }
}

export function computeSharedETagWithLength(body, byteLen) {
  if (byteLen === 0) return EMPTY_WEAK_ETAG
  const digest =
    BUN_SHA1 !== null
      ? BUN_SHA1.hash(body, 'base64').slice(0, 27)
      : IS_BUN
        ? new Bun.CryptoHasher('sha1').update(body).digest('base64').slice(0, 27)
        : nodeCryptoHash('sha1', body, 'base64').slice(0, 27)
  return `W/"${byteLen.toString(16)}-${digest}"`
}

export function computeSharedETag(body) {
  const byteLen = typeof body === 'string' ? Buffer.byteLength(body, 'utf8') : body.byteLength
  return computeSharedETagWithLength(body, byteLen)
}

export function checkFresh(reqHeaders, resEtag) {
  return fresh(reqHeaders, {
    getHeader(name) {
      return name === 'etag' ? resEtag : undefined
    },
  })
}

export function negotiateFormat(acceptHeader) {
  const negotiator = new Negotiator({ headers: { accept: acceptHeader ?? '*/*' } })
  return negotiator.mediaType(SUPPORTED_MEDIA_TYPES) ?? null
}

export function readNodeJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      try {
        const raw =
          chunks.length === 0
            ? ''
            : chunks.length === 1
              ? chunks[0].toString('utf8')
              : Buffer.concat(chunks).toString('utf8')
        resolve(JSON.parse(raw))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}
