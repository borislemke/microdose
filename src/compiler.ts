import { type Context, type HandlerResult, isPayload } from './context.js'
import { HttpError, validationError } from './errors.js'
import {
  type AnyMethod,
  type ContractRouteBinding,
  type HttpMethod,
  INSTANCE_DECORATORS,
  type InstanceDecoratorCollector,
  ROUTER_META,
  type RouteMeta,
  type RouterConstructor,
} from './metadata.js'
import {
  type CompiledPipeline,
  type Middleware,
  type RouteHandler,
  composePipeline,
  isPreflightMiddleware,
} from './middleware.js'
import type { ValidationIssue } from './problem_types.js'
import { validateSchema } from './schema.js'
import { normalizePath } from './url.js'

const utf8Decoder = new TextDecoder()

function wrapContractHandler(handler: RouteHandler, binding: ContractRouteBinding): RouteHandler {
  const { operation, validateResponse } = binding
  const { spec } = operation

  return async (ctx: Context): Promise<HandlerResult> => {
    const issues: ValidationIssue[] = []
    const validated: {
      params?: unknown
      query?: unknown
      body?: unknown
      headers?: unknown
    } = {}

    if (spec.params) {
      const res = await validateSchema(spec.params, ctx.params, ['params'])
      if (res.ok) {
        validated.params = res.value
      } else {
        issues.push(...res.issues)
      }
    }

    if (spec.query) {
      const res = await validateSchema(spec.query, ctx.query, ['query'])
      if (res.ok) {
        validated.query = res.value
      } else {
        issues.push(...res.issues)
      }
    }

    if (spec.headers) {
      const res = await validateSchema(spec.headers, ctx.headers, ['headers'])
      if (res.ok) {
        validated.headers = res.value
      } else {
        issues.push(...res.issues)
      }
    }

    if (spec.body) {
      let rawBytes: Uint8Array
      try {
        rawBytes = await ctx.rawBody()
      } catch (err) {
        if (err instanceof HttpError && err.status === 413) {
          throw err
        }
        throw err
      }

      if (rawBytes.byteLength === 0) {
        const res = await validateSchema(spec.body, undefined, ['body'])
        if (res.ok) {
          validated.body = res.value
        } else {
          issues.push(...res.issues)
        }
      } else {
        let parsedBody: unknown
        try {
          parsedBody = await ctx.readJson()
        } catch (err) {
          if (err instanceof HttpError && err.status === 413) {
            throw err
          }
          if (issues.length === 0) {
            throw err
          }
          issues.push({ path: ['body'], message: 'Invalid JSON body' })
          throw validationError(issues)
        }
        const res = await validateSchema(spec.body, parsedBody, ['body'])
        if (res.ok) {
          validated.body = res.value
        } else {
          issues.push(...res.issues)
        }
      }
    }

    if (issues.length > 0) {
      throw validationError(issues)
    }

    ctx._applyValidated(validated)

    if (spec.status !== undefined) {
      ctx.status(spec.status)
    }

    let result = await handler(ctx)

    if (validateResponse && spec.response) {
      if (result instanceof Response) {
        if (
          result.status >= 200 &&
          result.status < 300 &&
          result.status !== 204 &&
          result.status !== 304
        ) {
          const ct = result.headers.get('content-type') ?? ''
          const rawText = result.body === null ? '' : await result.text()
          let decoded: unknown
          if (ct.includes('json')) {
            try {
              decoded = rawText.length === 0 ? undefined : JSON.parse(rawText)
            } catch {
              throw new HttpError(500, 'Response validation failed', undefined, {
                code: 'RESPONSE_VALIDATION_ERROR',
                issues: [{ path: ['response'], message: 'Response body is not valid JSON' }],
              })
            }
          } else {
            decoded = result.body === null ? undefined : rawText
          }
          const checked = await validateSchema(spec.response, decoded, ['response'])
          if (!checked.ok) {
            throw new HttpError(500, 'Response validation failed', undefined, {
              code: 'RESPONSE_VALIDATION_ERROR',
              issues: checked.issues,
            })
          }
          const headers = new Headers(result.headers)
          headers.delete('content-length')
          const nextBody = ct.includes('json')
            ? (JSON.stringify(checked.value) ?? 'null')
            : typeof checked.value === 'string'
              ? checked.value
              : rawText
          result = new Response(nextBody, { status: result.status, headers })
        }
      } else if (isPayload(result)) {
        if (
          result.status >= 200 &&
          result.status < 300 &&
          result.status !== 204 &&
          result.status !== 304
        ) {
          const isJson = result.contentType?.includes('json') ?? false
          let decoded: unknown
          if (isJson) {
            const rawText =
              typeof result.body === 'string'
                ? result.body
                : result.body instanceof Uint8Array
                  ? utf8Decoder.decode(result.body)
                  : ''
            try {
              decoded = rawText.length === 0 ? undefined : JSON.parse(rawText)
            } catch {
              throw new HttpError(500, 'Response validation failed', undefined, {
                code: 'RESPONSE_VALIDATION_ERROR',
                issues: [{ path: ['response'], message: 'Response body is not valid JSON' }],
              })
            }
          } else {
            decoded =
              result.body === null
                ? undefined
                : typeof result.body === 'string'
                  ? result.body
                  : utf8Decoder.decode(result.body)
          }
          const checked = await validateSchema(spec.response, decoded, ['response'])
          if (!checked.ok) {
            throw new HttpError(500, 'Response validation failed', undefined, {
              code: 'RESPONSE_VALIDATION_ERROR',
              issues: checked.issues,
            })
          }
          if (isJson) {
            result.body = JSON.stringify(checked.value) ?? 'null'
            result.byteLength = -1
          }
        }
      } else {
        const checked = await validateSchema(spec.response, result, ['response'])
        if (!checked.ok) {
          throw new HttpError(500, 'Response validation failed', undefined, {
            code: 'RESPONSE_VALIDATION_ERROR',
            issues: checked.issues,
          })
        }
        result = checked.value as HandlerResult
      }
    }

    return result
  }
}

