import type { Context, Payload } from '../context.js'
import { gatewayTimeout } from '../errors.js'
import type { Middleware, NextFunction } from '../middleware.js'

export interface TimeoutOptions {
  readonly ms: number
  readonly message?: string
}

export function timeout(options: TimeoutOptions): Middleware {
  const ms = options.ms
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new RangeError('timeout ms must be a positive finite number')
  }
  const message = options.message ?? 'Request timed out'

  return async (ctx: Context, next: NextFunction): Promise<Payload | Response> => {
    const controller = new AbortController()
    ctx._attachSignal(controller.signal)

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const err = gatewayTimeout(message)
        controller.abort(err)
        reject(err)
      }, ms)
      timer.unref?.()
    })

    const downstream = next()
    // Suppress unhandled rejection if timeout settles first and downstream later rejects.
    downstream.catch(() => {})

    try {
      return await Promise.race([downstream, timeoutPromise])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}
