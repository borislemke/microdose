import { type Context, type Payload, normalizeResult } from '../context.js'
import type { Middleware, NextFunction } from '../middleware.js'
import { type ProblemErrorHandlerOptions, problemErrorHandler } from '../problem.js'

export function problemDetails(options?: ProblemErrorHandlerOptions): Middleware {
  const handle = problemErrorHandler(options)

  return async (ctx: Context, next: NextFunction): Promise<Payload | Response> => {
    try {
      return await next()
    } catch (err) {
      const result = normalizeResult(ctx, await handle(err, ctx))
      return ctx._applyErrorPostHooks(result)
    }
  }
}
