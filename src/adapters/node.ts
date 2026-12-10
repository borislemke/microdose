import { type IncomingMessage, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { Readable } from 'node:stream'
import { Context, type Payload, isPayload, normalizeResult } from '../context.js'
import { methodNotAllowed, payloadTooLarge } from '../errors.js'
import type { RadixRouter } from '../router.js'
import { splitPathAndQuery } from '../url.js'
import {
  type AdapterOptions,
  type Server,
  type ServerCloseOptions,
  type ServerHardeningOptions,
  runSafeErrorHandler,
} from './shared.js'

const EMPTY_PARAMS: Record<string, string> = Object.freeze({})

function readIncomingBody(req: IncomingMessage, maxBodyBytes?: number): Promise<Buffer> {
  if (maxBodyBytes !== undefined) {
    const clHeader = req.headers['content-length']
    const clRaw = Array.isArray(clHeader) ? clHeader[0] : clHeader
    if (clRaw !== undefined) {
      const declared = Number(clRaw)
      if (Number.isFinite(declared) && declared > maxBodyBytes) {
        if (!req.readableEnded) {
          req.resume()
        }
        return Promise.reject(payloadTooLarge())
      }
    }
  }

  if (req.readableEnded) {
    return Promise.resolve(Buffer.alloc(0))
  }

  return new Promise<Buffer>((resolve, reject) => {
    let first: Buffer | null = null
    let chunks: Buffer[] | null = null
    let totalBytes = 0
    let settled = false

    const onData = (chunk: Buffer | string): void => {
      if (settled) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      totalBytes += buf.byteLength
      if (maxBodyBytes !== undefined && totalBytes > maxBodyBytes) {
        settled = true
        first = null
        chunks = null
        req.off('data', onData)
        req.resume()
        reject(payloadTooLarge())
        return
      }
      if (first === null) {
        first = buf
      } else if (chunks === null) {
        chunks = [first, buf]
      } else {
        chunks.push(buf)
      }
    }

    req.on('data', onData)

    req.once('end', () => {
      if (settled) return
      settled = true
      if (chunks !== null) {
        resolve(Buffer.concat(chunks))
      } else if (first !== null) {
        resolve(first)
      } else {
        resolve(Buffer.alloc(0))
      }
    })

    req.once('error', (err) => {
      if (settled) return
      settled = true
      reject(err)
    })

    req.once('aborted', () => {
      if (settled) return
      settled = true
      reject(new Error('Request aborted'))
    })

    req.once('close', () => {
      if (!settled && !req.complete) {
        settled = true
        reject(new Error('Request closed prematurely'))
      }
    })
  })
}

class NodeContext extends Context {
  private readonly _req: IncomingMessage
  private readonly _res: ServerResponse
  private readonly _maxBodyBytes: number | undefined
  private _bodyPromise: Promise<Buffer> | null = null
  private _cachedRequest: Request | null = null
  private _abortController: AbortController | null = null

  constructor(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    rawUrl: string,
    queryString: string,
    params: Record<string, string>,
    maxBodyBytes: number | undefined,
  ) {
    super(method, pathname, rawUrl, queryString, params, null)
    this._req = req
    this._res = res
    this._maxBodyBytes = maxBodyBytes
  }

  private _getBody(): Promise<Buffer> {
    if (this._bodyPromise === null) {
      this._bodyPromise = readIncomingBody(this._req, this._maxBodyBytes)
    }
    return this._bodyPromise
  }

  protected override _getSignal(): AbortSignal {
    if (this._abortController === null) {
      const controller = new AbortController()
      this._abortController = controller
      if (
        (this._req.destroyed && !this._req.complete) ||
        (this._res.destroyed && !this._res.writableFinished)
      ) {
        controller.abort(new Error('Client disconnected'))
      } else {
        const onAbort = (): void => {
          cleanup()
          if (!controller.signal.aborted) {
            controller.abort(new Error('Client disconnected'))
          }
        }
        const onResClose = (): void => {
          if (!this._res.writableFinished) {
            onAbort()
          } else {
            cleanup()
          }
        }
        const cleanup = (): void => {
          this._req.off('aborted', onAbort)
          this._res.off('close', onResClose)
          this._res.off('finish', cleanup)
        }
        this._req.once('aborted', onAbort)
        this._res.once('close', onResClose)
        this._res.once('finish', cleanup)
      }
    }
    return this._abortController.signal
  }

  protected override _getHeader(name: string): string | null {
    const headers = this._req.headers
    const val = headers[name] ?? headers[name.toLowerCase()]
    if (val === undefined) return null
    return Array.isArray(val) ? val.join(', ') : val
  }

  protected override _getHeaderLower(lowerName: string): string | null {
    const val = this._req.headers[lowerName]
    if (val === undefined) return null
    return Array.isArray(val) ? val.join(', ') : val
  }

  protected override _getHeadersRecord(): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = {}
    const raw = this._req.headers
    for (const key in raw) {
      const val = raw[key]
      if (val !== undefined) {
        out[key] = Array.isArray(val) ? val.join(', ') : val
      }
    }
    return out
  }

  protected override _readRawBody(): Promise<Uint8Array> {
    return this._getBody().then((buf) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
  }

  protected override _readText(): Promise<string> {
    return this._getBody().then((buf) => buf.toString('utf8'))
  }

  protected override _readJson<T = unknown>(): Promise<T> {
    return this._getBody().then((buf) => JSON.parse(buf.toString('utf8')) as T)
  }

  protected override _readArrayBuffer(): Promise<ArrayBuffer> {
    return this._getBody().then(
      (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
    )
  }

  protected override _getRequest(): Request {
    if (this._cachedRequest === null) {
      const host = this._req.headers.host ?? 'localhost'
      const headers = new Headers()
      for (const [key, val] of Object.entries(this._req.headers)) {
        if (val === undefined) continue
        if (Array.isArray(val)) {
          for (let i = 0; i < val.length; i++) {
            const item = val[i]
            if (item !== undefined) headers.append(key, item)
          }
        } else {
          headers.set(key, val)
        }
      }
      const fullUrl =
        this.url.startsWith('http://') || this.url.startsWith('https://')
          ? this.url
          : `http://${host}${this.url.charCodeAt(0) === 47 ? this.url : `/${this.url}`}`
      const hasBody = this.method !== 'GET' && this.method !== 'HEAD'
      if (hasBody && !this._req.readableEnded) {
        const init: RequestInit & { duplex: 'half' } = {
          method: this.method,
          headers,
          body: Readable.toWeb(this._req) as unknown as RequestInit['body'],
          duplex: 'half',
        }
        this._cachedRequest = new Request(fullUrl, init)
      } else {
        this._cachedRequest = new Request(fullUrl, {
          method: this.method,
          headers,
        })
      }
    }
    return this._cachedRequest
  }
}

function resolveNodeContentLength(payload: Payload): string {
  if (payload.byteLength >= 0) return String(payload.byteLength)
  const body = payload.body
  if (body === null) return '0'
  if (typeof body === 'string') return String(Buffer.byteLength(body, 'utf8'))
  return String(body.byteLength)
}

function writePayloadToNode(
  res: ServerResponse,
  payload: Payload,
  isHead: boolean,
  isClosing: boolean,
): void {
  if (res.writableEnded || res.destroyed) return

  const status = payload.status
  const noBodyStatus = status === 204 || status === 304
  const map = payload._headers

  // Zero-Map hot path: pass _flatHeaders straight to res.writeHead!
  if (map === null) {
    const flat = payload._flatHeaders
    if (flat === null) {
      if (noBodyStatus) {
        if (isClosing) {
          res.writeHead(status, { connection: 'close' })
        } else {
          res.writeHead(status)
        }
        res.end()
        return
      }
      const ct = payload.contentType
      const cl = resolveNodeContentLength(payload)
      if (isClosing) {
        if (ct !== null) {
          res.writeHead(status, { 'content-type': ct, 'content-length': cl, connection: 'close' })
        } else {
          res.writeHead(status, { 'content-length': cl, connection: 'close' })
        }
      } else if (ct !== null) {
        res.writeHead(status, { 'content-type': ct, 'content-length': cl })
      } else {
        res.writeHead(status, { 'content-length': cl })
      }
      if (isHead || payload.body === null) {
        res.end()
      } else {
        res.end(payload.body)
      }
      return
    }

    if (!noBodyStatus) {
      if (payload.contentType !== null && flat['content-type'] === undefined) {
        flat['content-type'] = payload.contentType
      }
      if (flat['content-length'] === undefined) {
        flat['content-length'] = resolveNodeContentLength(payload)
      }
    }
    if (isClosing) {
      flat.connection = 'close'
    }

    res.writeHead(status, flat)
    if (isHead || noBodyStatus || payload.body === null) {
      res.end()
    } else {
      res.end(payload.body)
    }
    return
  }

  // Fallback path when user middleware explicitly materialized payload.headers (Map)
  const outHeaders: Record<string, string | string[]> = {}
  for (const [k, v] of map) {
    outHeaders[k] = v
  }

  if (!noBodyStatus) {
    if (payload.contentType !== null && outHeaders['content-type'] === undefined) {
      outHeaders['content-type'] = payload.contentType
    }
    if (outHeaders['content-length'] === undefined) {
      outHeaders['content-length'] = resolveNodeContentLength(payload)
    }
  }
  if (isClosing) {
    outHeaders.connection = 'close'
  }

  res.writeHead(status, outHeaders)
  if (isHead || noBodyStatus || payload.body === null) {
    res.end()
  } else {
    res.end(payload.body)
  }
}

async function writeWebResponseToNode(
  res: ServerResponse,
  webRes: Response,
  isHead: boolean,
  isClosing: boolean,
): Promise<void> {
  if (res.writableEnded || res.destroyed) return

  const status = webRes.status
  const noBodyStatus = status === 204 || status === 304
  const outHeaders: Record<string, string | string[]> = {}

  webRes.headers.forEach((value, key) => {
    const existing = outHeaders[key]
    if (existing === undefined) {
      outHeaders[key] = value
    } else if (Array.isArray(existing)) {
      existing.push(value)
    } else {
      outHeaders[key] = [existing, value]
    }
  })

  if (isClosing) {
    outHeaders.connection = 'close'
  }

  if (isHead || noBodyStatus || webRes.body === null) {
    if (webRes.body !== null) {
      void webRes.body.cancel().catch(() => {})
    }
    res.writeHead(status, outHeaders)
    res.end()
    return
  }

  const buf = Buffer.from(await webRes.arrayBuffer())
  if (outHeaders['content-length'] === undefined) {
    outHeaders['content-length'] = String(buf.byteLength)
  }
  res.writeHead(status, outHeaders)
  res.end(buf)
}

function writeResultToNode(
  res: ServerResponse,
  result: Payload | Response,
  isHead: boolean,
  isClosing: boolean,
): void {
  if (isPayload(result)) {
    writePayloadToNode(res, result, isHead, isClosing)
    return
  }
  void writeWebResponseToNode(res, result, isHead, isClosing).catch(() => {
    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(500, isClosing ? { connection: 'close' } : undefined)
      res.end()
    }
  })
}

function handleNodeError(
  err: unknown,
  ctx: Context,
  res: ServerResponse,
  isHead: boolean,
  options: AdapterOptions,
  getClosing: () => boolean,
): void {
  const errOut = runSafeErrorHandler(options.onError, err, ctx)
  if (errOut instanceof Promise) {
    errOut.then(
      (resolved) => writeResultToNode(res, resolved, isHead, getClosing()),
      () => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(500, getClosing() ? { connection: 'close' } : undefined)
          res.end()
        }
      },
    )
    return
  }
  writeResultToNode(res, errOut, isHead, getClosing())
}

