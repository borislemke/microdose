import {
  type Context,
  type Payload,
  deletePayloadHeader,
  hasPayloadHeader,
  isPayload,
  setPayloadHeader,
} from '../context.js'
import type { Middleware, NextFunction } from '../middleware.js'

export type SecurityHeaderValue = boolean | string

export type ContentSecurityPolicyDirectives = Readonly<Record<string, string | readonly string[]>>

export type ContentSecurityPolicyValue = false | string | ContentSecurityPolicyDirectives

export type PermissionsPolicyDirectives = Readonly<
  Record<string, boolean | string | readonly string[]>
>

export type PermissionsPolicyValue = false | string | PermissionsPolicyDirectives

export interface SecurityHeadersOptions {
  readonly crossOriginEmbedderPolicy?: SecurityHeaderValue
  readonly crossOriginOpenerPolicy?: SecurityHeaderValue
  readonly crossOriginResourcePolicy?: SecurityHeaderValue
  readonly originAgentCluster?: SecurityHeaderValue
  readonly referrerPolicy?: SecurityHeaderValue
  readonly strictTransportSecurity?: SecurityHeaderValue
  readonly xContentTypeOptions?: SecurityHeaderValue
  readonly xDnsPrefetchControl?: SecurityHeaderValue
  readonly xDownloadOptions?: SecurityHeaderValue
  readonly xFrameOptions?: SecurityHeaderValue
  readonly xPermittedCrossDomainPolicies?: SecurityHeaderValue
  readonly xXssProtection?: SecurityHeaderValue
  readonly contentSecurityPolicy?: ContentSecurityPolicyValue
  readonly contentSecurityPolicyReportOnly?: ContentSecurityPolicyValue
  readonly permissionsPolicy?: PermissionsPolicyValue
  readonly removePoweredBy?: boolean
}

type StandardHeaderOptionKey =
  | 'crossOriginEmbedderPolicy'
  | 'crossOriginOpenerPolicy'
  | 'crossOriginResourcePolicy'
  | 'originAgentCluster'
  | 'referrerPolicy'
  | 'strictTransportSecurity'
  | 'xContentTypeOptions'
  | 'xDnsPrefetchControl'
  | 'xDownloadOptions'
  | 'xFrameOptions'
  | 'xPermittedCrossDomainPolicies'
  | 'xXssProtection'

interface StandardHeaderSpec {
  readonly option: StandardHeaderOptionKey
  readonly header: string
  readonly defaultValue: string
  readonly enabledByDefault: boolean
}

const STANDARD_HEADERS: readonly StandardHeaderSpec[] = [
  {
    option: 'crossOriginEmbedderPolicy',
    header: 'cross-origin-embedder-policy',
    defaultValue: 'require-corp',
    enabledByDefault: false,
  },
  {
    option: 'crossOriginOpenerPolicy',
    header: 'cross-origin-opener-policy',
    defaultValue: 'same-origin',
    enabledByDefault: true,
  },
  {
    option: 'crossOriginResourcePolicy',
    header: 'cross-origin-resource-policy',
    defaultValue: 'same-origin',
    enabledByDefault: true,
  },
  {
    option: 'originAgentCluster',
    header: 'origin-agent-cluster',
    defaultValue: '?1',
    enabledByDefault: true,
  },
  {
    option: 'referrerPolicy',
    header: 'referrer-policy',
    defaultValue: 'no-referrer',
    enabledByDefault: true,
  },
  {
    option: 'strictTransportSecurity',
    header: 'strict-transport-security',
    defaultValue: 'max-age=15552000; includeSubDomains',
    enabledByDefault: true,
  },
  {
    option: 'xContentTypeOptions',
    header: 'x-content-type-options',
    defaultValue: 'nosniff',
    enabledByDefault: true,
  },
  {
    option: 'xDnsPrefetchControl',
    header: 'x-dns-prefetch-control',
    defaultValue: 'off',
    enabledByDefault: true,
  },
  {
    option: 'xDownloadOptions',
    header: 'x-download-options',
    defaultValue: 'noopen',
    enabledByDefault: true,
  },
  {
    option: 'xFrameOptions',
    header: 'x-frame-options',
    defaultValue: 'SAMEORIGIN',
    enabledByDefault: true,
  },
  {
    option: 'xPermittedCrossDomainPolicies',
    header: 'x-permitted-cross-domain-policies',
    defaultValue: 'none',
    enabledByDefault: true,
  },
  {
    option: 'xXssProtection',
    header: 'x-xss-protection',
    defaultValue: '0',
    enabledByDefault: true,
  },
]

function camelToKebab(name: string): string {
  return name.replace(/[A-Z]+(?![a-z])|[A-Z]/g, (match, offset: number) =>
    offset > 0 ? `-${match.toLowerCase()}` : match.toLowerCase(),
  )
}

