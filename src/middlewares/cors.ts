import {
  type Context,
  type Payload,
  getPayloadHeader,
  isPayload,
  setPayloadHeader,
} from '../context.js'
import { type Middleware, type NextFunction, markPreflightMiddleware } from '../middleware.js'

export type CorsOrigin =
  | string
  | boolean
  | RegExp
  | readonly (string | RegExp)[]
  | ((
      origin: string,
      ctx: Context,
    ) => string | boolean | null | undefined | Promise<string | boolean | null | undefined>)

export interface CorsOptions {
  readonly origin?: CorsOrigin
  readonly methods?: readonly string[]
  readonly allowedHeaders?: readonly string[]
  readonly exposedHeaders?: readonly string[]
  readonly credentials?: boolean
  readonly maxAge?: number
}

const DEFAULT_METHODS = ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE'] as const

function appendVaryValue(existing: string | null, token: string): string {
  if (!existing) return token
  if (existing === '*') return '*'
  const lower = token.toLowerCase()
  const parts = existing.split(',')
  for (let i = 0; i < parts.length; i++) {
    if (parts[i]?.trim().toLowerCase() === lower) return existing
  }
  return `${existing}, ${token}`
}

function testOriginRegex(re: RegExp, origin: string): boolean {
  if (re.global || re.sticky) {
    re.lastIndex = 0
  }
  return re.test(origin)
}

async function resolveOrigin(
  config: CorsOrigin,
  reqOrigin: string | null,
  ctx: Context,
  credentials: boolean,
): Promise<{ allowOrigin: string | null; varyOrigin: boolean }> {
  if (config === false) {
    return { allowOrigin: null, varyOrigin: false }
  }
  if (config === '*') {
    if (credentials) {
      return reqOrigin
        ? { allowOrigin: reqOrigin, varyOrigin: true }
        : { allowOrigin: null, varyOrigin: true }
    }
    return { allowOrigin: '*', varyOrigin: false }
  }
  if (config === true) {
    return reqOrigin
      ? { allowOrigin: reqOrigin, varyOrigin: true }
      : { allowOrigin: null, varyOrigin: true }
  }
  if (typeof config === 'string') {
    if (!reqOrigin) return { allowOrigin: config, varyOrigin: true }
    return reqOrigin === config
      ? { allowOrigin: config, varyOrigin: true }
      : { allowOrigin: null, varyOrigin: true }
  }
  if (config instanceof RegExp) {
    return reqOrigin && testOriginRegex(config, reqOrigin)
      ? { allowOrigin: reqOrigin, varyOrigin: true }
      : { allowOrigin: null, varyOrigin: true }
  }
  if (Array.isArray(config)) {
    if (!reqOrigin) return { allowOrigin: null, varyOrigin: true }
    for (let i = 0; i < config.length; i++) {
      const entry = config[i]
      if (typeof entry === 'string' && entry === reqOrigin) {
        return { allowOrigin: reqOrigin, varyOrigin: true }
      }
      if (entry instanceof RegExp && testOriginRegex(entry, reqOrigin)) {
        return { allowOrigin: reqOrigin, varyOrigin: true }
      }
    }
    return { allowOrigin: null, varyOrigin: true }
  }
  if (typeof config === 'function') {
    if (!reqOrigin) return { allowOrigin: null, varyOrigin: true }
    const out = await config(reqOrigin, ctx)
    if (out === true) return { allowOrigin: reqOrigin, varyOrigin: true }
    if (typeof out === 'string' && out.length > 0) return { allowOrigin: out, varyOrigin: true }
    return { allowOrigin: null, varyOrigin: true }
  }
  return { allowOrigin: null, varyOrigin: false }
}

function applyHeadersToResult(
  result: Payload | Response,
  headersToSet: ReadonlyArray<readonly [string, string]>,
  varyTokens: readonly string[],
): Payload | Response {
  if (isPayload(result)) {
    for (let i = 0; i < headersToSet.length; i++) {
      const pair = headersToSet[i]
      if (pair) setPayloadHeader(result, pair[0], pair[1])
    }
    if (varyTokens.length > 0) {
      let current = getPayloadHeader(result, 'vary')
      for (let i = 0; i < varyTokens.length; i++) {
        const tok = varyTokens[i]
        if (tok) current = appendVaryValue(current, tok)
      }
      if (current !== null) setPayloadHeader(result, 'vary', current)
    }
    return result
  }

  const headers = new Headers(result.headers)
  for (let i = 0; i < headersToSet.length; i++) {
    const pair = headersToSet[i]
    if (pair) headers.set(pair[0], pair[1])
  }
  if (varyTokens.length > 0) {
    let current = headers.get('vary')
    for (let i = 0; i < varyTokens.length; i++) {
      const tok = varyTokens[i]
      if (tok) current = appendVaryValue(current, tok)
    }
    if (current !== null) headers.set('vary', current)
  }
  return new Response(result.body, { status: result.status, headers })
}

export function cors(options?: CorsOptions): Middleware {
  const originCfg: CorsOrigin = options?.origin ?? '*'
  const methodsHeader = (options?.methods ?? DEFAULT_METHODS).join(', ')
  const allowedHeadersHeader = options?.allowedHeaders?.join(', ')
  const exposedHeadersHeader = options?.exposedHeaders?.join(', ')
  const credentials = options?.credentials ?? false
  const maxAge = options?.maxAge

  const mw: Middleware = async (ctx: Context, next: NextFunction): Promise<Payload | Response> => {
    const reqOrigin = ctx.getLower('origin')
    const { allowOrigin, varyOrigin } = await resolveOrigin(originCfg, reqOrigin, ctx, credentials)

    const isPreflight =
      ctx.method === 'OPTIONS' &&
      reqOrigin !== null &&
      ctx.getLower('access-control-request-method') !== null

    if (isPreflight) {
      if (varyOrigin) ctx.vary('Origin')
      ctx.vary('Access-Control-Request-Method')
      if (allowedHeadersHeader === undefined) {
        ctx.vary('Access-Control-Request-Headers')
      }

      if (allowOrigin !== null) {
        ctx.set('access-control-allow-origin', allowOrigin)
        if (credentials) ctx.set('access-control-allow-credentials', 'true')
        ctx.set('access-control-allow-methods', methodsHeader)
        const reqHeaders = ctx.getLower('access-control-request-headers')
        const allowHdrs = allowedHeadersHeader ?? reqHeaders
        if (allowHdrs) {
          ctx.set('access-control-allow-headers', allowHdrs)
        }
        if (maxAge !== undefined) {
          ctx.set('access-control-max-age', String(maxAge))
        }
      }
      return ctx.empty(204)
    }

    const headersToSet: Array<[string, string]> = []
    if (allowOrigin !== null) {
      headersToSet.push(['access-control-allow-origin', allowOrigin])
      if (credentials) {
        headersToSet.push(['access-control-allow-credentials', 'true'])
      }
      if (exposedHeadersHeader) {
        headersToSet.push(['access-control-expose-headers', exposedHeadersHeader])
      }
    }

    const varyTokens = varyOrigin ? ['Origin'] : []

    try {
      const result = await next()
      if (headersToSet.length === 0 && varyTokens.length === 0) {
        return result
      }
      return applyHeadersToResult(result, headersToSet, varyTokens)
    } catch (err) {
      if (headersToSet.length > 0 || varyTokens.length > 0) {
        ctx._addErrorPostHook((res) => applyHeadersToResult(res, headersToSet, varyTokens))
      }
      throw err
    }
  }

  return markPreflightMiddleware(mw)
}
