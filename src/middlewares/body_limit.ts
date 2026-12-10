import type { Context, Payload } from '../context.js'
import { payloadTooLarge } from '../errors.js'
import type { Middleware, NextFunction } from '../middleware.js'

export interface BodyLimitOptions {
  readonly maxBytes: number
  readonly message?: string
}

const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export function bodyLimit(options: BodyLimitOptions): Middleware {
  const maxBytes = options.maxBytes
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError('bodyLimit maxBytes must be a non-negative finite number')
  }
  const message = options.message

  return async (ctx: Context, next: NextFunction): Promise<Payload | Response> => {
    const clRaw = ctx.getLower('content-length')
    if (clRaw !== null) {
      const declared = Number(clRaw)
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw payloadTooLarge(message)
      }
    }

    const hasBodyHint =
      !BODYLESS_METHODS.has(ctx.method) ||
      clRaw !== null ||
      ctx.getLower('transfer-encoding') !== null

    if (hasBodyHint) {
      const raw = await ctx.rawBody()
      if (raw.byteLength > maxBytes) {
        throw payloadTooLarge(message)
      }
    }

    return next()
  }
}
