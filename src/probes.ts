import type { Context, Payload } from './context.js'

export type HealthCheckFn =
  | ((signal: AbortSignal) => boolean | undefined)
  | ((signal: AbortSignal) => Promise<boolean | undefined>)
  | ((signal: AbortSignal) => void)
  | ((signal: AbortSignal) => Promise<void>)

export interface ReadinessCheck {
  readonly name: string
  readonly check: HealthCheckFn
  readonly timeoutMs?: number
  readonly cacheTtlMs?: number
  readonly critical?: boolean
}

export interface ProbeCheckResult {
  readonly name: string
  readonly ok: boolean
  readonly critical: boolean
  readonly latencyMs: number
  readonly error?: string
  readonly cached: boolean
}

export interface ReadinessReport {
  readonly ready: boolean
  readonly status: 'ok' | 'degraded' | 'draining' | 'unready'
  readonly service: string
  readonly checks: readonly ProbeCheckResult[]
}

export interface ProbeControllerOptions {
  readonly service: string
  readonly version?: string
  readonly checks?: readonly ReadinessCheck[]
}

interface CacheEntry {
  readonly result: ProbeCheckResult
  readonly expiresAt: number
}

const DEFAULT_CHECK_TIMEOUT_MS = 3_000
const DEFAULT_CACHE_TTL_MS = 5_000

async function executeSingleCheck(spec: ReadinessCheck): Promise<ProbeCheckResult> {
  const timeoutMs = spec.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS
  const critical = spec.critical ?? true
  const start = performance.now()
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Readiness check "${spec.name}" timed out after ${timeoutMs}ms`)
      controller.abort(err)
      reject(err)
    }, timeoutMs)
    timer.unref?.()
  })

  try {
    const checkPromise = Promise.resolve().then(() => spec.check(controller.signal))
    // Avoid unhandled rejection if check rejects after timeout won the race.
    checkPromise.catch(() => {})
    const outcome = await Promise.race([checkPromise, timeoutPromise])
    const latencyMs = Math.round((performance.now() - start) * 100) / 100
    const ok = outcome !== false
    return {
      name: spec.name,
      ok,
      critical,
      latencyMs,
      ...(ok ? {} : { error: 'Check returned false' }),
      cached: false,
    }
  } catch (err) {
    const latencyMs = Math.round((performance.now() - start) * 100) / 100
    return {
      name: spec.name,
      ok: false,
      critical,
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
      cached: false,
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export class ProbeController {
  readonly service: string
  readonly version: string | undefined
  private readonly _checks: readonly ReadinessCheck[]
  private readonly _startedAt = Date.now()
  private readonly _cache = new Map<string, CacheEntry>()
  private readonly _inFlight = new Map<string, Promise<ProbeCheckResult>>()
  private _started = false
  private _draining = false

  constructor(options: ProbeControllerOptions) {
    this.service = options.service
    this.version = options.version
    this._checks = options.checks ? options.checks.slice() : []
  }

  get isStarted(): boolean {
    return this._started
  }

  get isDraining(): boolean {
    return this._draining
  }

  markStarted(): void {
    this._started = true
  }

  markDraining(): void {
    this._draining = true
  }

  resetCache(): void {
    this._cache.clear()
  }

  private runCheckCached(spec: ReadinessCheck): Promise<ProbeCheckResult> {
    const ttl = spec.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    const now = Date.now()

    if (ttl > 0) {
      const cached = this._cache.get(spec.name)
      if (cached && cached.expiresAt > now) {
        return Promise.resolve({ ...cached.result, cached: true })
      }
    }

    const existing = this._inFlight.get(spec.name)
    if (existing) return existing

    const running = executeSingleCheck(spec)
      .then((result) => {
        if (ttl > 0) {
          this._cache.set(spec.name, { result, expiresAt: Date.now() + ttl })
        }
        return result
      })
      .finally(() => {
        this._inFlight.delete(spec.name)
      })

    this._inFlight.set(spec.name, running)
    return running
  }

  async runReadinessChecks(): Promise<ReadinessReport> {
    if (this._draining) {
      return {
        ready: false,
        status: 'draining',
        service: this.service,
        checks: [],
      }
    }

    if (this._checks.length === 0) {
      return {
        ready: true,
        status: 'ok',
        service: this.service,
        checks: [],
      }
    }

    const results = await Promise.all(this._checks.map((spec) => this.runCheckCached(spec)))

    // Re-check draining flag in case shutdown began while readiness checks were in flight.
    if (this._draining) {
      return {
        ready: false,
        status: 'draining',
        service: this.service,
        checks: [],
      }
    }

    let hasCriticalFailure = false
    let hasNonCriticalFailure = false
    for (let i = 0; i < results.length; i++) {
      const r = results[i]
      if (!r || r.ok) continue
      if (r.critical) {
        hasCriticalFailure = true
      } else {
        hasNonCriticalFailure = true
      }
    }

    if (hasCriticalFailure) {
      return { ready: false, status: 'unready', service: this.service, checks: results }
    }
    if (hasNonCriticalFailure) {
      return { ready: true, status: 'degraded', service: this.service, checks: results }
    }
    return { ready: true, status: 'ok', service: this.service, checks: results }
  }

  healthz(ctx: Context): Payload {
    const uptimeSec = Math.floor((Date.now() - this._startedAt) / 1000)
    return ctx.set('cache-control', 'no-store').json(
      {
        status: 'ok',
        service: this.service,
        ...(this.version !== undefined ? { version: this.version } : {}),
        uptimeSec,
      },
      200,
    )
  }

  startupz(ctx: Context): Payload {
    ctx.set('cache-control', 'no-store')
    if (this._draining) {
      return ctx.json({ status: 'draining', service: this.service }, 503)
    }
    if (!this._started) {
      return ctx.json({ status: 'starting', service: this.service }, 503)
    }
    return ctx.json({ status: 'started', service: this.service }, 200)
  }

  async readyz(ctx: Context): Promise<Payload> {
    const report = await this.runReadinessChecks()
    return ctx.set('cache-control', 'no-store').json(report, report.ready ? 200 : 503)
  }
}
