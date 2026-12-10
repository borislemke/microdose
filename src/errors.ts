import type { ValidationIssue } from './problem_types.js'
import { HttpStatus, STATUS_TEXT } from './status.js'

export interface HttpErrorOptions {
  readonly type?: string
  readonly code?: string
  readonly issues?: readonly ValidationIssue[]
  readonly extensions?: Readonly<Record<string, unknown>>
  readonly cause?: unknown
}

export class HttpError extends Error {
  readonly status: number
  readonly headers: Readonly<Record<string, string>> | undefined
  readonly type: string | undefined
  readonly code: string | undefined
  readonly issues: readonly ValidationIssue[] | undefined
  readonly extensions: Readonly<Record<string, unknown>> | undefined

  constructor(
    status: number,
    message?: string,
    headers?: Record<string, string>,
    options?: HttpErrorOptions,
  ) {
    super(
      message ?? STATUS_TEXT[status] ?? 'Error',
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    )
    this.name = 'HttpError'
    this.status = status
    this.headers = headers
    this.type = options?.type
    this.code = options?.code
    this.issues = options?.issues
    this.extensions = options?.extensions
  }
}

export function badRequest(message?: string, options?: HttpErrorOptions): HttpError {
  return new HttpError(HttpStatus.BAD_REQUEST, message, undefined, options)
}

export function unauthorized(message?: string, options?: HttpErrorOptions): HttpError {
  return new HttpError(HttpStatus.UNAUTHORIZED, message, undefined, options)
}

export function forbidden(message?: string, options?: HttpErrorOptions): HttpError {
  return new HttpError(HttpStatus.FORBIDDEN, message, undefined, options)
}

export function notFound(message?: string, options?: HttpErrorOptions): HttpError {
  return new HttpError(HttpStatus.NOT_FOUND, message, undefined, options)
}

export function methodNotAllowed(allowed: readonly string[], message?: string): HttpError {
  return new HttpError(HttpStatus.METHOD_NOT_ALLOWED, message, {
    allow: allowed.join(', '),
  })
}

export function notAcceptable(message?: string, headers?: Record<string, string>): HttpError {
  return new HttpError(HttpStatus.NOT_ACCEPTABLE, message, headers)
}

export function conflict(message?: string, options?: HttpErrorOptions): HttpError {
  return new HttpError(HttpStatus.CONFLICT, message, undefined, options)
}

export function payloadTooLarge(message?: string): HttpError {
  return new HttpError(HttpStatus.CONTENT_TOO_LARGE, message)
}

export function unprocessableContent(
  message?: string,
  issues?: readonly ValidationIssue[],
): HttpError {
  return new HttpError(
    HttpStatus.UNPROCESSABLE_CONTENT,
    message,
    undefined,
    issues !== undefined ? { issues } : undefined,
  )
}

export function validationError(
  issues: readonly ValidationIssue[],
  message = 'Validation failed',
): HttpError {
  return new HttpError(HttpStatus.UNPROCESSABLE_CONTENT, message, undefined, {
    type: 'about:blank',
    code: 'VALIDATION_ERROR',
    issues,
  })
}

export function tooManyRequests(retryAfterSec?: number, message?: string): HttpError {
  const headers =
    retryAfterSec !== undefined
      ? { 'retry-after': String(Math.max(0, Math.ceil(retryAfterSec))) }
      : undefined
  return new HttpError(HttpStatus.TOO_MANY_REQUESTS, message, headers)
}

export function internalServerError(message?: string): HttpError {
  return new HttpError(HttpStatus.INTERNAL_SERVER_ERROR, message)
}

export function serviceUnavailable(message?: string, retryAfterSec?: number): HttpError {
  const headers =
    retryAfterSec !== undefined
      ? { 'retry-after': String(Math.max(0, Math.ceil(retryAfterSec))) }
      : undefined
  return new HttpError(HttpStatus.SERVICE_UNAVAILABLE, message, headers)
}

export function gatewayTimeout(message?: string): HttpError {
  return new HttpError(HttpStatus.GATEWAY_TIMEOUT, message)
}
