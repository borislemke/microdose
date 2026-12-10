import {
  type Context,
  type HandlerResult,
  type Payload,
  isPayload,
  normalizeResult,
} from '../context.js'
import { HttpError } from '../errors.js'

export type NotFoundHandler = (ctx: Context) => HandlerResult | Promise<HandlerResult>
export type ErrorHandler = (err: unknown, ctx: Context) => HandlerResult | Promise<HandlerResult>

export interface ServerCloseOptions {
  readonly force?: boolean
  readonly timeoutMs?: number
}

export interface ServerHardeningOptions {
  readonly maxBodyBytes?: number
  readonly headersTimeoutMs?: number
  readonly requestTimeoutMs?: number
  readonly keepAliveTimeoutMs?: number
  readonly maxRequestsPerSocket?: number
  readonly idleTimeoutSec?: number
}

export interface AdapterOptions {
  readonly notFound: NotFoundHandler
  readonly onError: ErrorHandler
  readonly maxBodyBytes?: number
}

export interface Server {
  readonly port: number
  readonly hostname: string
  readonly url: string
  readonly runtime: 'bun' | 'node'
  readonly inFlight: number
  close(options?: ServerCloseOptions): Promise<void>
}

export function defaultNotFound(ctx: Context): Payload {
  return ctx.sendStatus(404)
}

export function defaultOnError(err: unknown, ctx: Context): Payload {
  ctx._resetResponse()
  if (err instanceof HttpError) {
    if (err.headers) {
      for (const [key, val] of Object.entries(err.headers)) {
        ctx.set(key, val)
      }
    }
    return ctx.text(err.message, err.status)
  }
  return ctx.sendStatus(500)
}

export function runSafeErrorHandler(
  onError: ErrorHandler,
  err: unknown,
  ctx: Context,
): Payload | Response | Promise<Payload | Response> {
  try {
    const out = onError(err, ctx)
    if (out instanceof Promise) {
      return out
        .then((resolved) => ctx._applyErrorPostHooks(normalizeResult(ctx, resolved)))
        .catch(() => {
          ctx._resetResponse()
          return ctx._applyErrorPostHooks(ctx.sendStatus(500))
        })
    }
    return ctx._applyErrorPostHooks(normalizeResult(ctx, out))
  } catch {
    ctx._resetResponse()
    return ctx._applyErrorPostHooks(ctx.sendStatus(500))
  }
}

function resolveContentLength(payload: Payload): string {
  if (payload.byteLength >= 0) return String(payload.byteLength)
  const body = payload.body
  if (body === null) return '0'
  if (typeof body === 'string') return String(Buffer.byteLength(body, 'utf8'))
  return String(body.byteLength)
}

export function payloadToResponse(payload: Payload, isHead: boolean): Response {
  const status = payload.status
  const noBodyStatus = status === 204 || status === 304
  const suppressBody = isHead || noBodyStatus
  const map = payload._headers

  // Zero-Map hot path: pass _flatHeaders directly into Response!
  if (map === null) {
    const flat = payload._flatHeaders
    if (flat === null) {
      if (noBodyStatus) {
        return new Response(null, { status })
      }
      const ct = payload.contentType
      const cl = resolveContentLength(payload)
      const headers: Record<string, string> =
        ct !== null ? { 'content-type': ct, 'content-length': cl } : { 'content-length': cl }
      return new Response(suppressBody ? null : payload.body, { status, headers })
    }

    if (!payload.hasArrayHeader) {
      const headers = flat as Record<string, string>
      if (!noBodyStatus) {
        if (payload.contentType !== null && headers['content-type'] === undefined) {
          headers['content-type'] = payload.contentType
        }
        if (headers['content-length'] === undefined) {
          headers['content-length'] = resolveContentLength(payload)
        }
      }
      return new Response(suppressBody ? null : payload.body, { status, headers })
    }

    const headers = new Headers()
    for (const k in flat) {
      const v = flat[k]
      if (v === undefined) continue
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) {
          const item = v[i]
          if (item !== undefined) headers.append(k, item)
        }
      } else {
        headers.set(k, v)
      }
    }
    if (!noBodyStatus) {
      if (payload.contentType !== null && !headers.has('content-type')) {
        headers.set('content-type', payload.contentType)
      }
      if (!headers.has('content-length')) {
        headers.set('content-length', resolveContentLength(payload))
      }
    }
    return new Response(suppressBody ? null : payload.body, { status, headers })
  }

  // Fallback path when user middleware explicitly materialized payload.headers (Map)
  let headersInit: Record<string, string> | Headers

  if (!payload.hasArrayHeader) {
    const flat: Record<string, string> = {}
    for (const [k, v] of map) {
      flat[k] = v as string
    }
    if (!noBodyStatus) {
      if (payload.contentType !== null && flat['content-type'] === undefined) {
        flat['content-type'] = payload.contentType
      }
      if (flat['content-length'] === undefined) {
        flat['content-length'] = resolveContentLength(payload)
      }
    }
    headersInit = flat
  } else {
    const headers = new Headers()
    for (const [k, v] of map) {
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) {
          const item = v[i]
          if (item !== undefined) headers.append(k, item)
        }
      } else {
        headers.set(k, v)
      }
    }
    if (!noBodyStatus) {
      if (payload.contentType !== null && !headers.has('content-type')) {
        headers.set('content-type', payload.contentType)
      }
      if (!headers.has('content-length')) {
        headers.set('content-length', resolveContentLength(payload))
      }
    }
    headersInit = headers
  }

  return new Response(suppressBody ? null : payload.body, { status, headers: headersInit })
}

export function resultToResponse(result: Payload | Response, isHead: boolean): Response {
  if (isPayload(result)) {
    return payloadToResponse(result, isHead)
  }
  if (isHead) {
    return new Response(null, { status: result.status, headers: result.headers })
  }
  return result
}
