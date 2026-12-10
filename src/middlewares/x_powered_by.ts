import {
  type Context,
  type Payload,
  hasPayloadHeader,
  isPayload,
  setPayloadHeader,
} from '../context.js'
import { type Middleware, type NextFunction, attachSyncPostHook } from '../middleware.js'

export function xPoweredBy(value = 'microdose'): Middleware {
  const applyHook = (_ctx: Context, result: Payload | Response): Payload | Response => {
    if (isPayload(result)) {
      if (!hasPayloadHeader(result, 'x-powered-by')) {
        setPayloadHeader(result, 'x-powered-by', value)
      }
      return result
    }
    const headers = new Headers(result.headers)
    if (!headers.has('x-powered-by')) {
      headers.set('x-powered-by', value)
    }
    return new Response(result.body, { status: result.status, headers })
  }

  const mw: Middleware = async (ctx: Context, next: NextFunction): Promise<Payload | Response> => {
    const result = await next()
    return applyHook(ctx, result)
  }

  return attachSyncPostHook(mw, applyHook)
}
