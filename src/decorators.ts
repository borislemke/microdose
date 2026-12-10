import type { Payload } from './context.js'
import {
  type AnyContract,
  type AnyContractOperation,
  type ContextOf,
  type HandlerReturnOf,
  isContract,
  isContractOperation,
} from './contract.js'
import {
  type AnyMethod,
  CLASS_MIDDLEWARE,
  type HttpMethod,
  INSTANCE_DECORATORS,
  type InstanceDecoratorCollector,
  META_OWN_MIDDLEWARE,
  META_OWN_ROUTES,
  METHOD_MIDDLEWARE,
  METHOD_ROUTES,
  ROUTER_META,
  type RouteMeta,
  type RouterConstructor,
} from './metadata.js'
import type { Middleware } from './middleware.js'

export interface RouterOptions {
  prefix?: string
  children?: readonly RouterConstructor[]
  use?: readonly Middleware[]
}

export interface HandleOptions {
  readonly validateResponse?: boolean
}

let routerEpoch = 0

type MetadataBag = Record<symbol, unknown>

function getOwnMetaMap<V>(meta: MetadataBag, sym: symbol): Map<string | symbol, V> {
  if (!Object.hasOwn(meta, sym)) {
    meta[sym] = new Map<string | symbol, V>()
  }
  return meta[sym] as Map<string | symbol, V>
}

function collectMetadataChain(meta: object): MetadataBag[] {
  const chain: MetadataBag[] = []
  let cur: object | null = meta
  while (cur !== null && cur !== Object.prototype) {
    chain.push(cur as MetadataBag)
    cur = Object.getPrototypeOf(cur) as object | null
  }
  chain.reverse()
  return chain
}

function getOrCreateInstanceCollector(instance: object): InstanceDecoratorCollector {
  let collector = INSTANCE_DECORATORS.get(instance)
  if (!collector) {
    collector = {
      routesByKey: new Map(),
      middlewareByKey: new Map(),
    }
    INSTANCE_DECORATORS.set(instance, collector)
  }
  return collector
}

function collectPrototypeChain(ctor: RouterConstructor): object[] {
  const chain: object[] = []
  let proto: object | null = ctor.prototype as object | null
  while (proto !== null && proto !== Object.prototype) {
    chain.push(proto)
    proto = Object.getPrototypeOf(proto) as object | null
  }
  // Base class first, derived class last so overrides replace cleanly in declaration order.
  chain.reverse()
  return chain
}

