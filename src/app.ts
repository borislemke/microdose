import { createWebFetchHandler, startBunServer } from './adapters/bun.js'
import { startNodeServer } from './adapters/node.js'
import {
  type AdapterOptions,
  type ErrorHandler,
  type NotFoundHandler,
  type Server,
  type ServerHardeningOptions,
  defaultNotFound,
  defaultOnError,
} from './adapters/shared.js'
import { type CompiledRoute, compileRouterTree } from './compiler.js'
import type { RouterConstructor } from './metadata.js'
import type { Middleware } from './middleware.js'
import { RadixRouter } from './router.js'

export interface AppOptions {
  use?: readonly Middleware[]
  strictRouting?: boolean
  notFound?: NotFoundHandler
  onError?: ErrorHandler
  maxBodyBytes?: number
}

export interface ListenOptions extends ServerHardeningOptions {
  port?: number
  hostname?: string
  runtime?: 'auto' | 'bun' | 'node'
}

export interface App {
  readonly routes: readonly CompiledRoute[]
  readonly router: RadixRouter
  fetch(req: Request): Response | Promise<Response>
  listen(options?: ListenOptions): Promise<Server>
}

export function createApp(RootRouter: RouterConstructor, options?: AppOptions): App {
  const routes = compileRouterTree(RootRouter, options?.use ?? [])
  const router = new RadixRouter(
    options?.strictRouting !== undefined ? { strictRouting: options.strictRouting } : undefined,
  )

  for (let i = 0; i < routes.length; i++) {
    const route = routes[i]
    if (route) {
      router.add(route.method, route.path, route.pipeline)
    }
  }

  const adapterOptions: AdapterOptions = {
    notFound: options?.notFound ?? defaultNotFound,
    onError: options?.onError ?? defaultOnError,
    ...(options?.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
  }

  const fetch = createWebFetchHandler(router, adapterOptions)

  return {
    routes,
    router,
    fetch,
    listen(listenOptions?: ListenOptions): Promise<Server> {
      const port = listenOptions?.port ?? 3000
      const hostname = listenOptions?.hostname
      const runtimePref = listenOptions?.runtime ?? 'auto'
      const useBun = runtimePref === 'bun' || (runtimePref === 'auto' && typeof Bun !== 'undefined')
      const hardening: ServerHardeningOptions = {
        ...(listenOptions?.maxBodyBytes !== undefined
          ? { maxBodyBytes: listenOptions.maxBodyBytes }
          : {}),
        ...(listenOptions?.headersTimeoutMs !== undefined
          ? { headersTimeoutMs: listenOptions.headersTimeoutMs }
          : {}),
        ...(listenOptions?.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: listenOptions.requestTimeoutMs }
          : {}),
        ...(listenOptions?.keepAliveTimeoutMs !== undefined
          ? { keepAliveTimeoutMs: listenOptions.keepAliveTimeoutMs }
          : {}),
        ...(listenOptions?.maxRequestsPerSocket !== undefined
          ? { maxRequestsPerSocket: listenOptions.maxRequestsPerSocket }
          : {}),
        ...(listenOptions?.idleTimeoutSec !== undefined
          ? { idleTimeoutSec: listenOptions.idleTimeoutSec }
          : {}),
      }

      if (useBun) {
        return startBunServer(routes, router, adapterOptions, { port, hostname, ...hardening })
      }
      return startNodeServer(router, adapterOptions, { port, hostname, ...hardening })
    },
  }
}

export function serve(
  RootRouter: RouterConstructor,
  options?: AppOptions & ListenOptions,
): Promise<Server> {
  const app = createApp(RootRouter, options)
  return app.listen(options)
}
