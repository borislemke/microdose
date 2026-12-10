import { createHash } from 'node:crypto'
import { type Context, type Payload, isPayload } from '../context.js'
import { badRequest, conflict } from '../errors.js'
import type { Middleware, NextFunction } from '../middleware.js'

export interface CachedIdempotentResponse {
  readonly status: number
  readonly headers: ReadonlyArray<readonly [string, string]>
  readonly body: Uint8Array | null
  readonly contentType: string | null
}

export type IdempotencyRecord =
  | {
      readonly state: 'in_flight'
      readonly fingerprint: string
      readonly expiresAtMs: number
      readonly token?: string
    }
  | {
      readonly state: 'completed'
      readonly fingerprint: string
      readonly response: CachedIdempotentResponse
      readonly expiresAtMs: number
    }

export type IdempotencyAcquireResult =
  | { readonly kind: 'acquired'; readonly token?: string }
  | { readonly kind: 'existing'; readonly record: IdempotencyRecord }

export interface IdempotencyStore {
  acquire(
    key: string,
    fingerprint: string,
    ttlMs: number,
  ): IdempotencyAcquireResult | Promise<IdempotencyAcquireResult>
  complete(
    key: string,
    response: CachedIdempotentResponse,
    ttlMs: number,
    token?: string,
  ): void | Promise<void>
  release(key: string, token?: string): void | Promise<void>
}

export interface MemoryIdempotencyStoreOptions {
  readonly maxEntries?: number
}

export interface IdempotencyOptions {
  readonly header?: string
  readonly ttlMs?: number
  readonly methods?: readonly string[]
  readonly store?: IdempotencyStore
  readonly requireKey?: boolean
  readonly keyPrefix?: (ctx: Context) => string | Promise<string>
}

const DEFAULT_METHODS = ['POST', 'PATCH'] as const
const DEFAULT_TTL_MS = 86_400_000
const utf8Encoder = new TextEncoder()

export class MemoryIdempotencyStore implements IdempotencyStore {
  private readonly _entries = new Map<string, IdempotencyRecord>()
  private readonly _maxEntries: number
  private _tokenSeq = 0

  constructor(options?: MemoryIdempotencyStoreOptions) {
    this._maxEntries = Math.max(1, options?.maxEntries ?? 10_000)
  }

  get size(): number {
    return this._entries.size
  }

  private evictIfNeeded(now: number): void {
    if (this._entries.size < this._maxEntries) return
    for (const [k, v] of this._entries) {
      if (v.expiresAtMs <= now) {
        this._entries.delete(k)
      }
    }
    while (this._entries.size >= this._maxEntries) {
      const oldest = this._entries.keys().next()
      if (oldest.done) break
      this._entries.delete(oldest.value)
    }
  }

  acquire(key: string, fingerprint: string, ttlMs: number): IdempotencyAcquireResult {
    const now = Date.now()
    const existing = this._entries.get(key)
    if (existing && existing.expiresAtMs > now) {
      return { kind: 'existing', record: existing }
    }
    if (existing) {
      this._entries.delete(key)
    }
    this.evictIfNeeded(now)
    const token = String(++this._tokenSeq)
    this._entries.set(key, {
      state: 'in_flight',
      fingerprint,
      expiresAtMs: now + ttlMs,
      token,
    })
    return { kind: 'acquired', token }
  }

  complete(key: string, response: CachedIdempotentResponse, ttlMs: number, token?: string): void {
    const existing = this._entries.get(key)
    if (!existing || existing.state !== 'in_flight') return
    if (token !== undefined && existing.token !== token) return
    this._entries.set(key, {
      state: 'completed',
      fingerprint: existing.fingerprint,
      response,
      expiresAtMs: Date.now() + ttlMs,
    })
  }

  release(key: string, token?: string): void {
    const existing = this._entries.get(key)
    if (existing?.state !== 'in_flight') return
    if (token !== undefined && existing.token !== token) return
    this._entries.delete(key)
  }
}

function extractQuerySuffix(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?')
  return qIdx === -1 ? '' : rawUrl.slice(qIdx)
}

function fingerprintRequest(method: string, pathWithQuery: string, rawBody: Uint8Array): string {
  const hash = createHash('sha256')
  hash.update(method)
  hash.update('\n')
  hash.update(pathWithQuery)
  hash.update('\n')
  hash.update(rawBody)
  return hash.digest('hex')
}

