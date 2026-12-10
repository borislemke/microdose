import { getAmbientTrace } from './ambient_trace.js'
import type {
  AnyContractOperation,
  ClientInputOf,
  Contract,
  ContractOperationsMap,
  ResponseOf,
} from './contract.js'
import { ServiceClientError, isProblemDetails } from './problem_types.js'
import { validateSchema } from './schema.js'

export interface RetryOptions {
  readonly maxAttempts?: number
  readonly baseDelayMs?: number
  readonly maxDelayMs?: number
  readonly retryOn?: readonly number[]
  readonly retryNonIdempotent?: boolean
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface ClientOptions {
  readonly baseUrl: string
  readonly timeoutMs?: number
  readonly retries?: false | RetryOptions
  readonly headers?:
    | Readonly<Record<string, string>>
    | (() => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>)
  readonly fetch?: FetchLike
  readonly propagateTrace?: boolean
  readonly validateResponse?: boolean
}

export interface ClientCallOptions {
  readonly headers?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

type HasRequiredKeys<T> = Record<never, never> extends T ? false : true

export type ClientMethod<TOp extends AnyContractOperation> = HasRequiredKeys<
  ClientInputOf<TOp>
> extends true
  ? (input: ClientInputOf<TOp>, options?: ClientCallOptions) => Promise<ResponseOf<TOp>>
  : (input?: ClientInputOf<TOp>, options?: ClientCallOptions) => Promise<ResponseOf<TOp>>

export type ContractClient<TOps extends ContractOperationsMap> = {
  readonly [K in keyof TOps]: ClientMethod<TOps[K]>
}

const DEFAULT_RETRY_STATUSES: readonly number[] = [429, 502, 503, 504]
const SAFE_IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS'])

function randomHexBytes(byteCount: number): string {
  const bytes = new Uint8Array(byteCount)
  globalThis.crypto.getRandomValues(bytes)
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0')
  }
  return out
}

function generateChildSpanId(): string {
  for (let i = 0; i < 4; i++) {
    const id = randomHexBytes(8)
    if (id !== '0000000000000000') return id
  }
  return '0000000000000001'
}

function interpolatePath(
  template: string,
  params: Readonly<Record<string, unknown>> | undefined,
): string {
  if (!template.includes(':')) return template
  return template.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_match, key: string) => {
    const raw = params?.[key]
    if (raw === undefined || raw === null) {
      throw new Error(`Missing required path parameter "${key}" for route "${template}"`)
    }
    return encodeURIComponent(String(raw))
  })
}

function buildUrl(
  baseUrl: string,
  template: string,
  params: Readonly<Record<string, unknown>> | undefined,
  query: Readonly<Record<string, unknown>> | undefined,
): string {
  const trimmedBase = baseUrl.replace(/\/+$/, '')
  const path = interpolatePath(template, params)
  let url = `${trimmedBase}${path}`
  if (query) {
    const qs = new URLSearchParams()
    for (const [key, val] of Object.entries(query)) {
      if (val === undefined) continue
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          const item = val[i]
          if (item !== undefined) qs.append(key, String(item))
        }
      } else {
        qs.append(key, String(val))
      }
    }
    const encoded = qs.toString()
    if (encoded.length > 0) {
      url += `?${encoded}`
    }
  }
  return url
}

function parseRetryAfterMs(headerVal: string | null, maxDelayMs: number): number | null {
  if (!headerVal) return null
  const seconds = Number(headerVal)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxDelayMs, Math.round(seconds * 1000))
  }
  const timestamp = Date.parse(headerVal)
  if (Number.isFinite(timestamp)) {
    const delta = timestamp - Date.now()
    return Math.min(maxDelayMs, Math.max(0, delta))
  }
  return null
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('Aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function createTimeoutError(timeoutMs: number): Error {
  const message = `Request timed out after ${timeoutMs}ms`
  if (typeof DOMException === 'function') {
    return new DOMException(message, 'TimeoutError')
  }
  const err = new Error(message)
  err.name = 'TimeoutError'
  return err
}

function createAttemptSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): { signal: AbortSignal | undefined; cleanup: () => void } {
  const hasTimeout = timeoutMs !== undefined && timeoutMs > 0 && Number.isFinite(timeoutMs)
  if (!hasTimeout) {
    return { signal: callerSignal, cleanup: () => {} }
  }

  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let onCallerAbort: (() => void) | undefined

  const cleanup = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort)
      onCallerAbort = undefined
    }
  }

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason)
      return { signal: controller.signal, cleanup }
    }
    onCallerAbort = () => {
      cleanup()
      controller.abort(callerSignal.reason)
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true })
  }

  timer = setTimeout(() => {
    timer = undefined
    cleanup()
    controller.abort(createTimeoutError(timeoutMs))
  }, timeoutMs)

  return { signal: controller.signal, cleanup }
}

async function decodeErrorResponse(
  res: Response,
  method: string,
  url: string,
): Promise<ServiceClientError> {
  const ct = res.headers.get('content-type') ?? ''
  if (ct.includes('application/problem+json') || ct.includes('application/json')) {
    try {
      const parsed: unknown = await res.json()
      if (isProblemDetails(parsed)) {
        return new ServiceClientError({
          status: res.status,
          method,
          url,
          responseHeaders: res.headers,
          problem: parsed,
        })
      }
      if (typeof parsed === 'object' && parsed !== null) {
        const rec = parsed as Record<string, unknown>
        const message =
          typeof rec.detail === 'string'
            ? rec.detail
            : typeof rec.message === 'string'
              ? rec.message
              : typeof rec.error === 'string'
                ? rec.error
                : undefined
        return new ServiceClientError({
          status: res.status,
          method,
          url,
          responseHeaders: res.headers,
          ...(message !== undefined ? { message } : {}),
        })
      }
    } catch {
      // Ignore unparseable error bodies and fall back to status error.
    }
  } else {
    try {
      const text = await res.text()
      if (text.length > 0 && text.length <= 512) {
        return new ServiceClientError({
          status: res.status,
          method,
          url,
          responseHeaders: res.headers,
          message: text,
        })
      }
    } catch {
      // Ignore body read error.
    }
  }

  return new ServiceClientError({
    status: res.status,
    method,
    url,
    responseHeaders: res.headers,
  })
}

