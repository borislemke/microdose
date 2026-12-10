import type { CompiledRoute } from '../compiler.js'
import { Context, normalizeResult } from '../context.js'
import { methodNotAllowed, payloadTooLarge } from '../errors.js'
import type { CompiledPipeline } from '../middleware.js'
import { type RadixRouter, isBunNativePath } from '../router.js'
import { splitPathAndQuery } from '../url.js'
import {
  type AdapterOptions,
  type Server,
  type ServerCloseOptions,
  type ServerHardeningOptions,
  resultToResponse,
  runSafeErrorHandler,
} from './shared.js'

const CONCRETE_BUN_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

const EMPTY_PARAMS: Record<string, string> = Object.freeze({})

const utf8Decoder = new TextDecoder()

async function readWebBodyBounded(req: Request, maxBodyBytes?: number): Promise<Uint8Array> {
  if (maxBodyBytes !== undefined) {
    const clRaw = req.headers.get('content-length')
    if (clRaw !== null) {
      const declared = Number(clRaw)
      if (Number.isFinite(declared) && declared > maxBodyBytes) {
        if (req.body !== null) {
          void req.body.cancel().catch(() => {})
        }
        throw payloadTooLarge()
      }
    }
  }

  if (req.body === null) {
    return new Uint8Array(0)
  }

  if (maxBodyBytes === undefined) {
    return new Uint8Array(await req.arrayBuffer())
  }

  const reader = req.body.getReader()
  let first: Uint8Array | null = null
  let chunks: Uint8Array[] | null = null
  let totalBytes = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBodyBytes) {
        void reader.cancel().catch(() => {})
        throw payloadTooLarge()
      }
      if (first === null) {
        first = value
      } else if (chunks === null) {
        chunks = [first, value]
      } else {
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock()
  }

  if (chunks !== null) {
    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]
      if (chunk) {
        combined.set(chunk, offset)
        offset += chunk.byteLength
      }
    }
    return combined
  }

  return first ?? new Uint8Array(0)
}

class WebContext extends Context {
  private readonly _req: Request
  private readonly _maxBodyBytes: number | undefined
  private _rawBodyPromise: Promise<Uint8Array> | null = null

  constructor(
    req: Request,
    method: string,
    path: string | null,
    url: string,
    queryString: string,
    params: Record<string, string>,
    maxBodyBytes?: number,
  ) {
    super(method, path, url, queryString, params, null)
    this._req = req
    this._maxBodyBytes = maxBodyBytes
  }

  protected override _getSignal(): AbortSignal {
    return this._req.signal
  }

  // Fetch Headers.get() is already natively case-insensitive; skip redundant .toLowerCase()!
  protected override _getHeader(name: string): string | null {
    return this._req.headers.get(name)
  }

  protected override _getHeaderLower(lowerName: string): string | null {
    return this._req.headers.get(lowerName)
  }

