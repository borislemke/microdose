import { HttpError, badRequest, notAcceptable } from './errors.js'
import { defaultContentTypeForMime, negotiateAccept, resolveMimeType } from './negotiate.js'
import type { ProblemDetails, ProblemDetailsInit } from './problem_types.js'
import { STATUS_TEXT } from './status.js'
import { parseQuery } from './url.js'

export const PAYLOAD_BRAND = Symbol('microdose.payload')

export interface Payload {
  readonly [PAYLOAD_BRAND]: true
  status: number
  headers: Map<string, string | string[]>
  /** Internal materialized Map (null unless user code touches `.headers`). */
  _headers: Map<string, string | string[]> | null
  /** Internal fast plain header map used on hot wire paths until `.headers` Map is accessed. */
  _flatHeaders: Record<string, string | string[]> | null
  body: string | Uint8Array | null
  contentType: string | null
  byteLength: number
  hasArrayHeader: boolean
}

class CaseInsensitiveHeaderMap extends Map<string, string | string[]> {
  private readonly _owner: PayloadImpl

  constructor(owner: PayloadImpl) {
    super()
    this._owner = owner
  }

  override get(key: string): string | string[] | undefined {
    return super.get(key.toLowerCase())
  }

  override has(key: string): boolean {
    return super.has(key.toLowerCase())
  }

  override set(key: string, value: string | string[]): this {
    if (Array.isArray(value)) {
      this._owner.hasArrayHeader = true
    }
    return super.set(key.toLowerCase(), value)
  }

  override delete(key: string): boolean {
    return super.delete(key.toLowerCase())
  }
}

class PayloadImpl implements Payload {
  readonly [PAYLOAD_BRAND] = true as const
  status: number
  _headers: Map<string, string | string[]> | null = null
  _flatHeaders: Record<string, string | string[]> | null
  body: string | Uint8Array | null
  contentType: string | null
  byteLength = -1
  hasArrayHeader: boolean

  constructor(
    status: number,
    flatHeaders: Record<string, string | string[]> | null,
    body: string | Uint8Array | null,
    contentType: string | null,
    hasArrayHeader: boolean,
  ) {
    this.status = status
    this._flatHeaders = flatHeaders
    this.body = body
    this.contentType = contentType
    this.hasArrayHeader = hasArrayHeader
  }

  get headers(): Map<string, string | string[]> {
    if (this._headers === null) {
      const map = new CaseInsensitiveHeaderMap(this)
      const flat = this._flatHeaders
      if (flat !== null) {
        for (const key in flat) {
          const val = flat[key]
          if (val !== undefined) {
            map.set(key, val)
          }
        }
        this._flatHeaders = null
      }
      this._headers = map
    }
    return this._headers
  }

  set headers(value: Map<string, string | string[]>) {
    const map = new CaseInsensitiveHeaderMap(this)
    this.hasArrayHeader = false
    for (const [k, v] of value) {
      map.set(k, v)
    }
    this._headers = map
    this._flatHeaders = null
  }
}

export function getPayloadHeader(payload: Payload, lowerKey: string): string | null {
  const map = payload._headers
  if (map !== null) {
    const val = map.get(lowerKey)
    if (val === undefined) return null
    return Array.isArray(val) ? val.join(', ') : val
  }
  const flat = payload._flatHeaders
  if (flat === null) return null
  const val = flat[lowerKey]
  if (val === undefined) return null
  return Array.isArray(val) ? val.join(', ') : val
}

export function hasPayloadHeader(payload: Payload, lowerKey: string): boolean {
  const map = payload._headers
  if (map !== null) return map.has(lowerKey)
  const flat = payload._flatHeaders
  return flat !== null && flat[lowerKey] !== undefined
}

export function setPayloadHeader(payload: Payload, lowerKey: string, value: string): void {
  const map = payload._headers
  if (map !== null) {
    map.set(lowerKey, value)
    return
  }
  let flat = payload._flatHeaders
  if (flat === null) {
    flat = {}
    payload._flatHeaders = flat
  }
  flat[lowerKey] = value
}

export function deletePayloadHeader(payload: Payload, lowerKey: string): void {
  const map = payload._headers
  if (map !== null) {
    map.delete(lowerKey)
    return
  }
  const flat = payload._flatHeaders
  if (flat !== null && lowerKey in flat) {
    delete flat[lowerKey]
  }
}

export function retainPayloadHeaders(payload: Payload, retainedSet: ReadonlySet<string>): void {
  const map = payload._headers
  if (map !== null) {
    for (const key of map.keys()) {
      if (!retainedSet.has(key)) {
        map.delete(key)
      }
    }
    return
  }
  const flat = payload._flatHeaders
  if (flat === null) return
  const kept: Record<string, string | string[]> = {}
  for (const key in flat) {
    if (retainedSet.has(key)) {
      const val = flat[key]
      if (val !== undefined) kept[key] = val
    }
  }
  payload._flatHeaders = kept
}