async function resolveOperationCall(
  op: AnyContractOperation,
  options: ClientOptions,
  input: Record<string, unknown> | undefined,
  callOpts: ClientCallOptions | undefined,
): Promise<unknown> {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const method = op.method
  const params = input?.params as Readonly<Record<string, unknown>> | undefined
  const query = input?.query as Readonly<Record<string, unknown>> | undefined
  const body = input?.body
  const inputHeaders = input?.headers as Readonly<Record<string, unknown>> | undefined

  const url = buildUrl(options.baseUrl, op.fullPath, params, query)

  const headers = new Headers()
  const baseHeaders =
    typeof options.headers === 'function' ? await options.headers() : options.headers
  if (baseHeaders) {
    for (const [k, v] of Object.entries(baseHeaders)) {
      headers.set(k, v)
    }
  }
  if (inputHeaders) {
    for (const [k, v] of Object.entries(inputHeaders)) {
      if (v !== undefined) headers.set(k, String(v))
    }
  }
  if (callOpts?.headers) {
    for (const [k, v] of Object.entries(callOpts.headers)) {
      headers.set(k, v)
    }
  }

  if (options.propagateTrace !== false) {
    const ambient = getAmbientTrace()
    if (ambient) {
      if (!headers.has('traceparent')) {
        headers.set(
          'traceparent',
          `00-${ambient.traceId}-${generateChildSpanId()}-${ambient.traceFlags}`,
        )
      }
      if (ambient.tracestate && !headers.has('tracestate')) {
        headers.set('tracestate', ambient.tracestate)
      }
      if (ambient.requestId && !headers.has('x-request-id')) {
        headers.set('x-request-id', ambient.requestId)
      }
    }
  }

  const hasBody = body !== undefined && method !== 'GET' && method !== 'HEAD'
  let serializedBody: string | undefined
  if (hasBody) {
    serializedBody = JSON.stringify(body)
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/json')
    }
  }
  if (!headers.has('accept')) {
    headers.set('accept', 'application/json, application/problem+json;q=0.9')
  }

  const retryCfg = options.retries === false ? undefined : options.retries
  const isIdempotentCall =
    SAFE_IDEMPOTENT_METHODS.has(method) ||
    op.spec.idempotent === true ||
    headers.has('idempotency-key') ||
    retryCfg?.retryNonIdempotent === true

  const maxAttempts = retryCfg && isIdempotentCall ? Math.max(1, retryCfg.maxAttempts ?? 3) : 1
  const baseDelayMs = retryCfg?.baseDelayMs ?? 100
  const maxDelayMs = retryCfg?.maxDelayMs ?? 5_000
  const retryStatuses = new Set(retryCfg?.retryOn ?? DEFAULT_RETRY_STATUSES)
  const effectiveTimeoutMs = callOpts?.timeoutMs ?? options.timeoutMs ?? 10_000

  let lastError: unknown

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let retryDelayMs: number | null = null
    const { signal, cleanup } = createAttemptSignal(callOpts?.signal, effectiveTimeoutMs)

    try {
      const init: RequestInit = {
        method,
        headers,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        ...(signal !== undefined ? { signal } : {}),
      }

      let res: Response | undefined
      try {
        res = await fetchImpl(url, init)
      } catch (err) {
        lastError = err
        if (callOpts?.signal?.aborted || attempt >= maxAttempts) {
          throw err
        }
        retryDelayMs = Math.random() * Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1))
      }

      if (res !== undefined) {
        if (!res.ok) {
          if (attempt < maxAttempts && retryStatuses.has(res.status)) {
            void res.body?.cancel().catch(() => {})
            const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'), maxDelayMs)
            retryDelayMs =
              retryAfter ?? Math.random() * Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1))
          } else {
            throw await decodeErrorResponse(res, method, url)
          }
        } else {
          if (res.status === 204 || res.status === 205 || res.status === 304 || method === 'HEAD') {
            return undefined
          }

          const ct = res.headers.get('content-type') ?? ''
          let data: unknown
          if (ct.includes('json')) {
            const rawText = await res.text()
            data = rawText.length === 0 ? undefined : (JSON.parse(rawText) as unknown)
          } else if (res.headers.get('content-length') === '0' && !ct.startsWith('text/')) {
            return undefined
          } else {
            data = await res.text()
          }

          if (options.validateResponse && op.spec.response) {
            const checked = await validateSchema(op.spec.response, data, ['response'])
            if (!checked.ok) {
              throw new ServiceClientError({
                status: res.status,
                method,
                url,
                responseHeaders: res.headers,
                message: `Response schema validation failed: ${checked.issues[0]?.message ?? 'invalid response'}`,
              })
            }
            return checked.value
          }

          return data
        }
      }
    } finally {
      cleanup()
    }

    if (retryDelayMs !== null) {
      await sleep(retryDelayMs, callOpts?.signal)
    }
  }

  throw lastError
}

export function createClient<TPrefix extends string, TOps extends ContractOperationsMap>(
  contract: Contract<TPrefix, TOps>,
  options: ClientOptions,
): ContractClient<TOps> {
  const client: Record<string, unknown> = {}

  for (const [opName, op] of Object.entries(contract.operations)) {
    client[opName] = (input?: Record<string, unknown>, callOpts?: ClientCallOptions) =>
      resolveOperationCall(op, options, input, callOpts)
  }

  return client as ContractClient<TOps>
}
