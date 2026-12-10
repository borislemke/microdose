import { type Context, type Payload, isPayload, setPayloadHeader } from '../context.js'
import { HttpError } from '../errors.js'
import type { Middleware, NextFunction } from '../middleware.js'
import { HttpStatus } from '../status.js'

export interface RateLimitResult {
  readonly count: number
  readonly resetAtMs: number
}

export interface RateLimitStore {
  increment(key: string, windowMs: number): RateLimitResult | Promise<RateLimitResult>
  reset?(key: string): void | Promise<void>
}

export interface MemoryRateLimitStoreOptions {
  readonly maxEntries?: number
}

export interface RateLimitOptions {
  readonly limit: number
  readonly windowMs: number
  readonly key?: (ctx: Context) => string | Promise<string>
  readonly store?: RateLimitStore
  readonly skip?: (ctx: Context) => boolean | Promise<boolean>
  readonly message?: string
}

interface CounterEntry {
  count: number
  resetAtMs: number
}

export class MemoryRateLimitStore implements RateLimitStore {
  private readonly _entries = new Map<string, CounterEntry>()
  private readonly _maxEntries: number

  constructor(options?: MemoryRateLimitStoreOptions) {
    this._maxEntries = Math.max(1, options?.maxEntries ?? 10_000)
  }

  get size(): number {
    return this._entries.size
  }

  private evictIfNeeded(now: number): void {
    if (this._entries.size < this._maxEntries) return
    // First pass: remove expired entries lazily (zero background timers).
    for (const [k, v] of this._entries) {
      if (v.resetAtMs <= now) {
        this._entries.delete(k)
      }
    }
    // Second pass: FIFO eviction if still at capacity.
    while (this._entries.size >= this._maxEntries) {
      const oldest = this._entries.keys().next()
      if (oldest.done) break
      this._entries.delete(oldest.value)
    }
  }

  increment(key: string, windowMs: number): RateLimitResult {
    const now = Date.now()
    const existing = this._entries.get(key)
    if (existing && existing.resetAtMs > now) {
      existing.count++
      return { count: existing.count, resetAtMs: existing.resetAtMs }
    }
    if (existing) {
      this._entries.delete(key)
    }
    this.evictIfNeeded(now)
    const entry: CounterEntry = { count: 1, resetAtMs: now + windowMs }
    this._entries.set(key, entry)
    return { count: 1, resetAtMs: entry.resetAtMs }
  }

  reset(key: string): void {
    this._entries.delete(key)
  }
}

function defaultKeyExtractor(ctx: Context): string {
  const xff = ctx.getLower('x-forwarded-for')
  if (xff) {
    const first = xff.split(',')[0]?.trim()
    if (first) return first
  }
  const realIp = ctx.getLower('x-real-ip')?.trim()
  if (realIp) return realIp
  return 'global'
}

export function rateLimit(options: RateLimitOptions): Middleware {
  const limit = options.limit
  const windowMs = options.windowMs
  if (!Number.isFinite(limit) || limit < 1) {
    throw new RangeError('rateLimit limit must be >= 1')
  }
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError('rateLimit windowMs must be > 0')
  }

  const keyFn = options.key ?? defaultKeyExtractor
  const store = options.store ?? new MemoryRateLimitStore()
  const skipFn = options.skip
  const message = options.message ?? 'Too Many Requests'

  return async (ctx: Context, next: NextFunction): Promise<Payload | Response> => {
    if (skipFn && (await skipFn(ctx))) {
      return next()
    }

    const key = await keyFn(ctx)
    const state = await store.increment(key, windowMs)
    const remaining = Math.max(0, limit - state.count)
    const resetSec = Math.max(0, Math.ceil((state.resetAtMs - Date.now()) / 1000))

    if (state.count > limit) {
      throw new HttpError(HttpStatus.TOO_MANY_REQUESTS, message, {
        'retry-after': String(Math.max(1, resetSec)),
        'ratelimit-limit': String(limit),
        'ratelimit-remaining': '0',
        'ratelimit-reset': String(resetSec),
      })
    }

    const applyRateLimitHeaders = (result: Payload | Response): Payload | Response => {
      if (isPayload(result)) {
        setPayloadHeader(result, 'ratelimit-limit', String(limit))
        setPayloadHeader(result, 'ratelimit-remaining', String(remaining))
        setPayloadHeader(result, 'ratelimit-reset', String(resetSec))
        return result
      }

      const headers = new Headers(result.headers)
      headers.set('ratelimit-limit', String(limit))
      headers.set('ratelimit-remaining', String(remaining))
      headers.set('ratelimit-reset', String(resetSec))
      return new Response(result.body, { status: result.status, headers })
    }

    try {
      const result = await next()
      return applyRateLimitHeaders(result)
    } catch (err) {
      ctx._addErrorPostHook(applyRateLimitHeaders)
      throw err
    }
  }
}
