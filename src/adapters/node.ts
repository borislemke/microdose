import { type IncomingMessage, type ServerResponse, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { Context, type Payload, isPayload, normalizeResult } from '../context.js'
import { methodNotAllowed } from '../errors.js'
import type { RadixRouter } from '../router.js'
import { splitPathAndQuery } from '../url.js'
import { type AdapterOptions, type Server, runSafeErrorHandler } from './shared.js'

const EMPTY_PARAMS: Record<string, string> = Object.freeze({})

function readIncomingBody(req: IncomingMessage): Promise<Buffer> {
  if (req.readableEnded) {
    return Promise.resolve(Buffer.alloc(0))
  }
  return new Promise<Buffer>((resolve, reject) => {
    let first: Buffer | null = null
    let chunks: Buffer[] | null = null
    let settled = false

    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      if (first === null) {
        first = buf
      } else if (chunks === null) {
        chunks = [first, buf]
      } else {
        chunks.push(buf)
      }
    })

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
  private _bodyPromise: Promise<Buffer> | null = null
  private _cachedRequest: Request | null = null

  constructor(
    req: IncomingMessage,
    method: string,
    pathname: string,
    rawUrl: string,
    queryString: string,
    params: Record<string, string>,
  ) {
    super(method, pathname, rawUrl, queryString, params, null)
    this._req = req
  }

  private _getBody(): Promise<Buffer> {
    if (this._bodyPromise === null) {
      this._bodyPromise = readIncomingBody(this._req)
    }
    return this._bodyPromise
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

function writePayloadToNode(res: ServerResponse, payload: Payload, isHead: boolean): void {
  if (res.writableEnded || res.destroyed) return

  const status = payload.status
  const noBodyStatus = status === 204 || status === 304
  const map = payload._headers

  // Zero-Map hot path: pass _flatHeaders straight to res.writeHead!
  if (map === null) {
    const flat = payload._flatHeaders
    if (flat === null) {
      if (noBodyStatus) {
        res.writeHead(status)
        res.end()
        return
      }
      const ct = payload.contentType
      const cl = resolveNodeContentLength(payload)
      if (ct !== null) {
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

function writeResultToNode(res: ServerResponse, result: Payload | Response, isHead: boolean): void {
  if (isPayload(result)) {
    writePayloadToNode(res, result, isHead)
    return
  }
  void writeWebResponseToNode(res, result, isHead).catch(() => {
    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(500)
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
): void {
  const errOut = runSafeErrorHandler(options.onError, err, ctx)
  if (errOut instanceof Promise) {
    errOut.then(
      (resolved) => writeResultToNode(res, resolved, isHead),
      () => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(500)
          res.end()
        }
      },
    )
    return
  }
  writeResultToNode(res, errOut, isHead)
}

export async function startNodeServer(
  router: RadixRouter,
  options: AdapterOptions,
  listenOpts: { port: number; hostname?: string | undefined },
): Promise<Server> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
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
      const ctx = new NodeContext(req, method, pathname, rawUrl, queryString, matched.params)
      try {
        const out = matched.handler(ctx)
        if (out instanceof Promise) {
          out.then(
            (resolved) => writeResultToNode(res, resolved, isHead),
            (err) => handleNodeError(err, ctx, res, isHead, options),
          )
        } else {
          writeResultToNode(res, out, isHead)
        }
      } catch (err) {
        handleNodeError(err, ctx, res, isHead, options)
      }
      return
    }

    const ctx = new NodeContext(req, method, pathname, rawUrl, queryString, EMPTY_PARAMS)

    if (matched.kind === 'method_not_allowed') {
      handleNodeError(methodNotAllowed(matched.allowed), ctx, res, isHead, options)
      return
    }

    try {
      const out = options.notFound(ctx)
      if (out instanceof Promise) {
        out.then(
          (resolved) => writeResultToNode(res, normalizeResult(ctx, resolved), isHead),
          (err) => handleNodeError(err, ctx, res, isHead, options),
        )
      } else {
        writeResultToNode(res, normalizeResult(ctx, out), isHead)
      }
    } catch (err) {
      handleNodeError(err, ctx, res, isHead, options)
    }
  })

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

      resolve({
        port,
        hostname,
        url: `http://${displayHost}:${port}`,
        runtime: 'node',
        close(): Promise<void> {
          return new Promise<void>((resClose, rejClose) => {
            if (!server.listening) {
              resClose()
              return
            }
            server.close((err) => {
              if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
                rejClose(err)
              } else {
                resClose()
              }
            })
            server.closeAllConnections?.()
          })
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
