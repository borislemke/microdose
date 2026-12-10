import type { CompiledRoute } from '../compiler.js'
import { Context, normalizeResult } from '../context.js'
import { methodNotAllowed } from '../errors.js'
import type { CompiledPipeline } from '../middleware.js'
import { type RadixRouter, isBunNativePath } from '../router.js'
import { splitPathAndQuery } from '../url.js'
import {
  type AdapterOptions,
  type Server,
  resultToResponse,
  runSafeErrorHandler,
} from './shared.js'

const CONCRETE_BUN_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

const EMPTY_PARAMS: Record<string, string> = Object.freeze({})

class WebContext extends Context {
  private readonly _req: Request

  constructor(
    req: Request,
    method: string,
    path: string | null,
    url: string,
    queryString: string,
    params: Record<string, string>,
  ) {
    super(method, path, url, queryString, params, null)
    this._req = req
  }

  // Fetch Headers.get() is already natively case-insensitive; skip redundant .toLowerCase()!
  protected override _getHeader(name: string): string | null {
    return this._req.headers.get(name)
  }

  protected override _getHeaderLower(lowerName: string): string | null {
    return this._req.headers.get(lowerName)
  }

  protected override _readText(): Promise<string> {
    return this._req.text()
  }

  protected override _readJson<T = unknown>(): Promise<T> {
    return this._req.json() as Promise<T>
  }

  protected override _readArrayBuffer(): Promise<ArrayBuffer> {
    return this._req.arrayBuffer()
  }

  protected override _getRequest(): Request {
    return this._req
  }
}

function executePipelineForWeb(
  pipeline: CompiledPipeline,
  ctx: Context,
  isHead: boolean,
  options: AdapterOptions,
): Response | Promise<Response> {
  try {
    const out = pipeline(ctx)
    if (out instanceof Promise) {
      return out.then(
        (res) => resultToResponse(res, isHead),
        (err) => {
          const errOut = runSafeErrorHandler(options.onError, err, ctx)
          if (errOut instanceof Promise) {
            return errOut.then((r) => resultToResponse(r, isHead))
          }
          return resultToResponse(errOut, isHead)
        },
      )
    }
    return resultToResponse(out, isHead)
  } catch (err) {
    const errOut = runSafeErrorHandler(options.onError, err, ctx)
    if (errOut instanceof Promise) {
      return errOut.then((r) => resultToResponse(r, isHead))
    }
    return resultToResponse(errOut, isHead)
  }
}

export function createWebFetchHandler(
  router: RadixRouter,
  options: AdapterOptions,
): (req: Request) => Response | Promise<Response> {
  return (req: Request): Response | Promise<Response> => {
    const method = req.method
    const isHead = method === 'HEAD'
    const [pathname, queryString] = splitPathAndQuery(req.url)
    const matched = router.match(method, pathname)

    if (matched.kind === 'found') {
      const ctx = new WebContext(req, method, pathname, req.url, queryString, matched.params)
      return executePipelineForWeb(matched.handler, ctx, isHead, options)
    }

    const ctx = new WebContext(req, method, pathname, req.url, queryString, EMPTY_PARAMS)

    if (matched.kind === 'method_not_allowed') {
      const errOut = runSafeErrorHandler(options.onError, methodNotAllowed(matched.allowed), ctx)
      if (errOut instanceof Promise) {
        return errOut.then((r) => resultToResponse(r, isHead))
      }
      return resultToResponse(errOut, isHead)
    }

    try {
      const out = options.notFound(ctx)
      if (out instanceof Promise) {
        return out.then(
          (res) => resultToResponse(normalizeResult(ctx, res), isHead),
          (err) => {
            const errOut = runSafeErrorHandler(options.onError, err, ctx)
            if (errOut instanceof Promise) {
              return errOut.then((r) => resultToResponse(r, isHead))
            }
            return resultToResponse(errOut, isHead)
          },
        )
      }
      return resultToResponse(normalizeResult(ctx, out), isHead)
    } catch (err) {
      const errOut = runSafeErrorHandler(options.onError, err, ctx)
      if (errOut instanceof Promise) {
        return errOut.then((r) => resultToResponse(r, isHead))
      }
      return resultToResponse(errOut, isHead)
    }
  }
}

type BunRouteRequest = Request & { params?: Record<string, string> }
type BunRouteHandler = (req: BunRouteRequest) => Response | Promise<Response>

function wrapBunRoute(
  routePath: string,
  method: string,
  isStatic: boolean,
  isHead: boolean,
  pipeline: CompiledPipeline,
  options: AdapterOptions,
): BunRouteHandler {
  if (isStatic) {
    return (req: BunRouteRequest): Response | Promise<Response> => {
      const rawUrl = req.url
      const qIdx = rawUrl.indexOf('?')
      const queryString = qIdx === -1 ? '' : rawUrl.slice(qIdx + 1)
      const ctx = new WebContext(req, method, routePath, rawUrl, queryString, EMPTY_PARAMS)
      return executePipelineForWeb(pipeline, ctx, isHead, options)
    }
  }

  return (req: BunRouteRequest): Response | Promise<Response> => {
    const rawUrl = req.url
    const qIdx = rawUrl.indexOf('?')
    const queryString = qIdx === -1 ? '' : rawUrl.slice(qIdx + 1)
    const params = req.params ?? EMPTY_PARAMS
    // Lazy path extraction: skips slicing pathname unless handler accesses ctx.path
    const ctx = new WebContext(req, method, null, rawUrl, queryString, params)
    return executePipelineForWeb(pipeline, ctx, isHead, options)
  }
}

