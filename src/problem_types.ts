export interface ValidationIssue {
  readonly path: readonly (string | number)[]
  readonly message: string
  readonly code?: string
}

export interface ProblemDetails {
  readonly type: string
  readonly title: string
  readonly status: number
  readonly detail?: string
  readonly instance?: string
  readonly traceId?: string
  readonly requestId?: string
  readonly issues?: readonly ValidationIssue[]
  readonly [extension: string]: unknown
}

export interface ProblemDetailsInit {
  readonly type?: string
  readonly title?: string
  readonly status: number
  readonly detail?: string
  readonly instance?: string
  readonly traceId?: string
  readonly requestId?: string
  readonly issues?: readonly ValidationIssue[]
  readonly [extension: string]: unknown
}

export function isProblemDetails(value: unknown): value is ProblemDetails {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.status === 'number' && typeof rec.title === 'string' && typeof rec.type === 'string'
  )
}

export interface ServiceClientErrorInit {
  readonly status: number
  readonly method: string
  readonly url: string
  readonly responseHeaders: Headers
  readonly problem?: ProblemDetails
  readonly message?: string
  readonly cause?: unknown
}

export class ServiceClientError extends Error {
  readonly status: number
  readonly method: string
  readonly url: string
  readonly responseHeaders: Headers
  readonly problem: ProblemDetails | undefined

  constructor(init: ServiceClientErrorInit) {
    const fallbackMsg = `${init.method} ${init.url} failed with HTTP ${init.status}`
    const msg = init.message ?? init.problem?.detail ?? init.problem?.title ?? fallbackMsg
    super(msg, init.cause !== undefined ? { cause: init.cause } : undefined)
    this.name = 'ServiceClientError'
    this.status = init.status
    this.method = init.method
    this.url = init.url
    this.responseHeaders = init.responseHeaders
    this.problem = init.problem
  }
}
