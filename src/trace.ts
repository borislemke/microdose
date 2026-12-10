import { AsyncLocalStorage } from 'node:async_hooks'
import {
  type AmbientTrace,
  getAmbientTraceProvider,
  setAmbientTraceProvider,
} from './ambient_trace.js'
import { type Context, type Payload, isPayload, setPayloadHeader } from './context.js'
import type { Middleware, NextFunction } from './middleware.js'

export interface TraceContext extends AmbientTrace {
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId?: string
  readonly traceFlags: string
  readonly traceparent: string
  readonly tracestate?: string
  readonly requestId: string
}

export interface ParsedTraceparent {
  readonly version: string
  readonly traceId: string
  readonly spanId: string
  readonly traceFlags: string
}

export interface TraceContextOptions {
  readonly requestIdHeader?: string
  readonly echoHeaders?: boolean
}

const ALL_ZERO_TRACE_ID = '00000000000000000000000000000000'
const ALL_ZERO_SPAN_ID = '0000000000000000'
const TRACEPARENT_V00_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/
const TRACEPARENT_FUTURE_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.*)?$/

const traceStorage = new AsyncLocalStorage<TraceContext>()
const traceStorageProvider = (): AmbientTrace | undefined => traceStorage.getStore()

function ensureAmbientRegistered(): void {
  if (getAmbientTraceProvider() === undefined) {
    setAmbientTraceProvider(traceStorageProvider)
  }
}

ensureAmbientRegistered()

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  globalThis.crypto.getRandomValues(bytes)
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, '0')
  }
  return hex
}

export function generateTraceId(): string {
  for (let i = 0; i < 4; i++) {
    const id = randomHex(16)
    if (id !== ALL_ZERO_TRACE_ID) return id
  }
  return '00000000000000000000000000000001'
}

export function generateSpanId(): string {
  for (let i = 0; i < 4; i++) {
    const id = randomHex(8)
    if (id !== ALL_ZERO_SPAN_ID) return id
  }
  return '0000000000000001'
}

export function parseTraceparent(header: string | null | undefined): ParsedTraceparent | null {
  if (!header) return null
  const trimmed = header.trim()
  if (trimmed.length < 55) return null

  const v00 = TRACEPARENT_V00_RE.exec(trimmed)
  if (v00) {
    const traceId = v00[1] ?? ''
    const spanId = v00[2] ?? ''
    const traceFlags = v00[3] ?? '01'
    if (traceId === ALL_ZERO_TRACE_ID || spanId === ALL_ZERO_SPAN_ID) {
      return null
    }
    return { version: '00', traceId, spanId, traceFlags }
  }

  const future = TRACEPARENT_FUTURE_RE.exec(trimmed)
  if (!future) return null
  const version = future[1] ?? ''
  if (version === '00' || version === 'ff') return null
  const traceId = future[2] ?? ''
  const spanId = future[3] ?? ''
  const traceFlags = future[4] ?? '01'
  if (traceId === ALL_ZERO_TRACE_ID || spanId === ALL_ZERO_SPAN_ID) {
    return null
  }
  return { version, traceId, spanId, traceFlags }
}

export function getTraceContext(): TraceContext | undefined {
  ensureAmbientRegistered()
  return traceStorage.getStore()
}

export function runWithTraceContext<T>(trace: TraceContext, fn: () => T): T {
  ensureAmbientRegistered()
  return traceStorage.run(trace, fn)
}

function attachTraceHeaders(
  result: Payload | Response,
  traceparent: string,
  requestIdHeaderLower: string,
  requestId: string,
): Payload | Response {
  if (isPayload(result)) {
    setPayloadHeader(result, 'traceparent', traceparent)
    setPayloadHeader(result, requestIdHeaderLower, requestId)
    return result
  }
  const headers = new Headers(result.headers)
  headers.set('traceparent', traceparent)
  headers.set(requestIdHeaderLower, requestId)
  return new Response(result.body, { status: result.status, headers })
}

export function traceContext(options?: TraceContextOptions): Middleware {
  ensureAmbientRegistered()
  const requestIdHeaderLower = (options?.requestIdHeader ?? 'x-request-id').toLowerCase()
  const echoHeaders = options?.echoHeaders ?? true

  return (ctx: Context, next: NextFunction): Promise<Payload | Response> => {
    ensureAmbientRegistered()
    const parsed = parseTraceparent(ctx.getLower('traceparent'))
    const traceId = parsed ? parsed.traceId : generateTraceId()
    const spanId = generateSpanId()
    const traceFlags = parsed ? parsed.traceFlags : '01'
    const traceparent = `00-${traceId}-${spanId}-${traceFlags}`

    const rawTracestate = ctx.getLower('tracestate')?.trim()
    const incomingReqId = ctx.getLower(requestIdHeaderLower)?.trim()
    const requestId =
      incomingReqId && incomingReqId.length > 0 && incomingReqId.length <= 128
        ? incomingReqId
        : globalThis.crypto.randomUUID()

    const trace: TraceContext = {
      traceId,
      spanId,
      ...(parsed ? { parentSpanId: parsed.spanId } : {}),
      traceFlags,
      traceparent,
      ...(rawTracestate && rawTracestate.length > 0 ? { tracestate: rawTracestate } : {}),
      requestId,
    }

    ctx.locals.trace = trace
    ctx.locals.requestId = requestId
    ctx._traceHeadersManaged = true

    return traceStorage.run(trace, async () => {
      try {
        const result = await next()
        if (!echoHeaders) return result
        return attachTraceHeaders(result, traceparent, requestIdHeaderLower, requestId)
      } catch (err) {
        if (echoHeaders) {
          ctx._addErrorPostHook((res) =>
            attachTraceHeaders(res, traceparent, requestIdHeaderLower, requestId),
          )
        }
        throw err
      }
    })
  }
}