export type HandlerResult =
  | Payload
  | Response
  | string
  | Uint8Array
  | Record<string, unknown>
  | unknown[]
  | number
  | boolean
  | null
  | undefined

export type FormatHandlers = Record<string, () => HandlerResult | Promise<HandlerResult>>

export interface RequestSource {
  getHeader(name: string): string | null
  readText(): Promise<string>
  readJson?<T = unknown>(): Promise<T>
  readArrayBuffer(): Promise<ArrayBuffer>
  readRawBody?(): Promise<Uint8Array>
  getSignal?(): AbortSignal
  getRequest(): Request
}

export function isPayload(value: unknown): value is Payload {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[PAYLOAD_BRAND] === true
  )
}

export type ErrorPostHook = (result: Payload | Response) => Payload | Response

export class Context {
  readonly method: string
  readonly url: string
  params: Record<string, string>
  body: unknown = undefined

  protected _path: string | null
  private readonly _queryString: string
  private readonly _source: RequestSource | null
  private _query: Record<string, string | string[]> | null = null
  private _validatedHeaders: Record<string, string | undefined> | null = null
  private _locals: Record<string, unknown> | null = null
  private _status = 200
  private _flatHeaders: Record<string, string | string[]> | null = null
  private _contentType: string | null = null
  private _hasArrayHeader = false
  private _fallbackSignal: AbortSignal | null = null
  private _attachedSignals: AbortSignal[] | null = null
  private _combinedSignal: AbortSignal | null = null
  private _rawBodyCache: Promise<Uint8Array> | null = null
  private _errorPostHooks: ErrorPostHook[] | null = null
  /** Internal flag set by traceContext() so problemErrorHandler respects echoHeaders & custom requestIdHeader. */
  _traceHeadersManaged = false

  constructor(
    method: string,
    path: string | null,
    url: string,
    queryString: string,
    params: Record<string, string>,
    source: RequestSource | null,
  ) {
    this.method = method
    this._path = path
    this.url = url
    this._queryString = queryString
    this.params = params
    this._source = source
  }

  get path(): string {
    if (this._path === null) {
      this._path = this._extractPath()
    }
    return this._path
  }

  protected _extractPath(): string {
    const raw = this.url
    if (raw.charCodeAt(0) === 47) {
      const q = raw.indexOf('?')
      return q === -1 ? raw : raw.slice(0, q)
    }
    const protoIdx = raw.indexOf('://')
    const searchFrom = protoIdx === -1 ? 0 : protoIdx + 3
    const pathStart = raw.indexOf('/', searchFrom)
    if (pathStart === -1) return '/'
    const q = raw.indexOf('?', pathStart)
    return q === -1 ? raw.slice(pathStart) : raw.slice(pathStart, q)
  }

  get query(): Record<string, string | string[]> {
    if (this._query === null) {
      this._query = parseQuery(this._queryString)
    }
    return this._query
  }

  get headers(): Record<string, string | undefined> {
    if (this._validatedHeaders !== null) {
      return this._validatedHeaders
    }
    return this._getHeadersRecord()
  }

  /** Internal helper used by @Handle contract validation to attach validated values in-place. */
  _applyValidated(validated: {
    params?: unknown
    query?: unknown
    body?: unknown
    headers?: unknown
  }): void {
    if ('params' in validated) {
      this.params = validated.params as Record<string, string>
    }
    if ('query' in validated) {
      this._query = validated.query as Record<string, string | string[]>
    }
    if ('body' in validated) {
      this.body = validated.body
    }
    if ('headers' in validated) {
      this._validatedHeaders = validated.headers as Record<string, string | undefined>
    }
  }

  get locals(): Record<string, unknown> {
    if (this._locals === null) {
      this._locals = {}
    }
    return this._locals
  }

  get request(): Request {
    return this._getRequest()
  }

  get signal(): AbortSignal {
    if (this._attachedSignals === null) {
      return this._getSignal()
    }
    if (this._combinedSignal === null) {
      this._combinedSignal = AbortSignal.any([this._getSignal(), ...this._attachedSignals])
    }
    return this._combinedSignal
  }

  /** Internal helper used by timeout middleware to compose request abort signals lazily. */
  _attachSignal(signal: AbortSignal): void {
    if (this._attachedSignals === null) {
      this._attachedSignals = [signal]
    } else {
      this._attachedSignals.push(signal)
    }
    this._combinedSignal = null
  }