export interface CompiledRoute {
  readonly method: HttpMethod
  readonly path: string
  readonly rawHandler: RouteHandler
  readonly middleware: readonly Middleware[]
  readonly pipeline: CompiledPipeline
}

function buildProtoDepthMap(ctor: RouterConstructor): Map<AnyMethod, number> {
  const chain: object[] = []
  let proto: object | null = ctor.prototype as object | null
  while (proto !== null && proto !== Object.prototype) {
    chain.push(proto)
    proto = Object.getPrototypeOf(proto) as object | null
  }
  chain.reverse()
  const depthMap = new Map<AnyMethod, number>()
  for (let depth = 0; depth < chain.length; depth++) {
    const p = chain[depth]
    if (!p) continue
    const keys = Reflect.ownKeys(p)
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]
      if (key === undefined || key === 'constructor') continue
      const desc = Object.getOwnPropertyDescriptor(p, key)
      if (desc && typeof desc.value === 'function') {
        depthMap.set(desc.value as AnyMethod, depth)
      }
    }
  }
  return depthMap
}

function resolveInstanceMetadata(
  RouterClass: RouterConstructor,
  collector: InstanceDecoratorCollector,
): { routes: RouteMeta[]; methodMiddleware: Map<string | symbol, readonly Middleware[]> } {
  const depthMap = buildProtoDepthMap(RouterClass)
  const routes: RouteMeta[] = []
  const methodMiddleware = new Map<string | symbol, readonly Middleware[]>()

  for (const entries of collector.routesByKey.values()) {
    let resolved: RouteMeta[] = []
    let lastEpoch = -1
    let lastDepth = -1

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (!entry) continue
      const depth = depthMap.get(entry.fn) ?? -1
      const isOverride =
        resolved.length > 0 &&
        (entry.epoch !== lastEpoch || (lastDepth !== -1 && depth !== lastDepth))
      if (isOverride) {
        resolved = [entry.route]
      } else {
        resolved.unshift(entry.route)
      }
      lastEpoch = entry.epoch
      if (depth !== -1) lastDepth = depth
    }

    for (let i = 0; i < resolved.length; i++) {
      const r = resolved[i]
      if (r) routes.push(r)
    }
  }

  for (const [key, entries] of collector.middlewareByKey) {
    let resolved: Middleware[] = []
    let lastEpoch = -1
    let lastDepth = -1

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (!entry) continue
      const depth = depthMap.get(entry.fn) ?? -1
      const isOverride =
        resolved.length > 0 &&
        (entry.epoch !== lastEpoch || (lastDepth !== -1 && depth !== lastDepth))
      if (isOverride) {
        resolved = [...entry.middlewares]
      } else {
        resolved = [...entry.middlewares, ...resolved]
      }
      lastEpoch = entry.epoch
      if (depth !== -1) lastDepth = depth
    }

    if (resolved.length > 0) {
      methodMiddleware.set(key, resolved)
    }
  }

  return { routes, methodMiddleware }
}