function serializeCsp(value: ContentSecurityPolicyValue): string | null {
  if (value === false) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  const directives: string[] = []
  for (const [rawKey, rawVal] of Object.entries(value)) {
    const directive = camelToKebab(rawKey).trim()
    if (!directive) continue
    if (typeof rawVal === 'string') {
      const trimmed = rawVal.trim()
      directives.push(trimmed.length > 0 ? `${directive} ${trimmed}` : directive)
    } else {
      const tokens: string[] = []
      for (let i = 0; i < rawVal.length; i++) {
        const tok = rawVal[i]?.trim()
        if (tok) tokens.push(tok)
      }
      directives.push(tokens.length > 0 ? `${directive} ${tokens.join(' ')}` : directive)
    }
  }
  return directives.length > 0 ? directives.join('; ') : null
}

function serializePermissionsPolicy(value: PermissionsPolicyValue): string | null {
  if (value === false) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  const entries: string[] = []
  for (const [rawKey, rawVal] of Object.entries(value)) {
    const feature = camelToKebab(rawKey).trim()
    if (!feature) continue
    if (typeof rawVal === 'boolean') {
      entries.push(`${feature}=${rawVal ? '*' : '()'}`)
    } else if (typeof rawVal === 'string') {
      const trimmed = rawVal.trim()
      if (trimmed.length > 0) {
        entries.push(`${feature}=${trimmed}`)
      }
    } else {
      const filtered: string[] = []
      for (let i = 0; i < rawVal.length; i++) {
        const item = rawVal[i]?.trim()
        if (item) filtered.push(item)
      }
      if (filtered.length === 0 || (filtered.length === 1 && filtered[0] === 'none')) {
        entries.push(`${feature}=()`)
      } else if (filtered.length === 1 && filtered[0] === '*') {
        entries.push(`${feature}=*`)
      } else {
        const allowlist = filtered.map((item) => {
          if (item === 'self' || item === 'src') return item
          if (item.startsWith('"') && item.endsWith('"')) return item
          return `"${item}"`
        })
        entries.push(`${feature}=(${allowlist.join(' ')})`)
      }
    }
  }
  return entries.length > 0 ? entries.join(', ') : null
}

function buildHeaderPairs(options?: SecurityHeadersOptions): Array<readonly [string, string]> {
  const pairs: Array<readonly [string, string]> = []

  for (let i = 0; i < STANDARD_HEADERS.length; i++) {
    const spec = STANDARD_HEADERS[i]
    if (!spec) continue
    const setting = options?.[spec.option]
    const resolved = setting === undefined ? spec.enabledByDefault : setting
    if (resolved === false) continue
    if (resolved === true) {
      pairs.push([spec.header, spec.defaultValue])
    } else {
      const trimmed = resolved.trim()
      if (trimmed.length > 0) {
        pairs.push([spec.header, trimmed])
      }
    }
  }

  if (options?.contentSecurityPolicy !== undefined) {
    const csp = serializeCsp(options.contentSecurityPolicy)
    if (csp !== null) {
      pairs.push(['content-security-policy', csp])
    }
  }

  if (options?.contentSecurityPolicyReportOnly !== undefined) {
    const cspRo = serializeCsp(options.contentSecurityPolicyReportOnly)
    if (cspRo !== null) {
      pairs.push(['content-security-policy-report-only', cspRo])
    }
  }

  if (options?.permissionsPolicy !== undefined) {
    const perm = serializePermissionsPolicy(options.permissionsPolicy)
    if (perm !== null) {
      pairs.push(['permissions-policy', perm])
    }
  }

  return pairs
}

function applySecurityHeaders(
  result: Payload | Response,
  headerPairs: ReadonlyArray<readonly [string, string]>,
  removePoweredBy: boolean,
): Payload | Response {
  if (isPayload(result)) {
    for (let i = 0; i < headerPairs.length; i++) {
      const pair = headerPairs[i]
      if (pair && !hasPayloadHeader(result, pair[0])) {
        setPayloadHeader(result, pair[0], pair[1])
      }
    }
    if (removePoweredBy) {
      deletePayloadHeader(result, 'x-powered-by')
    }
    return result
  }

  const headers = new Headers(result.headers)
  for (let i = 0; i < headerPairs.length; i++) {
    const pair = headerPairs[i]
    if (pair && !headers.has(pair[0])) {
      headers.set(pair[0], pair[1])
    }
  }
  if (removePoweredBy) {
    headers.delete('x-powered-by')
  }
  return new Response(result.body, { status: result.status, headers })
}

export function securityHeaders(options?: SecurityHeadersOptions): Middleware {
  const headerPairs = buildHeaderPairs(options)
  const removePoweredBy = options?.removePoweredBy ?? true

  if (headerPairs.length === 0 && !removePoweredBy) {
    return (_ctx: Context, next: NextFunction): Promise<Payload | Response> => next()
  }

  const apply = (result: Payload | Response): Payload | Response =>
    applySecurityHeaders(result, headerPairs, removePoweredBy)

  return async (ctx: Context, next: NextFunction): Promise<Payload | Response> => {
    try {
      const result = await next()
      return apply(result)
    } catch (err) {
      ctx._addErrorPostHook(apply)
      throw err
    }
  }
}
