import type { ErrorHandler } from './adapters/shared.js'
import { type AmbientTrace, getAmbientTrace } from './ambient_trace.js'
import type { Context, Payload } from './context.js'
import { HttpError } from './errors.js'
import type { ProblemDetails } from './problem_types.js'
import { STATUS_TEXT } from './status.js'

export interface ProblemOptions {
  readonly exposeInternalErrors?: boolean
}

export interface ProblemErrorHandlerOptions extends ProblemOptions {
  readonly onError?: (err: unknown, ctx: Context) => void
}

function resolveTraceFields(ctx: Context): {
  traceId: string | undefined
  requestId: string | undefined
  traceparent: string | undefined
} {
  const localTrace = ctx.locals.trace as Partial<AmbientTrace> | undefined
  const localReqId = typeof ctx.locals.requestId === 'string' ? ctx.locals.requestId : undefined
  const ambient = localTrace ? undefined : getAmbientTrace()

  const traceId = typeof localTrace?.traceId === 'string' ? localTrace.traceId : ambient?.traceId
  const requestId =
    localReqId ??
    (typeof localTrace?.requestId === 'string' ? localTrace.requestId : ambient?.requestId)
  const traceparent =
    typeof localTrace?.traceparent === 'string' ? localTrace.traceparent : ambient?.traceparent

  return { traceId, requestId, traceparent }
}

export function toProblemDetails(
  err: unknown,
  ctx: Context,
  options?: ProblemOptions,
): ProblemDetails {
  const exposeInternalErrors = options?.exposeInternalErrors ?? false
  const { traceId, requestId } = resolveTraceFields(ctx)
  const instance = ctx.path

  if (err instanceof HttpError) {
    const status = err.status
    const title = STATUS_TEXT[status] ?? 'Error'
    const base: Record<string, unknown> = {}
    if (err.extensions) {
      for (const [key, value] of Object.entries(err.extensions)) {
        base[key] = value
      }
    }
    base.type = err.type ?? 'about:blank'
    base.title = title
    base.status = status
    base.detail = err.message
    base.instance = instance
    if (err.code !== undefined) base.code = err.code
    if (err.issues !== undefined) base.issues = err.issues
    if (traceId !== undefined) base.traceId = traceId
    if (requestId !== undefined) base.requestId = requestId
    return base as unknown as ProblemDetails
  }

  const problem: Record<string, unknown> = {
    type: 'about:blank',
    title: STATUS_TEXT[500] ?? 'Internal Server Error',
    status: 500,
    instance,
  }
  if (exposeInternalErrors) {
    problem.detail = err instanceof Error ? err.message : String(err)
  }
  if (traceId !== undefined) problem.traceId = traceId
  if (requestId !== undefined) problem.requestId = requestId
  return problem as unknown as ProblemDetails
}

export function sendProblem(
  ctx: Context,
  problem: ProblemDetails,
  headers?: Readonly<Record<string, string>>,
): Payload {
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      ctx.set(key, value)
    }
  }
  return ctx.problem(problem)
}

export function problemErrorHandler(options?: ProblemErrorHandlerOptions): ErrorHandler {
  return (err: unknown, ctx: Context): Payload => {
    if (options?.onError) {
      try {
        options.onError(err, ctx)
      } catch {
        // Never allow error observer hook to break problem+json serialization.
      }
    }

    const { requestId, traceparent } = resolveTraceFields(ctx)
    ctx._resetResponse()

    const headers: Record<string, string> = {}
    if (err instanceof HttpError && err.headers) {
      for (const [key, value] of Object.entries(err.headers)) {
        headers[key.toLowerCase()] = value
      }
    }
    if (!ctx._traceHeadersManaged) {
      if (traceparent !== undefined && headers.traceparent === undefined) {
        headers.traceparent = traceparent
      }
      if (requestId !== undefined && headers['x-request-id'] === undefined) {
        headers['x-request-id'] = requestId
      }
    }

    const problem = toProblemDetails(err, ctx, options)
    return sendProblem(ctx, problem, headers)
  }
}
