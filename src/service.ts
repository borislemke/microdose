import { createWebFetchHandler, startBunServer } from './adapters/bun.js'
import { startNodeServer } from './adapters/node.js'
import type {
  AdapterOptions,
  ErrorHandler,
  NotFoundHandler,
  Server,
  ServerCloseOptions,
  ServerHardeningOptions,
} from './adapters/shared.js'
import type { App, ListenOptions } from './app.js'
import { type CompiledRoute, compileRouterTrees } from './compiler.js'
import type { Context, Payload } from './context.js'
import type { AnyContract } from './contract.js'
import { type LogLevel, type Logger, createLogger, requestLogger } from './logger.js'
import type { RouterConstructor } from './metadata.js'
import { type Middleware, composePipeline } from './middleware.js'
import { type OpenApiDocument, type OpenApiInfo, generateOpenApi } from './openapi.js'
import { ProbeController, type ReadinessCheck } from './probes.js'
import { problemErrorHandler } from './problem.js'
import { RadixRouter } from './router.js'
import { type TraceContextOptions, traceContext } from './trace.js'
import { normalizePath } from './url.js'

export type ShutdownSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP' | 'SIGQUIT' | (string & {})

export interface ServiceProbesOptions {
  readonly healthPath?: string
  readonly readyPath?: string
  readonly startupPath?: string
  readonly readinessChecks?: readonly ReadinessCheck[]
}

export interface ServiceOpenApiOptions {
  readonly path?: string
  readonly info?: Partial<OpenApiInfo>
}

export interface ServiceLoggingOptions {
  readonly logger?: Logger
  readonly level?: LogLevel
  readonly ignorePaths?: readonly string[]
}

export interface ServiceErrorsOptions {
  readonly exposeInternalErrors?: boolean
  readonly onError?: ErrorHandler
}

export interface ServiceShutdownOptions {
  readonly signals?: false | readonly ShutdownSignal[]
  readonly preStopDelayMs?: number
  readonly drainTimeoutMs?: number
  readonly forceExitTimeoutMs?: number
}

export interface ServiceHooks {
  readonly onStart?: readonly (() => void | Promise<void>)[]
  readonly onReady?: readonly ((server: Server) => void | Promise<void>)[]
  readonly onShutdown?: readonly ((signal?: string) => void | Promise<void>)[]
}

export interface ServiceOptions {
  readonly name: string
  readonly version?: string
  readonly routes: RouterConstructor | readonly RouterConstructor[]
  readonly contracts?: readonly AnyContract[]
  readonly use?: readonly Middleware[]
  readonly probes?: false | ServiceProbesOptions
  readonly openapi?: false | ServiceOpenApiOptions
  readonly logging?: false | ServiceLoggingOptions
  readonly tracing?: false | TraceContextOptions
  readonly errors?: ServiceErrorsOptions
  readonly limits?: ServerHardeningOptions
  readonly shutdown?: ServiceShutdownOptions
  readonly hooks?: ServiceHooks
  readonly strictRouting?: boolean
  readonly notFound?: NotFoundHandler
}

export interface RunningService extends Server {
  readonly service: ServiceApp
  readonly logger: Logger
  readonly probes: ProbeController
  shutdown(reason?: string, closeOpts?: ServerCloseOptions): Promise<void>
}

export interface ServiceApp extends App {
  readonly name: string
  readonly version: string | undefined
  readonly logger: Logger
  readonly probes: ProbeController
  readonly openApiDocument: OpenApiDocument | undefined
  start(listenOptions?: ListenOptions): Promise<RunningService>
  shutdown(reason?: string, closeOpts?: ServerCloseOptions): Promise<void>
}

const DEFAULT_SERVICE_LIMITS: Required<ServerHardeningOptions> = {
  maxBodyBytes: 1_048_576,
  headersTimeoutMs: 60_000,
  requestTimeoutMs: 30_000,
  keepAliveTimeoutMs: 55_000,
  maxRequestsPerSocket: 1_000,
  idleTimeoutSec: 10,
}

