import { HttpStatus, STATUS_TEXT } from './status.js'

export class HttpError extends Error {
  readonly status: number
  readonly headers: Readonly<Record<string, string>> | undefined

  constructor(status: number, message?: string, headers?: Record<string, string>) {
    super(message ?? STATUS_TEXT[status] ?? 'Error')
    this.name = 'HttpError'
    this.status = status
    this.headers = headers
  }
}

export function badRequest(message?: string): HttpError {
  return new HttpError(HttpStatus.BAD_REQUEST, message)
}

export function unauthorized(message?: string): HttpError {
  return new HttpError(HttpStatus.UNAUTHORIZED, message)
}

export function forbidden(message?: string): HttpError {
  return new HttpError(HttpStatus.FORBIDDEN, message)
}

export function notFound(message?: string): HttpError {
  return new HttpError(HttpStatus.NOT_FOUND, message)
}

export function methodNotAllowed(allowed: readonly string[], message?: string): HttpError {
  return new HttpError(HttpStatus.METHOD_NOT_ALLOWED, message, {
    allow: allowed.join(', '),
  })
}

export function notAcceptable(message?: string, headers?: Record<string, string>): HttpError {
  return new HttpError(HttpStatus.NOT_ACCEPTABLE, message, headers)
}

export function internalServerError(message?: string): HttpError {
  return new HttpError(HttpStatus.INTERNAL_SERVER_ERROR, message)
}