  protected _getSignal(): AbortSignal {
    if (this._source?.getSignal) {
      return this._source.getSignal()
    }
    if (this._fallbackSignal === null) {
      this._fallbackSignal = new AbortController().signal
    }
    return this._fallbackSignal
  }

  protected _getHeader(name: string): string | null {
    return this._source ? this._source.getHeader(name.toLowerCase()) : null
  }

  protected _getHeaderLower(lowerName: string): string | null {
    return this._source ? this._source.getHeader(lowerName) : null
  }

  protected _getHeadersRecord(): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = {}
    if (this._source) {
      this._source.getRequest().headers.forEach((value, key) => {
        out[key.toLowerCase()] = value
      })
    }
    return out
  }

  protected _readText(): Promise<string> {
    if (!this._source) return Promise.resolve('')
    return this._source.readText()
  }

  protected _readJson<T = unknown>(): Promise<T> | null {
    return this._source?.readJson ? this._source.readJson<T>() : null
  }

  protected _readArrayBuffer(): Promise<ArrayBuffer> {
    if (!this._source) return Promise.resolve(new ArrayBuffer(0))
    return this._source.readArrayBuffer()
  }

  protected _readRawBody(): Promise<Uint8Array> {
    if (this._rawBodyCache === null) {
      if (this._source?.readRawBody) {
        this._rawBodyCache = this._source.readRawBody()
      } else {
        this._rawBodyCache = this._readArrayBuffer().then((buf) => new Uint8Array(buf))
      }
    }
    return this._rawBodyCache
  }

  protected _getRequest(): Request {
    if (!this._source) {
      return new Request(this.url, { method: this.method })
    }
    return this._source.getRequest()
  }

  get(headerName: string): string | null {
    return this._getHeader(headerName)
  }

  /** Fast internal lookup when caller guarantees header name is already lowercase. */
  getLower(lowerHeaderName: string): string | null {
    return this._getHeaderLower(lowerHeaderName)
  }

  accepts(...types: string[]): string | null {
    return negotiateAccept(this._getHeaderLower('accept'), types)
  }

  readText(): Promise<string> {
    return this._readText()
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    return this._readArrayBuffer()
  }

  rawBody(): Promise<Uint8Array> {
    return this._readRawBody()
  }

  readJson<T = unknown>(): Promise<T> {
    const native = this._readJson<T>()
    if (native !== null) {
      return native.catch((err: unknown) => {
        if (err instanceof HttpError) throw err
        throw badRequest('Invalid JSON body')
      })
    }
    return this._readText().then(
      (raw) => {
        try {
          return JSON.parse(raw) as T
        } catch {
          throw badRequest('Invalid JSON body')
        }
      },
      (err: unknown) => {
        if (err instanceof HttpError) throw err
        throw badRequest('Invalid JSON body')
      },
    )
  }

  json<T = unknown>(): Promise<T>
  json(data: unknown, status?: number): Payload
  json<T = unknown>(...args: [data?: unknown, status?: number | undefined]): Promise<T> | Payload {
    if (args.length === 0) {
      return this.readJson<T>()
    }
    const serialized = JSON.stringify(args[0]) ?? 'null'
    return this._buildPayload(serialized, 'application/json; charset=utf-8', args[1])
  }

  text(): Promise<string>
  text(data: string, status?: number): Payload
  text(...args: [data?: string, status?: number | undefined]): Promise<string> | Payload {
    if (args.length === 0) {
      return this._readText()
    }
    return this._buildPayload(String(args[0] ?? ''), 'text/plain; charset=utf-8', args[1])
  }

  /** Internal helper used by default error handling to clear partial response state. */
  _resetResponse(): void {
    this._status = 200
    this._flatHeaders = null
    this._contentType = null
    this._hasArrayHeader = false
  }

  /** Internal helper for middleware (cors, rateLimit, traceContext) to decorate error responses. */
  _addErrorPostHook(hook: ErrorPostHook): void {
    if (this._errorPostHooks === null) {
      this._errorPostHooks = [hook]
    } else {
      this._errorPostHooks.push(hook)
    }
  }

  /** Internal helper invoked once after an error handler produces a Payload or Response. */
  _applyErrorPostHooks(result: Payload | Response): Payload | Response {
    const hooks = this._errorPostHooks
    if (hooks === null) return result
    this._errorPostHooks = null
    let current = result
    for (let i = 0; i < hooks.length; i++) {
      const hook = hooks[i]
      if (hook) {
        current = hook(current)
      }
    }
    return current
  }

  status(code: number): this {
    this._status = code
    return this
  }

  set(name: string, value: string): this {
    const lower = name.toLowerCase()
    let flat = this._flatHeaders
    if (flat === null) {
      flat = {}
      this._flatHeaders = flat
    }
    flat[lower] = value
    if (lower === 'content-type') {
      this._contentType = value
    }
    return this
  }

  append(name: string, value: string): this {
    const lower = name.toLowerCase()
    let flat = this._flatHeaders
    if (flat === null) {
      flat = {}
      this._flatHeaders = flat
    }
    const existing = flat[lower]
    if (existing === undefined) {
      flat[lower] = value
    } else if (Array.isArray(existing)) {
      existing.push(value)
      this._hasArrayHeader = true
    } else {
      flat[lower] = [existing, value]
      this._hasArrayHeader = true
    }
    if (lower === 'content-type') {
      this._contentType = value
    }
    return this
  }

  vary(field: string): this {
    const trimmed = field.trim()
    if (!trimmed) return this
    let flat = this._flatHeaders
    if (flat === null) {
      flat = { vary: trimmed }
      this._flatHeaders = flat
      return this
    }
    const existing = flat.vary
    if (existing === undefined) {
      flat.vary = trimmed
      return this
    }
    const current = Array.isArray(existing) ? existing.join(', ') : existing
    if (current === '*') return this
    if (trimmed === '*') {
      flat.vary = '*'
      return this
    }
    const lowerTarget = trimmed.toLowerCase()
    const parts = current.split(',')
    for (let i = 0; i < parts.length; i++) {
      if (parts[i]?.trim().toLowerCase() === lowerTarget) {
        return this
      }
    }
    flat.vary = `${current}, ${trimmed}`
    return this
  }

  private _buildPayload(
    body: string | Uint8Array | null,
    defaultContentType: string | null,
    statusOverride?: number,
  ): Payload {
    const status = statusOverride ?? this._status
    const contentType = this._contentType ?? defaultContentType
    return new PayloadImpl(status, this._flatHeaders, body, contentType, this._hasArrayHeader)
  }

  send(data?: unknown): Payload {
    if (data === null || data === undefined) {
      return this._buildPayload(null, null)
    }
    if (typeof data === 'string') {
      return this._buildPayload(data, 'text/html; charset=utf-8')
    }
    if (data instanceof Uint8Array) {
      return this._buildPayload(data, 'application/octet-stream')
    }
    const serialized = JSON.stringify(data) ?? 'null'
    return this._buildPayload(serialized, 'application/json; charset=utf-8')
  }

  html(data: string, status?: number): Payload {
    return this._buildPayload(data, 'text/html; charset=utf-8', status)
  }

  empty(status = 204): Payload {
    return this._buildPayload(null, null, status)
  }

  sendStatus(status: number): Payload {
    if (status === 204 || status === 304) {
      return this._buildPayload(null, null, status)
    }
    const body = STATUS_TEXT[status] ?? String(status)
    return this._buildPayload(body, 'text/plain; charset=utf-8', status)
  }

  problem(init: ProblemDetailsInit): Payload {
    const payload: ProblemDetails = {
      ...init,
      type: init.type ?? 'about:blank',
      title: init.title ?? STATUS_TEXT[init.status] ?? 'Error',
      status: init.status,
      instance: init.instance ?? this.path,
    }
    const serialized = JSON.stringify(payload)
    this.set('content-type', 'application/problem+json; charset=utf-8')
    return this._buildPayload(serialized, 'application/problem+json; charset=utf-8', payload.status)
  }

  format(handlers: FormatHandlers): Payload | Response | Promise<Payload | Response> {
    this.vary('Accept')

    const candidates: string[] = []
    let defaultHandler: (() => HandlerResult | Promise<HandlerResult>) | undefined

    for (const key in handlers) {
      if (key === 'default') {
        defaultHandler = handlers[key]
      } else {
        candidates.push(key)
      }
    }

    const matched = negotiateAccept(this._getHeaderLower('accept'), candidates)
    if (matched !== null) {
      const fn = handlers[matched]
      if (fn) {
        const prevContentType = this._contentType
        if (prevContentType === null) {
          this._contentType = defaultContentTypeForMime(resolveMimeType(matched))
        }
        try {
          const out = fn()
          if (out instanceof Promise) {
            return out.then(
              (resolved) => normalizeResult(this, resolved),
              (err) => {
                this._contentType = prevContentType
                throw err
              },
            )
          }
          return normalizeResult(this, out)
        } catch (err) {
          this._contentType = prevContentType
          throw err
        }
      }
    }

    if (defaultHandler) {
      const out = defaultHandler()
      if (out instanceof Promise) {
        return out.then((resolved) => normalizeResult(this, resolved))
      }
      return normalizeResult(this, out)
    }

    throw notAcceptable(undefined, { vary: 'Accept' })
  }
}

export function normalizeResult(ctx: Context, result: HandlerResult): Payload | Response {
  if (isPayload(result)) return result
  if (result instanceof Response) return result
  return ctx.send(result)
}