function isBareParamSegment(seg: string): boolean {
  return seg.charCodeAt(0) === 58 && /^:[A-Za-z_][A-Za-z0-9_]*$/.test(seg)
}

function couldParamRouteShadowMixed(paramPath: string, mixedPath: string): boolean {
  const pSegs = paramPath === '/' ? [] : paramPath.slice(1).split('/')
  const mSegs = mixedPath === '/' ? [] : mixedPath.slice(1).split('/')
  if (pSegs.length !== mSegs.length) return false

  let shadowsMixed = false
  for (let i = 0; i < pSegs.length; i++) {
    const p = pSegs[i] ?? ''
    const m = mSegs[i] ?? ''
    const pIsParam = isBareParamSegment(p)
    const mIsParam = isBareParamSegment(m)
    const mIsMixed = !mIsParam && (m.includes(':') || m.includes('*'))

    if (pIsParam) {
      if (mIsMixed) shadowsMixed = true
      continue
    }
    if (!mIsParam && !mIsMixed && p !== m) {
      return false
    }
  }
  return shadowsMixed
}

export async function startBunServer(
  routes: readonly CompiledRoute[],
  router: RadixRouter,
  options: AdapterOptions,
  listenOpts: { port: number; hostname?: string | undefined },
): Promise<Server> {
  if (typeof Bun === 'undefined') {
    throw new Error('Bun runtime is not available')
  }

  // Collect mixed-segment routes that rely on RadixRouter fallback so Bun-native :param routes
  // cannot shadow higher-precedence pattern segments (e.g. /files/:name shadowing /files/doc-:id.pdf).
  const mixedRoutes: CompiledRoute[] = []
  for (let i = 0; i < routes.length; i++) {
    const route = routes[i]
    if (
      route &&
      CONCRETE_BUN_METHODS.has(route.method) &&
      !route.path.includes('*') &&
      !isBunNativePath(route.path)
    ) {
      mixedRoutes.push(route)
    }
  }

  const bunRoutes: Record<string, Record<string, BunRouteHandler>> = {}
  const getPipelines = new Map<string, CompiledPipeline>()
  const explicitHeadPaths = new Set<string>()

  for (let i = 0; i < routes.length; i++) {
    const route = routes[i]
    if (!route) continue
    if (!CONCRETE_BUN_METHODS.has(route.method)) continue
    if (route.path.includes('*') || !isBunNativePath(route.path)) continue

    const isStatic = route.path.indexOf(':') === -1
    if (!isStatic && mixedRoutes.length > 0) {
      let shadowed = false
      for (let m = 0; m < mixedRoutes.length; m++) {
        const mixed = mixedRoutes[m]
        if (
          mixed &&
          (mixed.method === route.method || (route.method === 'HEAD' && mixed.method === 'GET')) &&
          couldParamRouteShadowMixed(route.path, mixed.path)
        ) {
          shadowed = true
          break
        }
      }
      if (shadowed) continue
    }

    let methodMap = bunRoutes[route.path]
    if (!methodMap) {
      methodMap = {}
      bunRoutes[route.path] = methodMap
    }

    if (methodMap[route.method] !== undefined) continue

    const isHead = route.method === 'HEAD'
    methodMap[route.method] = wrapBunRoute(
      route.path,
      route.method,
      isStatic,
      isHead,
      route.pipeline,
      options,
    )

    if (route.method === 'GET') {
      getPipelines.set(route.path, route.pipeline)
    } else if (route.method === 'HEAD') {
      explicitHeadPaths.add(route.path)
    }
  }

  for (const [path, pipeline] of getPipelines) {
    if (explicitHeadPaths.has(path)) continue
    const methodMap = bunRoutes[path]
    if (!methodMap) continue
    const isStatic = path.indexOf(':') === -1
    methodMap.HEAD = wrapBunRoute(path, 'HEAD', isStatic, true, pipeline, options)
  }

  const fetchFallback = createWebFetchHandler(router, options)

  const serveOptions: Parameters<typeof Bun.serve>[0] = {
    port: listenOpts.port,
    routes: bunRoutes,
    fetch: fetchFallback,
    ...(listenOpts.hostname !== undefined ? { hostname: listenOpts.hostname } : {}),
  }

  const server = Bun.serve(serveOptions)
  const port = server.port ?? listenOpts.port
  const hostname = server.hostname ?? listenOpts.hostname ?? '127.0.0.1'
  const displayHost = hostname === '0.0.0.0' || hostname === '::' ? '127.0.0.1' : hostname

  return {
    port,
    hostname,
    url: `http://${displayHost}:${port}`,
    runtime: 'bun',
    async close(): Promise<void> {
      await server.stop(true)
    },
  }
}
