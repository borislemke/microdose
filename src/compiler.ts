import {
  type AnyMethod,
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
} from './middleware.js'
import { normalizePath } from './url.js'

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

export function compileRouterTree(
  RootRouter: RouterConstructor,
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
      const methodMw = resolved.methodMiddleware.get(route.propertyKey)
      const fullMiddleware =
        methodMw && methodMw.length > 0 ? [...routerMiddleware, ...methodMw] : routerMiddleware

      const fullPath = normalizePath(routerPrefix, route.path)
      const pipeline = composePipeline(fullMiddleware, boundHandler)

      compiled.push({
        method: route.method,
        path: fullPath,
        rawHandler: boundHandler,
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

  visit(RootRouter, '', globalMiddleware)
  return compiled
}