function snapshotPayload(payload: Payload): CachedIdempotentResponse {
  const headers: Array<[string, string]> = []
  const map = payload._headers
  if (map !== null) {
    for (const [k, v] of map) {
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) {
          const item = v[i]
          if (item !== undefined) headers.push([k, item])
        }
      } else {
        headers.push([k, v])
      }
    }
  } else if (payload._flatHeaders !== null) {
    for (const [k, v] of Object.entries(payload._flatHeaders)) {
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) {
          const item = v[i]
          if (item !== undefined) headers.push([k, item])
        }
      } else {
        headers.push([k, v])
      }
    }
  }

  let bodyBytes: Uint8Array | null = null
  if (typeof payload.body === 'string') {
    bodyBytes = utf8Encoder.encode(payload.body)
  } else if (payload.body instanceof Uint8Array) {
    bodyBytes = payload.body.slice()
  }

  return {
    status: payload.status,
    headers,
    body: bodyBytes,
    contentType: payload.contentType,
  }
}

async function snapshotWebResponse(
  res: Response,
): Promise<{ cached: CachedIdempotentResponse; replay: Response }> {
  const headersList: Array<[string, string]> = []
  res.headers.forEach((value, key) => {
    headersList.push([key.toLowerCase(), value])
  })
  const rawBytes = res.body !== null ? new Uint8Array(await res.arrayBuffer()) : null
  const cached: CachedIdempotentResponse = {
    status: res.status,
    headers: headersList,
    body: rawBytes,
    contentType: res.headers.get('content-type'),
  }
  const replay = new Response(rawBytes, {
    status: res.status,
    headers: new Headers(res.headers),
  })
  return { cached, replay }
}

function buildReplayedPayload(ctx: Context, cached: CachedIdempotentResponse): Payload {
  ctx._resetResponse()
  for (let i = 0; i < cached.headers.length; i++) {
    const pair = cached.headers[i]
    if (pair) {
      ctx.append(pair[0], pair[1])
    }
  }
  if (cached.contentType !== null) {
    ctx.set('content-type', cached.contentType)
  }
  ctx.set('idempotency-replayed', 'true')
  ctx.status(cached.status)
  if (cached.body === null) {
    return ctx.empty(cached.status)
  }
  return ctx.send(cached.body)
}

export function idempotency(options?: IdempotencyOptions): Middleware {
  const headerLower = (options?.header ?? 'idempotency-key').toLowerCase()
  const ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError('idempotency ttlMs must be a positive finite number')
  }
  const methodsSet = new Set((options?.methods ?? DEFAULT_METHODS).map((m) => m.toUpperCase()))
  const store = options?.store ?? new MemoryIdempotencyStore()
  const requireKey = options?.requireKey ?? false
  const keyPrefixFn = options?.keyPrefix

  return async (ctx: Context, next: NextFunction): Promise<Payload | Response> => {
    if (!methodsSet.has(ctx.method)) {
      return next()
    }

    const rawKey = ctx.getLower(headerLower)?.trim()
    if (!rawKey) {
      if (requireKey) {
        throw badRequest(`Missing required ${options?.header ?? 'Idempotency-Key'} header`, {
          code: 'IDEMPOTENCY_KEY_REQUIRED',
        })
      }
      return next()
    }

    const rawBody = await ctx.rawBody()
    const pathWithQuery = `${ctx.path}${extractQuerySuffix(ctx.url)}`
    const fingerprint = fingerprintRequest(ctx.method, pathWithQuery, rawBody)
    const prefix = keyPrefixFn ? await keyPrefixFn(ctx) : ''
    const storeKey = prefix ? `${prefix}:${rawKey}` : rawKey

    const acquired = await store.acquire(storeKey, fingerprint, ttlMs)
    if (acquired.kind === 'existing') {
      const existing = acquired.record
      if (existing.fingerprint !== fingerprint) {
        throw conflict('Idempotency key reused with a different request payload', {
          code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
        })
      }
      if (existing.state === 'in_flight') {
        throw conflict('A request with this idempotency key is currently in progress', {
          code: 'IDEMPOTENCY_IN_FLIGHT',
        })
      }
      return buildReplayedPayload(ctx, existing.response)
    }

    const lockToken = acquired.token
    let result: Payload | Response
    try {
      result = await next()
    } catch (err) {
      await store.release(storeKey, lockToken)
      throw err
    }

    if (isPayload(result)) {
      if (result.status >= 500) {
        await store.release(storeKey, lockToken)
      } else {
        try {
          await store.complete(storeKey, snapshotPayload(result), ttlMs, lockToken)
        } catch (err) {
          await store.release(storeKey, lockToken)
          throw err
        }
      }
      return result
    }

    if (result.status >= 500) {
      await store.release(storeKey, lockToken)
      return result
    }

    try {
      const { cached, replay } = await snapshotWebResponse(result)
      await store.complete(storeKey, cached, ttlMs, lockToken)
      return replay
    } catch (err) {
      await store.release(storeKey, lockToken)
      throw err
    }
  }
}
