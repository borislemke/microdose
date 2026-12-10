import type { Context, Payload } from './context.js'
import { HttpError } from './errors.js'
import type { Middleware, NextFunction } from './middleware.js'
import { getTraceContext } from './trace.js'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent'

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void
  info(msg: string, fields?: Record<string, unknown>): void
  warn(msg: string, fields?: Record<string, unknown>): void
  error(msg: string, fields?: Record<string, unknown>): void
  child?(bindings: Record<string, unknown>): Logger
}

export interface CreateLoggerOptions {
  readonly service?: string
  readonly level?: LogLevel
  readonly write?: (line: string) => void
  readonly redact?: readonly string[]
  readonly bindings?: Readonly<Record<string, unknown>>
}

export interface RequestLoggerOptions {
  readonly logger?: Logger
  readonly ignorePaths?: readonly string[]
}

const LEVEL_WEIGHT: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
}

const DEFAULT_REDACT_KEYS: readonly string[] = [
  'authorization',
  'cookie',
  'set-cookie',
  'password',
  'token',
  'secret',
  'apikey',
  'api_key',
]

const DEFAULT_IGNORED_PATHS: readonly string[] = ['/healthz', '/readyz', '/startupz']

function serializeError(
  err: Error,
  redactSet: ReadonlySet<string>,
  seen: WeakSet<object>,
): Record<string, unknown> {
  if (seen.has(err)) {
    return { name: err.name, message: err.message, circular: true }
  }
  seen.add(err)
  try {
    const out: Record<string, unknown> = {
      name: err.name,
      message: err.message,
    }
    if (err.stack) out.stack = err.stack
    if (err instanceof HttpError) {
      out.status = err.status
      if (err.code !== undefined) out.code = err.code
    }
    if ('cause' in err && err.cause !== undefined) {
      out.cause = sanitizeValue(err.cause, redactSet, seen)
    }
    return out
  } finally {
    seen.delete(err)
  }
}

function sanitizeValue(
  value: unknown,
  redactSet: ReadonlySet<string>,
  seen: WeakSet<object>,
): unknown {
  if (value === null || value === undefined) return value
  const t = typeof value
  if (t === 'string' || t === 'number' || t === 'boolean') return value
  if (t === 'bigint') return value.toString()
  if (t === 'symbol' || t === 'function') return String(value)
  if (value instanceof Error) return serializeError(value, redactSet, seen)
  if (value instanceof Date) return value.toISOString()
  if (value instanceof RegExp) return value.toString()
  if (value instanceof URL) return value.href

  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    try {
      if (Array.isArray(value)) {
        return value.map((item) => sanitizeValue(item, redactSet, seen))
      }
      const out: Record<string, unknown> = {}
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        if (redactSet.has(key.toLowerCase())) {
          out[key] = '[REDACTED]'
        } else {
          out[key] = sanitizeValue(val, redactSet, seen)
        }
      }
      return out
    } finally {
      seen.delete(value)
    }
  }

  return String(value)
}

function defaultWrite(line: string): void {
  process.stdout.write(`${line}\n`)
}

export function createLogger(options?: CreateLoggerOptions): Logger {
  const level = options?.level ?? 'info'
  const minWeight = LEVEL_WEIGHT[level]
  const write = options?.write ?? defaultWrite
  const redactKeys = options?.redact ?? DEFAULT_REDACT_KEYS
  const redactSet = new Set(redactKeys.map((k) => k.toLowerCase()))
  const baseBindings: Record<string, unknown> = {
    ...(options?.service !== undefined ? { service: options.service } : {}),
    ...(options?.bindings ?? {}),
  }

  function buildLogger(bindings: Record<string, unknown>): Logger {
    const emit = (
      lvl: Exclude<LogLevel, 'silent'>,
      msg: string,
      fields?: Record<string, unknown>,
    ): void => {
      if (LEVEL_WEIGHT[lvl] < minWeight) return

      const trace = getTraceContext()
      const seen = new WeakSet<object>()
      const record: Record<string, unknown> = {
        time: new Date().toISOString(),
        level: lvl,
      }

      for (const [k, v] of Object.entries(bindings)) {
        record[k] = redactSet.has(k.toLowerCase())
          ? '[REDACTED]'
          : sanitizeValue(v, redactSet, seen)
      }

      if (trace) {
        if (record.traceId === undefined) record.traceId = trace.traceId
        if (record.spanId === undefined) record.spanId = trace.spanId
        if (record.requestId === undefined) record.requestId = trace.requestId
      }

      record.msg = msg

      if (fields) {
        for (const [k, v] of Object.entries(fields)) {
          record[k] = redactSet.has(k.toLowerCase())
            ? '[REDACTED]'
            : sanitizeValue(v, redactSet, seen)
        }
      }

      write(JSON.stringify(record))
    }

    return {
      debug(msg, fields) {
        emit('debug', msg, fields)
      },
      info(msg, fields) {
        emit('info', msg, fields)
      },
      warn(msg, fields) {
        emit('warn', msg, fields)
      },
      error(msg, fields) {
        emit('error', msg, fields)
      },
      child(extraBindings: Record<string, unknown>): Logger {
        return buildLogger({ ...bindings, ...extraBindings })
      },
    }
  }

  return buildLogger(baseBindings)
}

export function requestLogger(options?: RequestLoggerOptions): Middleware {
  const logger = options?.logger ?? createLogger()
  const ignoreSet = new Set(options?.ignorePaths ?? DEFAULT_IGNORED_PATHS)

  return async (ctx: Context, next: NextFunction): Promise<Payload | Response> => {
    const path = ctx.path
    if (ignoreSet.has(path)) {
      return next()
    }

    const start = performance.now()
    try {
      const result = await next()
      const durationMs = Math.round((performance.now() - start) * 100) / 100
      const status = result.status
      const fields: Record<string, unknown> = {
        method: ctx.method,
        path,
        status,
        durationMs,
      }
      if (status >= 500) {
        logger.error('http_request', fields)
      } else if (status >= 400) {
        logger.warn('http_request', fields)
      } else {
        logger.info('http_request', fields)
      }
      return result
    } catch (err) {
      const durationMs = Math.round((performance.now() - start) * 100) / 100
      const status = err instanceof HttpError ? err.status : 500
      const fields: Record<string, unknown> = {
        method: ctx.method,
        path,
        status,
        durationMs,
        err,
      }
      if (status >= 500) {
        logger.error('http_request', fields)
      } else {
        logger.warn('http_request', fields)
      }
      throw err
    }
  }
}
