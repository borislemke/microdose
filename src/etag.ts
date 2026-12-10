import { hash as nodeCryptoHash } from 'node:crypto'

const IS_BUN = typeof Bun !== 'undefined'

interface BunSha1Static {
  hash(data: string | Uint8Array, encoding: 'base64'): string
}

const BUN_SHA1: BunSha1Static | null =
  IS_BUN && typeof (Bun as unknown as { SHA1?: BunSha1Static }).SHA1?.hash === 'function'
    ? (Bun as unknown as { SHA1: BunSha1Static }).SHA1
    : null

const EMPTY_WEAK_ETAG = 'W/"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"'
const EMPTY_STRONG_ETAG = '"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"'

const NO_CACHE_RE = /(?:^|,)\s*no-cache\s*(?:=|,|$)/i

export interface ETagOptions {
  weak?: boolean
}

export interface FreshRequestHeaders {
  ifNoneMatch?: string | null | undefined
  ifModifiedSince?: string | null | undefined
  cacheControl?: string | null | undefined
}

export interface FreshResponseHeaders {
  etag?: string | null | undefined
  lastModified?: string | null | undefined
}

function sha1Base64Trimmed(body: string | Uint8Array): string {
  if (BUN_SHA1 !== null) {
    return BUN_SHA1.hash(body, 'base64').slice(0, 27)
  }
  if (IS_BUN) {
    return new Bun.CryptoHasher('sha1').update(body).digest('base64').slice(0, 27)
  }
  return nodeCryptoHash('sha1', body, 'base64').slice(0, 27)
}

export function computeETagWithByteLength(
  body: string | Uint8Array,
  byteLen: number,
  weak: boolean,
): string {
  if (byteLen === 0) {
    return weak ? EMPTY_WEAK_ETAG : EMPTY_STRONG_ETAG
  }
  const digest = sha1Base64Trimmed(body)
  return weak ? `W/"${byteLen.toString(16)}-${digest}"` : `"${byteLen.toString(16)}-${digest}"`
}

export function computeETag(body: string | Uint8Array, options?: ETagOptions): string {
  const weak = options?.weak ?? true
  if (typeof body === 'string') {
    if (body.length === 0) {
      return weak ? EMPTY_WEAK_ETAG : EMPTY_STRONG_ETAG
    }
    return computeETagWithByteLength(body, Buffer.byteLength(body, 'utf8'), weak)
  }
  return computeETagWithByteLength(body, body.byteLength, weak)
}

function stripWeakPrefix(tag: string): string {
  if (tag.length >= 2 && tag.charCodeAt(0) === 87 && tag.charCodeAt(1) === 47) {
    return tag.slice(2)
  }
  return tag
}

function matchesIfNoneMatch(ifNoneMatch: string, etag: string): boolean {
  const target = stripWeakPrefix(etag.trim())

  // Fast path: single tag with no comma
  if (ifNoneMatch.indexOf(',') === -1) {
    const candidate = ifNoneMatch.trim()
    if (candidate === '*') return true
    return stripWeakPrefix(candidate) === target
  }

  // Parse comma-separated entity tags while respecting quoted strings
  const len = ifNoneMatch.length
  let start = 0
  let inQuotes = false
  for (let i = 0; i <= len; i++) {
    const ch = i < len ? ifNoneMatch.charCodeAt(i) : 44 // treat EOF as ','
    if (ch === 34) {
      inQuotes = !inQuotes
    } else if (ch === 44 && !inQuotes) {
      const token = ifNoneMatch.slice(start, i).trim()
      if (token === '*' || stripWeakPrefix(token) === target) {
        return true
      }
      start = i + 1
    }
  }
  return false
}

export function isFreshValues(
  ifNoneMatch: string | null | undefined,
  ifModifiedSince: string | null | undefined,
  cacheControl: string | null | undefined,
  etag: string | null | undefined,
  lastModified: string | null | undefined,
): boolean {
  if (!ifNoneMatch && !ifModifiedSince) {
    return false
  }

  if (cacheControl && NO_CACHE_RE.test(cacheControl)) {
    return false
  }

  if (ifNoneMatch) {
    const trimmed = ifNoneMatch.trim()
    if (trimmed === '*') {
      return true
    }
    if (!etag) {
      return false
    }
    return matchesIfNoneMatch(trimmed, etag)
  }

  if (ifModifiedSince) {
    if (!lastModified) {
      return false
    }
    const modifiedSinceTime = Date.parse(ifModifiedSince)
    const lastModifiedTime = Date.parse(lastModified)
    if (Number.isNaN(modifiedSinceTime) || Number.isNaN(lastModifiedTime)) {
      return false
    }
    return lastModifiedTime <= modifiedSinceTime
  }

  return false
}

export function isFresh(
  reqHeaders: FreshRequestHeaders,
  resHeaders: FreshResponseHeaders,
): boolean {
  return isFreshValues(
    reqHeaders.ifNoneMatch,
    reqHeaders.ifModifiedSince,
    reqHeaders.cacheControl,
    resHeaders.etag,
    resHeaders.lastModified,
  )
}