export function Router(
  prefixOrOptions?: string | RouterOptions | AnyContract,
  childrenOrOptions?: readonly RouterConstructor[] | Omit<RouterOptions, 'prefix'>,
) {
  let normalized: RouterOptions
  if (typeof prefixOrOptions === 'string') {
    const extra = Array.isArray(childrenOrOptions)
      ? { children: childrenOrOptions }
      : (childrenOrOptions ?? {})
    normalized = { prefix: prefixOrOptions, ...extra }
  } else if (isContract(prefixOrOptions)) {
    const extra = Array.isArray(childrenOrOptions)
      ? { children: childrenOrOptions }
      : (childrenOrOptions ?? {})
    normalized = { prefix: prefixOrOptions.prefix, ...extra }
  } else {
    normalized = prefixOrOptions ?? {}
  }

  return <T extends RouterConstructor>(value: T, context: ClassDecoratorContext<T>): void => {
    if (context.kind !== 'class') {
      throw new TypeError('@Router can only decorate classes')
    }

    const routes: RouteMeta[] = []
    const methodMiddleware = new Map<string | symbol, readonly Middleware[]>()
    const routesByKey = new Map<string | symbol, readonly RouteMeta[]>()
    const mwByKey = new Map<string | symbol, readonly Middleware[]>()

    const metaObj = context.metadata as object | undefined
    if (metaObj && typeof metaObj === 'object') {
      // Native Stage 3 metadata chain (Bun 1.3+ / runtimes with Symbol.metadata)
      const metaChain = collectMetadataChain(metaObj)
      for (let c = 0; c < metaChain.length; c++) {
        const bag = metaChain[c]
        if (!bag) continue
        if (Object.hasOwn(bag, META_OWN_ROUTES)) {
          const ownRoutes = bag[META_OWN_ROUTES] as Map<string | symbol, RouteMeta[]>
          for (const [key, list] of ownRoutes) {
            routesByKey.set(key, list)
          }
        }
        if (Object.hasOwn(bag, META_OWN_MIDDLEWARE)) {
          const ownMw = bag[META_OWN_MIDDLEWARE] as Map<string | symbol, Middleware[]>
          for (const [key, list] of ownMw) {
            mwByKey.set(key, list.slice())
          }
        }
      }
    } else {
      // Fallback prototype scan for tsc-lowered runtimes without Symbol.metadata
      const chain = collectPrototypeChain(value)
      for (let c = 0; c < chain.length; c++) {
        const proto = chain[c]
        if (!proto) continue
        const keys = Reflect.ownKeys(proto)
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i]
          if (key === undefined || key === 'constructor') continue
          const desc = Object.getOwnPropertyDescriptor(proto, key)
          if (!desc || typeof desc.value !== 'function') continue
          const fn = desc.value as AnyMethod
          const fnRoutes = METHOD_ROUTES.get(fn)
          if (fnRoutes && fnRoutes.length > 0) {
            routesByKey.set(key, fnRoutes)
          }
          const fnMw = METHOD_MIDDLEWARE.get(fn)
          if (fnMw && fnMw.length > 0) {
            mwByKey.set(key, fnMw.slice())
          }
        }
      }
    }

    for (const fnRoutes of routesByKey.values()) {
      for (let r = 0; r < fnRoutes.length; r++) {
        const route = fnRoutes[r]
        if (route) routes.push(route)
      }
    }

    for (const [key, fnMw] of mwByKey) {
      methodMiddleware.set(key, fnMw)
    }

    // Class-level @Use placed below @Router runs first and stores on CLASS_MIDDLEWARE.
    const innerClassMw = CLASS_MIDDLEWARE.get(value) ?? []
    const configMw = normalized.use ?? []
    const combinedMiddleware = [...configMw, ...innerClassMw]

    ROUTER_META.set(value, {
      prefix: normalized.prefix ?? '',
      children: (normalized.children ?? []).slice(),
      middleware: combinedMiddleware,
      routes,
      methodMiddleware,
    })

    routerEpoch++
  }
}

interface MethodDecoratorContextLike {
  readonly name: string | symbol
  readonly metadata: DecoratorMetadata | undefined
  addInitializer(initializer: (this: unknown) => void): void
}

function registerMethodRoute(
  fn: AnyMethod,
  context: MethodDecoratorContextLike,
  route: RouteMeta,
): void {
  let list = METHOD_ROUTES.get(fn)
  if (!list) {
    list = []
    METHOD_ROUTES.set(fn, list)
  }
  // Outer decorators run after inner decorators; unshift preserves top-to-bottom order on a method.
  list.unshift(route)

  const metaObj = context.metadata as MetadataBag | undefined
  if (metaObj && typeof metaObj === 'object') {
    const ownRoutes = getOwnMetaMap<RouteMeta[]>(metaObj, META_OWN_ROUTES)
    let ownList = ownRoutes.get(context.name)
    if (!ownList) {
      ownList = []
      ownRoutes.set(context.name, ownList)
    }
    ownList.unshift(route)
  } else {
    // When Symbol.metadata is absent (tsc-lowered Node), use per-class addInitializer
    // so routes survive wrapping Stage 3 method decorators and subclass overrides.
    const epoch = routerEpoch
    context.addInitializer(function () {
      const collector = getOrCreateInstanceCollector(this as object)
      let entries = collector.routesByKey.get(context.name)
      if (!entries) {
        entries = []
        collector.routesByKey.set(context.name, entries)
      }
      entries.push({ fn, epoch, route })
    })
  }
}

