import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Context, Payload } from '../context.js'
import { unauthorized } from '../errors.js'
import type { Middleware, NextFunction } from '../middleware.js'

export type WebhookHmacSecretValue = string | readonly (string | null | undefined)[]

export type WebhookHmacSecretResolver = (
  ctx: Context,
) => WebhookHmacSecretValue | null | undefined | Promise<WebhookHmacSecretValue | null | undefined>

export interface WebhookHmacOptions {
  readonly secret: WebhookHmacSecretValue | WebhookHmacSecretResolver
  readonly header: string
  readonly algorithm?: 'sha256' | 'sha512' | 'sha1'
  readonly encoding?: 'hex' | 'base64'
  readonly prefix?: string
  readonly timestampHeader?: string
  readonly toleranceSec?: number
  readonly buildPayload?: (rawBody: Uint8Array, ctx: Context) => Uint8Array | string
  readonly skip?: (ctx: Context) => boolean | Promise<boolean>
}

const DEFAULT_TOLERANCE_SEC = 300
const utf8Encoder = new TextEncoder()

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = utf8Encoder.encode(a)
  const bufB = utf8Encoder.encode(b)
  if (bufA.byteLength !== bufB.byteLength) {
    if (bufB.byteLength > 0) {
      timingSafeEqual(bufB, bufB)
    }
    return false
  }
  return timingSafeEqual(bufA, bufB)
}

function normalizeSecrets(input: WebhookHmacSecretValue | null | undefined): string[] {
  if (input === null || input === undefined) {
    return []
  }
  if (typeof input === 'string') {
    return input.length > 0 ? [input] : []
  }
  if (!Array.isArray(input)) {
    return []
  }
  const out: string[] = []
  for (let i = 0; i < input.length; i++) {
    const s = input[i]
    if (typeof s === 'string' && s.length > 0) {
      out.push(s)
    }
  }
  return out
}

export function webhookHmac(options: WebhookHmacOptions): Middleware {
  const rawSecret = options.secret
  const secretResolver = typeof rawSecret === 'function' ? rawSecret : null
  const staticSecrets = typeof rawSecret === 'function' ? null : normalizeSecrets(rawSecret)

  if (staticSecrets !== null && staticSecrets.length === 0) {
    throw new Error('webhookHmac requires at least one non-empty secret')
  }

  const headerLower = options.header.toLowerCase()
  const algorithm = options.algorithm ?? 'sha256'
  const encoding = options.encoding ?? 'hex'
  const prefix = options.prefix ?? ''
  const timestampHeaderLower = options.timestampHeader?.toLowerCase()
  const toleranceSec = options.toleranceSec ?? DEFAULT_TOLERANCE_SEC
  if (!Number.isFinite(toleranceSec) || toleranceSec < 0) {
    throw new RangeError('webhookHmac toleranceSec must be a non-negative finite number')
  }
  const buildPayload = options.buildPayload
  const skipFn = options.skip

  return async (ctx: Context, next: NextFunction): Promise<Payload | Response> => {
    if (skipFn && (await skipFn(ctx))) {
      return next()
    }

    const secrets =
      secretResolver !== null ? normalizeSecrets(await secretResolver(ctx)) : (staticSecrets ?? [])
    if (secrets.length === 0) {
      throw unauthorized('Webhook secret is not configured', { code: 'WEBHOOK_SECRET_MISSING' })
    }

    const rawSig = ctx.getLower(headerLower)?.trim()
    if (!rawSig) {
      throw unauthorized('Missing webhook signature', { code: 'WEBHOOK_SIGNATURE_MISSING' })
    }

    let providedSig = rawSig
    if (prefix.length > 0) {
      if (!rawSig.startsWith(prefix)) {
        throw unauthorized('Invalid webhook signature format', {
          code: 'WEBHOOK_SIGNATURE_INVALID',
        })
      }
      providedSig = rawSig.slice(prefix.length)
    }

    if (timestampHeaderLower !== undefined) {
      const tsRaw = ctx.getLower(timestampHeaderLower)?.trim()
      if (!tsRaw) {
        throw unauthorized('Missing webhook timestamp', { code: 'WEBHOOK_TIMESTAMP_MISSING' })
      }
      const tsSec = Number(tsRaw)
      if (!Number.isFinite(tsSec)) {
        throw unauthorized('Invalid webhook timestamp', { code: 'WEBHOOK_TIMESTAMP_INVALID' })
      }
      const nowSec = Math.floor(Date.now() / 1000)
      if (Math.abs(nowSec - tsSec) > toleranceSec) {
        throw unauthorized('Webhook timestamp outside tolerance window', {
          code: 'WEBHOOK_TIMESTAMP_EXPIRED',
        })
      }
    }

    const rawBody = await ctx.rawBody()
    const signedPayload = buildPayload ? buildPayload(rawBody, ctx) : rawBody
    const normalizedProvided = encoding === 'hex' ? providedSig.toLowerCase() : providedSig

    let matched = false
    for (let i = 0; i < secrets.length; i++) {
      const secret = secrets[i]
      if (!secret) continue
      const expected = createHmac(algorithm, secret).update(signedPayload).digest(encoding)
      if (constantTimeStringEqual(normalizedProvided, expected)) {
        matched = true
      }
    }

    if (!matched) {
      throw unauthorized('Invalid webhook signature', { code: 'WEBHOOK_SIGNATURE_INVALID' })
    }

    return next()
  }
}