  protected override _getHeadersRecord(): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = {}
    this._req.headers.forEach((value, key) => {
      out[key.toLowerCase()] = value
    })
    return out
  }

  protected override _readRawBody(): Promise<Uint8Array> {
    if (this._rawBodyPromise === null) {
      this._rawBodyPromise = readWebBodyBounded(this._req, this._maxBodyBytes)
    }
    return this._rawBodyPromise
  }

  protected override _readText(): Promise<string> {
    if (this._rawBodyPromise !== null || this._maxBodyBytes !== undefined) {
      return this._readRawBody().then((bytes) => utf8Decoder.decode(bytes))
    }
    return this._req.text()
  }

  protected override _readJson<T = unknown>(): Promise<T> {
    if (this._rawBodyPromise !== null || this._maxBodyBytes !== undefined) {
      return this._readRawBody().then((bytes) => JSON.parse(utf8Decoder.decode(bytes)) as T)
    }
    return this._req.json() as Promise<T>
  }

  protected override _readArrayBuffer(): Promise<ArrayBuffer> {
    if (this._rawBodyPromise !== null || this._maxBodyBytes !== undefined) {
      return this._readRawBody().then(
        (bytes) =>
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      )
    }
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
  const maxBodyBytes = options.maxBodyBytes
  return (req: Request): Response | Promise<Response> => {
    const method = req.method
    const isHead = method === 'HEAD'
    const [pathname, queryString] = splitPathAndQuery(req.url)
    const matched = router.match(method, pathname)

    if (matched.kind === 'found') {
      const ctx = new WebContext(
        req,
        method,
        pathname,
        req.url,
        queryString,
        matched.params,
        maxBodyBytes,
      )
      return executePipelineForWeb(matched.handler, ctx, isHead, options)
    }

    const ctx = new WebContext(
      req,
      method,
      pathname,
      req.url,
      queryString,
      EMPTY_PARAMS,
      maxBodyBytes,
    )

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

interface InFlightCounter {
  count: number
}

function trackInFlight(
  counter: InFlightCounter,
  out: Response | Promise<Response>,
): Response | Promise<Response> {
  if (out instanceof Promise) {
    return out.finally(() => {
      counter.count--
    })
  }
  counter.count--
  return out
}

function wrapBunRoute(
  routePath: string,
  method: string,
  isStatic: boolean,
  isHead: boolean,
  pipeline: CompiledPipeline,
  options: AdapterOptions,
  counter: InFlightCounter,
): BunRouteHandler {
  const maxBodyBytes = options.maxBodyBytes
  if (isStatic) {
    return (req: BunRouteRequest): Response | Promise<Response> => {
      counter.count++
      const rawUrl = req.url
      const qIdx = rawUrl.indexOf('?')
      const queryString = qIdx === -1 ? '' : rawUrl.slice(qIdx + 1)
      const ctx = new WebContext(
        req,
        method,
        routePath,
        rawUrl,
        queryString,
        EMPTY_PARAMS,
        maxBodyBytes,
      )
      return trackInFlight(counter, executePipelineForWeb(pipeline, ctx, isHead, options))
    }
  }

  return (req: BunRouteRequest): Response | Promise<Response> => {
    counter.count++
    const rawUrl = req.url
    const qIdx = rawUrl.indexOf('?')
    const queryString = qIdx === -1 ? '' : rawUrl.slice(qIdx + 1)
    const params = req.params ?? EMPTY_PARAMS
    // Lazy path extraction: skips slicing pathname unless handler accesses ctx.path
    const ctx = new WebContext(req, method, null, rawUrl, queryString, params, maxBodyBytes)
    return trackInFlight(counter, executePipelineForWeb(pipeline, ctx, isHead, options))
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
  listenOpts: { port: number; hostname?: string | undefined } & ServerHardeningOptions,
): Promise<Server> {
  if (typeof Bun === 'undefined') {
    throw new Error('Bun runtime is not available')
  }

  const effectiveMaxBodyBytes = listenOpts.maxBodyBytes ?? options.maxBodyBytes
  const effectiveOptions: AdapterOptions =
    effectiveMaxBodyBytes !== undefined
      ? { ...options, maxBodyBytes: effectiveMaxBodyBytes }
      : options
  const counter: InFlightCounter = { count: 0 }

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
      effectiveOptions,
      counter,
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
    methodMap.HEAD = wrapBunRoute(path, 'HEAD', isStatic, true, pipeline, effectiveOptions, counter)
  }

  const rawFetchFallback = createWebFetchHandler(router, effectiveOptions)
  const fetchFallback = (req: Request): Response | Promise<Response> => {
    counter.count++
    return trackInFlight(counter, rawFetchFallback(req))
  }

  const serveOptions: Parameters<typeof Bun.serve>[0] = {
    port: listenOpts.port,
    routes: bunRoutes,
    fetch: fetchFallback,
    ...(listenOpts.hostname !== undefined ? { hostname: listenOpts.hostname } : {}),
    ...(effectiveMaxBodyBytes !== undefined ? { maxRequestBodySize: effectiveMaxBodyBytes } : {}),
    ...(listenOpts.idleTimeoutSec !== undefined ? { idleTimeout: listenOpts.idleTimeoutSec } : {}),
  }

  const server = Bun.serve(serveOptions)
  const port = server.port ?? listenOpts.port
  const hostname = server.hostname ?? listenOpts.hostname ?? '127.0.0.1'
  const displayHost = hostname === '0.0.0.0' || hostname === '::' ? '127.0.0.1' : hostname

  let closingPromise: Promise<void> | null = null
  let closed = false

  return {
    port,
    hostname,
    url: `http://${displayHost}:${port}`,
    runtime: 'bun',
    get inFlight(): number {
      return counter.count
    },
    close(closeOpts?: ServerCloseOptions): Promise<void> {
      if (closed) {
        return Promise.resolve()
      }
      const force = closeOpts?.force ?? false
      if (force) {
        closed = true
        return server.stop(true).then(() => undefined)
      }
      if (closingPromise !== null) {
        return closingPromise
      }
      const timeoutMs = closeOpts?.timeoutMs ?? 10_000
      const stopPromise = server.stop(false)
      if (timeoutMs < 0 || !Number.isFinite(timeoutMs)) {
        closingPromise = stopPromise.then(() => {
          closed = true
        })
        return closingPromise
      }
      closingPromise = new Promise<void>((resolve, reject) => {
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          closed = true
          void server.stop(true).catch(() => {})
          resolve()
        }, timeoutMs)
        timer.unref?.()

        stopPromise.then(
          () => {
            if (settled) return
            settled = true
            closed = true
            clearTimeout(timer)
            resolve()
          },
          (err: unknown) => {
            if (settled) return
            settled = true
            closed = true
            clearTimeout(timer)
            reject(err)
          },
        )
      })
      return closingPromise
    },
  }
}
