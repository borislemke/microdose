import {
  type Context,
  type Payload,
  getPayloadHeader,
  isPayload,
  retainPayloadHeaders,
  setPayloadHeader,
} from '../context.js'
import { computeETag, computeETagWithByteLength, isFreshValues } from '../etag.js'
import { type Middleware, type NextFunction, attachSyncPostHook } from '../middleware.js'

const DEFAULT_RETAINED_HEADERS = [
  'etag',
  'cache-control',
  'content-location',
  'date',
  'expires',
  'vary',
  'x-powered-by',
] as const

export interface ETagMiddlewareOptions {
  weak?: boolean
  retainedHeaders?: readonly string[]
}

function applyPayloadETag(
  ctx: Context,
  payload: Payload,
  weak: boolean,
  retainedSet: ReadonlySet<string>,
): Payload {
  const status = payload.status
  if (status < 200 || status >= 300 || status === 204) {
    return payload
  }

  let tag = getPayloadHeader(payload, 'etag')
  if (tag === null && payload.body !== null) {
    const body = payload.body
    const byteLen =
      payload.byteLength >= 0
        ? payload.byteLength
        : typeof body === 'string'
          ? Buffer.byteLength(body, 'utf8')
          : body.byteLength
    payload.byteLength = byteLen
    tag = computeETagWithByteLength(body, byteLen, weak)
    setPayloadHeader(payload, 'etag', tag)
  }

  const method = ctx.method
  if (method === 'GET' || method === 'HEAD') {
    const ifNoneMatch = ctx.getLower('if-none-match')
    const ifModifiedSince = ifNoneMatch === null ? ctx.getLower('if-modified-since') : null

    if (ifNoneMatch !== null || ifModifiedSince !== null) {
      const cacheControl = ctx.getLower('cache-control')
      const lastModified =
        ifModifiedSince !== null ? getPayloadHeader(payload, 'last-modified') : null

      if (isFreshValues(ifNoneMatch, ifModifiedSince, cacheControl, tag, lastModified)) {
        payload.status = 304
        payload.body = null
        payload.contentType = null
        payload.byteLength = 0
        retainPayloadHeaders(payload, retainedSet)
      }
    }
  }

  return payload
}

async function applyResponseETag(
  ctx: Context,
  res: Response,
  weak: boolean,
  retainedSet: ReadonlySet<string>,
): Promise<Response> {
  const status = res.status
  if (status < 200 || status >= 300 || status === 204) {
    return res
  }

  const headers = new Headers(res.headers)
  let tag = headers.get('etag')
  let bodyBytes: Uint8Array | null = null

  if (tag === null) {
    const buf = await res.arrayBuffer()
    bodyBytes = new Uint8Array(buf)
    tag = computeETag(bodyBytes, { weak })
    headers.set('etag', tag)
  }

  if (ctx.method === 'GET' || ctx.method === 'HEAD') {
    const ifNoneMatch = ctx.getLower('if-none-match')
    const ifModifiedSince = ifNoneMatch === null ? ctx.getLower('if-modified-since') : null

    if (ifNoneMatch !== null || ifModifiedSince !== null) {
      const cacheControl = ctx.getLower('cache-control')
      const lastModified = ifModifiedSince !== null ? headers.get('last-modified') : null

      if (isFreshValues(ifNoneMatch, ifModifiedSince, cacheControl, tag, lastModified)) {
        const kept = new Headers()
        headers.forEach((value, key) => {
          if (retainedSet.has(key.toLowerCase())) {
            kept.append(key, value)
          }
        })
        return new Response(null, { status: 304, headers: kept })
      }
    }
  }

  if (bodyBytes !== null) {
    return new Response(bodyBytes, { status, headers })
  }
  return new Response(res.body, { status, headers })
}

export function etag(options?: ETagMiddlewareOptions): Middleware {
  const weak = options?.weak ?? true
  const retainedList = options?.retainedHeaders ?? DEFAULT_RETAINED_HEADERS
  const retainedSet = new Set(retainedList.map((h) => h.toLowerCase()))

  const applyHook = (
    ctx: Context,
    result: Payload | Response,
  ): Payload | Response | Promise<Response> => {
    if (isPayload(result)) {
      return applyPayloadETag(ctx, result, weak, retainedSet)
    }
    return applyResponseETag(ctx, result, weak, retainedSet)
  }

  const mw: Middleware = async (ctx: Context, next: NextFunction): Promise<Payload | Response> => {
    const result = await next()
    return applyHook(ctx, result)
  }

  return attachSyncPostHook(mw, applyHook)
}