export async function startNodeServer(
  router: RadixRouter,
  options: AdapterOptions,
  listenOpts: { port: number; hostname?: string | undefined } & ServerHardeningOptions,
): Promise<Server> {
  const maxBodyBytes = listenOpts.maxBodyBytes ?? options.maxBodyBytes
  let inFlight = 0
  let closing = false
  let closed = false
  const getClosing = (): boolean => closing
  const socketInFlight = new Map<Socket, number>()

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    inFlight++
    const sock = req.socket
    if (sock) {
      if (!socketInFlight.has(sock)) {
        sock.once('close', () => {
          socketInFlight.delete(sock)
        })
      }
      socketInFlight.set(sock, (socketInFlight.get(sock) ?? 0) + 1)
    }

    let finished = false
    const onDone = (): void => {
      if (finished) return
      finished = true
      inFlight--
      if (sock) {
        const prev = socketInFlight.get(sock) ?? 0
        const nextCount = prev > 0 ? prev - 1 : 0
        if (socketInFlight.has(sock)) {
          socketInFlight.set(sock, nextCount)
        }
        if (closing && nextCount === 0 && !sock.destroyed) {
          // Defer one turn so node:http finishes detaching ServerResponse from socket.
          setImmediate(() => {
            if (closing && !closed) {
              server.closeIdleConnections?.()
              if ((socketInFlight.get(sock) ?? 0) === 0 && !sock.destroyed) {
                sock.end()
              }
            }
          })
        }
      } else if (closing && inFlight === 0) {
        setImmediate(() => {
          if (closing && !closed) {
            server.closeIdleConnections?.()
          }
        })
      }
    }
    res.once('finish', onDone)
    res.once('close', onDone)

    const method = req.method ?? 'GET'
    const isHead = method === 'HEAD'
    const rawUrl = req.url ?? '/'
    let pathname: string
    let queryString: string
    if (rawUrl.charCodeAt(0) === 47) {
      const qIdx = rawUrl.indexOf('?')
      pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
      queryString = qIdx === -1 ? '' : rawUrl.slice(qIdx + 1)
    } else {
      ;[pathname, queryString] = splitPathAndQuery(rawUrl)
    }

    const matched = router.match(method, pathname)

    if (matched.kind === 'found') {
      const ctx = new NodeContext(
        req,
        res,
        method,
        pathname,
        rawUrl,
        queryString,
        matched.params,
        maxBodyBytes,
      )
      try {
        const out = matched.handler(ctx)
        if (out instanceof Promise) {
          out.then(
            (resolved) => writeResultToNode(res, resolved, isHead, closing),
            (err) => handleNodeError(err, ctx, res, isHead, options, getClosing),
          )
        } else {
          writeResultToNode(res, out, isHead, closing)
        }
      } catch (err) {
        handleNodeError(err, ctx, res, isHead, options, getClosing)
      }
      return
    }

    const ctx = new NodeContext(
      req,
      res,
      method,
      pathname,
      rawUrl,
      queryString,
      EMPTY_PARAMS,
      maxBodyBytes,
    )

    if (matched.kind === 'method_not_allowed') {
      handleNodeError(methodNotAllowed(matched.allowed), ctx, res, isHead, options, getClosing)
      return
    }

    try {
      const out = options.notFound(ctx)
      if (out instanceof Promise) {
        out.then(
          (resolved) => writeResultToNode(res, normalizeResult(ctx, resolved), isHead, closing),
          (err) => handleNodeError(err, ctx, res, isHead, options, getClosing),
        )
      } else {
        writeResultToNode(res, normalizeResult(ctx, out), isHead, closing)
      }
    } catch (err) {
      handleNodeError(err, ctx, res, isHead, options, getClosing)
    }
  })

  server.on('connection', (socket: Socket) => {
    if (!socketInFlight.has(socket)) {
      socketInFlight.set(socket, 0)
      socket.once('close', () => {
        socketInFlight.delete(socket)
      })
    }
  })

  if (listenOpts.keepAliveTimeoutMs !== undefined) {
    server.keepAliveTimeout = listenOpts.keepAliveTimeoutMs
  }
  if (listenOpts.headersTimeoutMs !== undefined) {
    server.headersTimeout = listenOpts.headersTimeoutMs
  }
  if (listenOpts.requestTimeoutMs !== undefined) {
    server.requestTimeout = listenOpts.requestTimeoutMs
  }
  if (listenOpts.maxRequestsPerSocket !== undefined) {
    server.maxRequestsPerSocket = listenOpts.maxRequestsPerSocket
  }

  return new Promise<Server>((resolve, reject) => {
    const onError = (err: Error): void => {
      reject(err)
    }

    server.once('error', onError)

    const onListening = (): void => {
      server.off('error', onError)
      const addr = server.address() as AddressInfo | null
      const port = addr?.port ?? listenOpts.port
      const hostname = listenOpts.hostname ?? addr?.address ?? '127.0.0.1'
      const displayHost = hostname === '0.0.0.0' || hostname === '::' ? '127.0.0.1' : hostname

      let closingPromise: Promise<void> | null = null
      const forceTerminate = (): void => {
        closing = true
        server.closeAllConnections?.()
        for (const sock of socketInFlight.keys()) {
          sock.destroy()
        }
        socketInFlight.clear()
      }

      resolve({
        port,
        hostname,
        url: `http://${displayHost}:${port}`,
        runtime: 'node',
        get inFlight(): number {
          return inFlight
        },
        close(closeOpts?: ServerCloseOptions): Promise<void> {
          if (closed) {
            return Promise.resolve()
          }
          const force = closeOpts?.force ?? false
          if (closingPromise !== null) {
            if (force) {
              forceTerminate()
            }
            return closingPromise
          }

          closing = true
          closingPromise = new Promise<void>((resClose, rejClose) => {
            if (!server.listening) {
              closed = true
              resClose()
              return
            }

            const timeoutMs = closeOpts?.timeoutMs ?? 10_000
            let settled = false
            let timer: ReturnType<typeof setTimeout> | undefined

            server.close((err) => {
              if (timer !== undefined) clearTimeout(timer)
              closed = true
              if (settled) return
              settled = true
              if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
                rejClose(err)
              } else {
                resClose()
              }
            })

            if (force) {
              forceTerminate()
            } else {
              server.closeIdleConnections?.()
              for (const [sock, count] of socketInFlight) {
                if (count === 0 && !sock.destroyed) {
                  sock.destroy()
                }
              }
              if (timeoutMs >= 0 && Number.isFinite(timeoutMs)) {
                timer = setTimeout(() => {
                  forceTerminate()
                  closed = true
                  if (!settled) {
                    settled = true
                    resClose()
                  }
                }, timeoutMs)
                timer.unref?.()
              }
            }
          })

          return closingPromise
        },
      })
    }

    if (listenOpts.hostname !== undefined) {
      server.listen(listenOpts.port, listenOpts.hostname, onListening)
    } else {
      server.listen(listenOpts.port, onListening)
    }
  })
}
