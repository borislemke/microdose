import type { AnyContractOperation } from './contract.js'
import type { Middleware } from './middleware.js'

export type RouterConstructor = new () => object
export type AnyMethod = (...args: never[]) => unknown

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS' | 'ALL'

export interface ContractRouteBinding {
  readonly operation: AnyContractOperation
  readonly validateResponse: boolean
}

export interface RouteMeta {
  readonly method: HttpMethod
  readonly path: string
  readonly propertyKey: string | symbol
  readonly contract?: ContractRouteBinding
}

export interface RouterMeta {
  readonly prefix: string
  readonly children: readonly RouterConstructor[]
  readonly middleware: readonly Middleware[]
  readonly routes: readonly RouteMeta[]
  readonly methodMiddleware: ReadonlyMap<string | symbol, readonly Middleware[]>
}

export interface InstanceRouteEntry {
  readonly fn: AnyMethod
  readonly epoch: number
  readonly route: RouteMeta
}

export interface InstanceMiddlewareEntry {
  readonly fn: AnyMethod
  readonly epoch: number
  readonly middlewares: readonly Middleware[]
}

export interface InstanceDecoratorCollector {
  readonly routesByKey: Map<string | symbol, InstanceRouteEntry[]>
  readonly middlewareByKey: Map<string | symbol, InstanceMiddlewareEntry[]>
}

export const META_OWN_ROUTES = Symbol('microdose.metaOwnRoutes')
export const META_OWN_MIDDLEWARE = Symbol('microdose.metaOwnMiddleware')

export const ROUTER_META = new WeakMap<RouterConstructor, RouterMeta>()
export const METHOD_ROUTES = new WeakMap<AnyMethod, RouteMeta[]>()
export const METHOD_MIDDLEWARE = new WeakMap<AnyMethod, Middleware[]>()
export const CLASS_MIDDLEWARE = new WeakMap<RouterConstructor, Middleware[]>()
export const INSTANCE_DECORATORS = new WeakMap<object, InstanceDecoratorCollector>()
