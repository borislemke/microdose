export function stripTrailingSlash(pathname: string): string {
  const len = pathname.length
  if (len <= 1 || pathname.charCodeAt(len - 1) !== 47) {
    return pathname
  }
  let end = len - 1
  while (end > 1 && pathname.charCodeAt(end - 1) === 47) {
    end--
  }
  return pathname.slice(0, end)
}

export function normalizePath(...segments: string[]): string {
  let raw = ''
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (!seg) continue
    if (raw.length === 0) {
      raw = seg
    } else if (raw.charCodeAt(raw.length - 1) === 47 && seg.charCodeAt(0) === 47) {
      raw += seg.slice(1)
    } else if (raw.charCodeAt(raw.length - 1) !== 47 && seg.charCodeAt(0) !== 47) {
      raw += `/${seg}`
    } else {
      raw += seg
    }
  }

  if (raw.length === 0) return '/'

  // Collapse repeated slashes and ensure leading slash.
  let out = raw.charCodeAt(0) === 47 ? '' : '/'
  let prevSlash = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i)
    if (ch === 47) {
      if (!prevSlash) {
        out += '/'
        prevSlash = true
      }
    } else {
      out += raw[i] ?? ''
      prevSlash = false
    }
  }

  return stripTrailingSlash(out)
}

export function splitPathAndQuery(rawUrl: string): [pathname: string, queryString: string] {
  const len = rawUrl.length
  if (len === 0) return ['/', '']

  // Fast path: origin-form URL (Node.js IncomingMessage.url -> "/path?query")
  if (rawUrl.charCodeAt(0) === 47) {
    const q = rawUrl.indexOf('?')
    if (q === -1) return [rawUrl, '']
    return [rawUrl.slice(0, q), rawUrl.slice(q + 1)]
  }

  // Absolute-form URL (Bun / Fetch Request.url -> "http://host:port/path?query")
  const protoIdx = rawUrl.indexOf('://')
  const searchFrom = protoIdx === -1 ? 0 : protoIdx + 3
  const pathStart = rawUrl.indexOf('/', searchFrom)
  const q = rawUrl.indexOf('?', searchFrom)

  if (pathStart === -1 || (q !== -1 && q < pathStart)) {
    return q === -1 ? ['/', ''] : ['/', rawUrl.slice(q + 1)]
  }
  if (q === -1) {
    return [rawUrl.slice(pathStart), '']
  }
  return [rawUrl.slice(pathStart, q), rawUrl.slice(q + 1)]
}

export function safeDecodeParam(segment: string): string {
  if (segment.indexOf('%') === -1) return segment
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function decodeQueryComponent(raw: string): string {
  const hasPlus = raw.indexOf('+') !== -1
  const normalized = hasPlus ? raw.replace(/\+/g, ' ') : raw
  if (normalized.indexOf('%') === -1) return normalized
  try {
    return decodeURIComponent(normalized)
  } catch {
    return normalized
  }
}

export function parseQuery(queryString: string): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {}
  const len = queryString.length
  if (len === 0) return result

  let start = queryString.charCodeAt(0) === 63 ? 1 : 0 // skip leading '?'
  while (start < len) {
    let end = queryString.indexOf('&', start)
    if (end === -1) end = len

    if (end > start) {
      const eq = queryString.indexOf('=', start)
      let rawKey: string
      let rawVal: string
      if (eq === -1 || eq >= end) {
        rawKey = queryString.slice(start, end)
        rawVal = ''
      } else {
        rawKey = queryString.slice(start, eq)
        rawVal = queryString.slice(eq + 1, end)
      }

      const key = decodeQueryComponent(rawKey)
      if (key.length > 0 && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
        const val = decodeQueryComponent(rawVal)
        const existing = result[key]
        if (existing === undefined) {
          result[key] = val
        } else if (Array.isArray(existing)) {
          existing.push(val)
        } else {
          result[key] = [existing, val]
        }
      }
    }

    start = end + 1
  }

  return result
}