export function compileRouterTrees(
  RootRouters: readonly RouterConstructor[],
  globalMiddleware: readonly Middleware[] = [],
): CompiledRoute[] {
  const compiled: CompiledRoute[] = []
  const ancestors = new Set<RouterConstructor>()

  function visit(
    RouterClass: RouterConstructor,
    parentPrefix: string,
    inheritedMiddleware: readonly Middleware[],
  ): void {
    const meta = ROUTER_META.get(RouterClass)
    if (!meta) {
      throw new Error(
        `Class "${RouterClass.name || '<anonymous>'}" is missing the @Router() decorator`,
      )
    }

    if (ancestors.has(RouterClass)) {
      throw new Error(
        `Circular router dependency detected involving "${RouterClass.name || '<anonymous>'}"`,
      )
    }

    ancestors.add(RouterClass)

    const instance = new RouterClass() as Record<string | symbol, unknown>
    const collector = INSTANCE_DECORATORS.get(instance)
    const resolved = collector
      ? resolveInstanceMetadata(RouterClass, collector)
      : { routes: meta.routes, methodMiddleware: meta.methodMiddleware }

    const routerPrefix = meta.prefix ? normalizePath(parentPrefix, meta.prefix) : parentPrefix
    const routerMiddleware =
      meta.middleware.length > 0
        ? [...inheritedMiddleware, ...meta.middleware]
        : inheritedMiddleware

    for (let i = 0; i < resolved.routes.length; i++) {
      const route = resolved.routes[i]
      if (!route) continue

      const fn = instance[route.propertyKey]
      if (typeof fn !== 'function') {
        throw new Error(
          `Route handler "${String(route.propertyKey)}" on "${RouterClass.name}" is not a function`,
        )
      }

      const boundHandler = fn.bind(instance) as RouteHandler
      const effectiveHandler = route.contract
        ? wrapContractHandler(boundHandler, route.contract)
        : boundHandler
      const methodMw = resolved.methodMiddleware.get(route.propertyKey)
      const fullMiddleware =
        methodMw && methodMw.length > 0 ? [...routerMiddleware, ...methodMw] : routerMiddleware

      const fullPath = normalizePath(routerPrefix, route.path)
      const pipeline = composePipeline(fullMiddleware, effectiveHandler)

      compiled.push({
        method: route.method,
        path: fullPath,
        rawHandler: effectiveHandler,
        middleware: fullMiddleware,
        pipeline,
      })
    }

    for (let i = 0; i < meta.children.length; i++) {
      const ChildRouter = meta.children[i]
      if (ChildRouter) {
        visit(ChildRouter, routerPrefix, routerMiddleware)
      }
    }

    ancestors.delete(RouterClass)
  }

  for (let i = 0; i < RootRouters.length; i++) {
    const RootRouter = RootRouters[i]
    if (RootRouter) {
      visit(RootRouter, '', globalMiddleware)
    }
  }

  // Synthesize OPTIONS routes once across ALL compiled routers for paths protected by
  // CORS/preflight middleware when no explicit OPTIONS or ALL handler exists on that path.
  const explicitOptionsPaths = new Set<string>()
  const preflightPaths = new Map<
    string,
    { middleware: readonly Middleware[]; methods: Set<string> }
  >()

  for (let i = 0; i < compiled.length; i++) {
    const r = compiled[i]
    if (!r) continue
    if (r.method === 'OPTIONS' || r.method === 'ALL') {
      explicitOptionsPaths.add(r.path)
      continue
    }
    let lastPreflightIdx = -1
    for (let m = 0; m < r.middleware.length; m++) {
      const mw = r.middleware[m]
      if (mw && isPreflightMiddleware(mw)) {
        lastPreflightIdx = m
      }
    }
    if (lastPreflightIdx === -1) continue

    let entry = preflightPaths.get(r.path)
    if (!entry) {
      entry = {
        middleware: r.middleware.slice(0, lastPreflightIdx + 1),
        methods: new Set<string>(),
      }
      preflightPaths.set(r.path, entry)
    }
    entry.methods.add(r.method)
    if (r.method === 'GET') entry.methods.add('HEAD')
  }

  for (const [path, info] of preflightPaths) {
    if (explicitOptionsPaths.has(path)) continue
    info.methods.add('OPTIONS')
    const allowHeader = Array.from(info.methods).join(', ')
    const rawHandler: RouteHandler = (ctx) => ctx.set('allow', allowHeader).empty(204)
    const pipeline = composePipeline(info.middleware, rawHandler)
    compiled.push({
      method: 'OPTIONS',
      path,
      rawHandler,
      middleware: info.middleware,
      pipeline,
    })
  }

  return compiled
}

export function compileRouterTree(
  RootRouter: RouterConstructor,
  globalMiddleware: readonly Middleware[] = [],
): CompiledRoute[] {
  return compileRouterTrees([RootRouter], globalMiddleware)
}