function createMethodDecorator(method: HttpMethod, decoratorName: string) {
  return (path = '/') => {
    return <This, Args extends unknown[], Return>(
      value: (this: This, ...args: Args) => Return,
      context: ClassMethodDecoratorContext<This, (this: This, ...args: Args) => Return>,
    ): void => {
      if (context.kind !== 'method') {
        throw new TypeError(`@${decoratorName} can only decorate methods`)
      }
      registerMethodRoute(
        value as unknown as AnyMethod,
        context as unknown as MethodDecoratorContextLike,
        {
          method,
          path,
          propertyKey: context.name,
        },
      )
    }
  }
}

export function Handle<TOp extends AnyContractOperation>(operation: TOp, options?: HandleOptions) {
  if (!isContractOperation(operation)) {
    throw new TypeError('@Handle requires a contract operation created with route.<method>()')
  }
  const validateResponse = options?.validateResponse ?? false

  return <
    This,
    Ret extends
      | HandlerReturnOf<TOp>
      | Payload
      | Response
      | Promise<HandlerReturnOf<TOp> | Payload | Response>,
  >(
    value: (this: This, ctx: ContextOf<TOp>) => Ret,
    context: ClassMethodDecoratorContext<This, (this: This, ctx: ContextOf<TOp>) => Ret>,
  ): void => {
    if (context.kind !== 'method') {
      throw new TypeError('@Handle can only decorate methods')
    }
    registerMethodRoute(
      value as unknown as AnyMethod,
      context as unknown as MethodDecoratorContextLike,
      {
        method: operation.method,
        path: operation.path,
        propertyKey: context.name,
        contract: { operation, validateResponse },
      },
    )
  }
}

export const Get = createMethodDecorator('GET', 'Get')
export const Post = createMethodDecorator('POST', 'Post')
export const Put = createMethodDecorator('PUT', 'Put')
export const Patch = createMethodDecorator('PATCH', 'Patch')
export const Delete = createMethodDecorator('DELETE', 'Delete')
export const Head = createMethodDecorator('HEAD', 'Head')
export const Options = createMethodDecorator('OPTIONS', 'Options')
export const All = createMethodDecorator('ALL', 'All')

export function Use(...middlewares: Middleware[]) {
  return <T>(value: T, context: ClassDecoratorContext | ClassMethodDecoratorContext): void => {
    if (context.kind === 'method') {
      const fn = value as unknown as AnyMethod
      const copied = middlewares.slice()
      const existing = METHOD_MIDDLEWARE.get(fn) ?? []
      // Outer decorator executes after inner decorator, so prepend to run top-to-bottom.
      METHOD_MIDDLEWARE.set(fn, [...copied, ...existing])

      const metaObj = context.metadata as MetadataBag | undefined
      if (metaObj && typeof metaObj === 'object') {
        const ownMw = getOwnMetaMap<Middleware[]>(metaObj, META_OWN_MIDDLEWARE)
        const existingOwn = ownMw.get(context.name) ?? []
        ownMw.set(context.name, [...copied, ...existingOwn])
      } else {
        const epoch = routerEpoch
        context.addInitializer(function () {
          const collector = getOrCreateInstanceCollector(this as object)
          let entries = collector.middlewareByKey.get(context.name)
          if (!entries) {
            entries = []
            collector.middlewareByKey.set(context.name, entries)
          }
          entries.push({ fn, epoch, middlewares: copied })
        })
      }
      return
    }

    if (context.kind === 'class') {
      const ctor = value as unknown as RouterConstructor
      const existingMeta = ROUTER_META.get(ctor)
      if (existingMeta) {
        // @Use was placed above @Router, so prepend outer middleware.
        ROUTER_META.set(ctor, {
          ...existingMeta,
          middleware: [...middlewares, ...existingMeta.middleware],
        })
      } else {
        // @Use was placed below @Router, so stash on CLASS_MIDDLEWARE for @Router to merge.
        const existing = CLASS_MIDDLEWARE.get(ctor) ?? []
        CLASS_MIDDLEWARE.set(ctor, [...middlewares, ...existing])
      }
      return
    }

    throw new TypeError('@Use can only decorate classes or methods')
  }
}