const DEFAULT_SIGNALS: readonly ShutdownSignal[] = ['SIGTERM', 'SIGINT']

function defaultServiceNotFound(ctx: Context): Payload {
  const trace = ctx.locals.trace as { traceId?: string; requestId?: string } | undefined
  const reqId = typeof ctx.locals.requestId === 'string' ? ctx.locals.requestId : trace?.requestId
  return ctx.problem({
    status: 404,
    detail: `Route ${ctx.method} ${ctx.path} not found`,
    ...(trace?.traceId !== undefined ? { traceId: trace.traceId } : {}),
    ...(reqId !== undefined ? { requestId: reqId } : {}),
  })
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export function createService(options: ServiceOptions): ServiceApp {
  const name = options.name
  const version = options.version

  const logger =
    options.logging === false
      ? createLogger({ service: name, level: 'silent' })
      : (options.logging?.logger ??
        createLogger({
          service: name,
          ...(options.logging?.level !== undefined ? { level: options.logging.level } : {}),
        }))

  const probesEnabled = options.probes !== false
  const healthPath =
    probesEnabled && options.probes?.healthPath
      ? normalizePath(options.probes.healthPath)
      : '/healthz'
  const readyPath =
    probesEnabled && options.probes?.readyPath ? normalizePath(options.probes.readyPath) : '/readyz'
  const startupPath =
    probesEnabled && options.probes?.startupPath
      ? normalizePath(options.probes.startupPath)
      : '/startupz'

  const probes = new ProbeController({
    service: name,
    ...(version !== undefined ? { version } : {}),
    ...(probesEnabled && options.probes?.readinessChecks !== undefined
      ? { checks: options.probes.readinessChecks }
      : {}),
  })

  // Build global middleware chain: traceContext -> requestLogger -> user middlewares
  const globalMiddleware: Middleware[] = []
  if (options.tracing !== false) {
    globalMiddleware.push(traceContext(options.tracing))
  }
  if (options.logging !== false) {
    const ignorePaths = options.logging?.ignorePaths ?? [healthPath, readyPath, startupPath]
    globalMiddleware.push(requestLogger({ logger, ignorePaths }))
  }
  if (options.use && options.use.length > 0) {
    globalMiddleware.push(...options.use)
  }

  const routerClasses = Array.isArray(options.routes) ? options.routes : [options.routes]
  const routes: CompiledRoute[] = compileRouterTrees(routerClasses, globalMiddleware)

  // Mount K8s probe endpoints
  const mountSystemRoute = (
    path: string,
    handler: (ctx: Context) => Payload | Promise<Payload>,
  ): void => {
    const pipeline = composePipeline([], handler)
    routes.push({
      method: 'GET',
      path,
      rawHandler: handler,
      middleware: [],
      pipeline,
    })
  }

  if (probesEnabled) {
    mountSystemRoute(healthPath, (ctx) => probes.healthz(ctx))
    mountSystemRoute(readyPath, (ctx) => probes.readyz(ctx))
    mountSystemRoute(startupPath, (ctx) => probes.startupz(ctx))
  }

  // Mount OpenAPI 3.1 document if contracts were supplied
  let openApiDocument: OpenApiDocument | undefined
  if (options.contracts && options.contracts.length > 0 && options.openapi !== false) {
    const openApiPath = options.openapi?.path
      ? normalizePath(options.openapi.path)
      : '/openapi.json'
    const infoOverride = options.openapi?.info
    openApiDocument = generateOpenApi(options.contracts, {
      title: infoOverride?.title ?? name,
      version: infoOverride?.version ?? version ?? '0.0.0',
      ...(infoOverride?.description !== undefined ? { description: infoOverride.description } : {}),
      ...(infoOverride?.servers !== undefined ? { servers: infoOverride.servers } : {}),
    })
    const preSerializedOpenApi = JSON.stringify(openApiDocument)
    mountSystemRoute(openApiPath, (ctx) =>
      ctx
        .set('content-type', 'application/json; charset=utf-8')
        .set('cache-control', 'public, max-age=60')
        .text(preSerializedOpenApi, 200),
    )
  }

  const router = new RadixRouter(
    options.strictRouting !== undefined ? { strictRouting: options.strictRouting } : undefined,
  )
  for (let i = 0; i < routes.length; i++) {
    const r = routes[i]
    if (r) {
      router.add(r.method, r.path, r.pipeline)
    }
  }

  const mergedLimits: Required<ServerHardeningOptions> = {
    maxBodyBytes: options.limits?.maxBodyBytes ?? DEFAULT_SERVICE_LIMITS.maxBodyBytes,
    headersTimeoutMs: options.limits?.headersTimeoutMs ?? DEFAULT_SERVICE_LIMITS.headersTimeoutMs,
    requestTimeoutMs: options.limits?.requestTimeoutMs ?? DEFAULT_SERVICE_LIMITS.requestTimeoutMs,
    keepAliveTimeoutMs:
      options.limits?.keepAliveTimeoutMs ?? DEFAULT_SERVICE_LIMITS.keepAliveTimeoutMs,
    maxRequestsPerSocket:
      options.limits?.maxRequestsPerSocket ?? DEFAULT_SERVICE_LIMITS.maxRequestsPerSocket,
    idleTimeoutSec: options.limits?.idleTimeoutSec ?? DEFAULT_SERVICE_LIMITS.idleTimeoutSec,
  }

  const onError: ErrorHandler =
    options.errors?.onError ??
    problemErrorHandler(
      options.errors?.exposeInternalErrors !== undefined
        ? { exposeInternalErrors: options.errors.exposeInternalErrors }
        : undefined,
    )

  const adapterOptions: AdapterOptions = {
    notFound: options.notFound ?? defaultServiceNotFound,
    onError,
    maxBodyBytes: mergedLimits.maxBodyBytes,
  }

  const fetchHandler = createWebFetchHandler(router, adapterOptions)

  let activeServer: Server | null = null
  let shutdownPromise: Promise<void> | null = null
  const attachedSignals: Array<{ signal: string; listener: () => void }> = []

  const detachSignals = (): void => {
    for (let i = 0; i < attachedSignals.length; i++) {
      const entry = attachedSignals[i]
      if (entry) {
        process.off(entry.signal, entry.listener)
      }
    }
    attachedSignals.length = 0
  }

  const listenRaw = (listenOptions?: ListenOptions): Promise<Server> => {
    const port = listenOptions?.port ?? 3000
    const hostname = listenOptions?.hostname
    const runtimePref = listenOptions?.runtime ?? 'auto'
    const useBun = runtimePref === 'bun' || (runtimePref === 'auto' && typeof Bun !== 'undefined')
    const effectiveLimits: ServerHardeningOptions = {
      maxBodyBytes: listenOptions?.maxBodyBytes ?? mergedLimits.maxBodyBytes,
      headersTimeoutMs: listenOptions?.headersTimeoutMs ?? mergedLimits.headersTimeoutMs,
      requestTimeoutMs: listenOptions?.requestTimeoutMs ?? mergedLimits.requestTimeoutMs,
      keepAliveTimeoutMs: listenOptions?.keepAliveTimeoutMs ?? mergedLimits.keepAliveTimeoutMs,
      maxRequestsPerSocket:
        listenOptions?.maxRequestsPerSocket ?? mergedLimits.maxRequestsPerSocket,
      idleTimeoutSec: listenOptions?.idleTimeoutSec ?? mergedLimits.idleTimeoutSec,
    }

    if (useBun) {
      return startBunServer(routes, router, adapterOptions, {
        port,
        hostname,
        ...effectiveLimits,
      })
    }
    return startNodeServer(router, adapterOptions, {
      port,
      hostname,
      ...effectiveLimits,
    })
  }

  const shutdown = (reason = 'manual', closeOpts?: ServerCloseOptions): Promise<void> => {
    if (shutdownPromise !== null) {
      return shutdownPromise
    }

    shutdownPromise = (async () => {
      detachSignals()
      probes.markDraining()
      logger.info('service_shutdown_start', { reason })

      const runTeardown = async (): Promise<void> => {
        const preStopDelayMs = options.shutdown?.preStopDelayMs ?? 0
        if (activeServer !== null && preStopDelayMs > 0 && closeOpts?.force !== true) {
          await delay(preStopDelayMs)
        }

        if (activeServer !== null) {
          const srv = activeServer
          activeServer = null
          const drainTimeoutMs = closeOpts?.timeoutMs ?? options.shutdown?.drainTimeoutMs ?? 10_000
          await srv.close({
            timeoutMs: drainTimeoutMs,
            ...(closeOpts?.force !== undefined ? { force: closeOpts.force } : {}),
          })
        }

        const shutdownHooks = options.hooks?.onShutdown ?? []
        for (let i = shutdownHooks.length - 1; i >= 0; i--) {
          const hook = shutdownHooks[i]
          if (!hook) continue
          try {
            await hook(reason)
          } catch (err) {
            logger.error('service_shutdown_hook_error', { reason, err })
          }
        }
      }

      const forceExitMs = options.shutdown?.forceExitTimeoutMs
      if (forceExitMs !== undefined && forceExitMs > 0 && Number.isFinite(forceExitMs)) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const ceiling = new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            logger.error('service_shutdown_timeout', { reason, forceExitTimeoutMs: forceExitMs })
            resolve()
          }, forceExitMs)
          timer.unref?.()
        })
        try {
          await Promise.race([runTeardown(), ceiling])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      } else {
        await runTeardown()
      }

      logger.info('service_shutdown_complete', { reason })
    })()

    return shutdownPromise
  }

  const serviceApp: ServiceApp = {
    name,
    version,
    logger,
    probes,
    openApiDocument,
    routes,
    router,
    fetch: fetchHandler,
    listen: listenRaw,
    shutdown,
    async start(listenOptions?: ListenOptions): Promise<RunningService> {
      const startHooks = options.hooks?.onStart ?? []
      for (let i = 0; i < startHooks.length; i++) {
        const hook = startHooks[i]
        if (hook) {
          await hook()
        }
      }

      const server = await listenRaw(listenOptions)
      activeServer = server
      probes.markStarted()

      const signalList =
        options.shutdown?.signals === false ? [] : (options.shutdown?.signals ?? DEFAULT_SIGNALS)
      for (let i = 0; i < signalList.length; i++) {
        const sig = signalList[i]
        if (!sig) continue
        const listener = (): void => {
          void shutdown(sig)
        }
        attachedSignals.push({ signal: sig, listener })
        process.on(sig, listener)
      }

      const readyHooks = options.hooks?.onReady ?? []
      for (let i = 0; i < readyHooks.length; i++) {
        const hook = readyHooks[i]
        if (hook) {
          try {
            await hook(server)
          } catch (err) {
            await shutdown('onReady_error', { force: true })
            throw err
          }
        }
      }

      logger.info('service_started', {
        url: server.url,
        runtime: server.runtime,
        port: server.port,
      })

      return {
        port: server.port,
        hostname: server.hostname,
        url: server.url,
        runtime: server.runtime,
        get inFlight(): number {
          return server.inFlight
        },
        service: serviceApp,
        logger,
        probes,
        shutdown,
        close(closeOpts?: ServerCloseOptions): Promise<void> {
          return shutdown('close', closeOpts)
        },
      }
    },
  }

  return serviceApp
}

export function serveService(options: ServiceOptions & ListenOptions): Promise<RunningService> {
  const svc = createService(options)
  return svc.start(options)
}
