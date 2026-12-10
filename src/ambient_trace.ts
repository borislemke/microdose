export interface AmbientTrace {
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId?: string
  readonly traceFlags: string
  readonly traceparent: string
  readonly tracestate?: string
  readonly requestId: string
}

export type AmbientTraceProvider = () => AmbientTrace | undefined

const AMBIENT_TRACE_PROVIDER_SYMBOL = Symbol.for('microdose.ambientTraceProvider')

interface GlobalWithAmbientTrace {
  [AMBIENT_TRACE_PROVIDER_SYMBOL]?: AmbientTraceProvider
}

export function getAmbientTraceProvider(): AmbientTraceProvider | undefined {
  return (globalThis as GlobalWithAmbientTrace)[AMBIENT_TRACE_PROVIDER_SYMBOL]
}

export function setAmbientTraceProvider(provider: AmbientTraceProvider | undefined): void {
  const g = globalThis as GlobalWithAmbientTrace
  if (provider === undefined) {
    delete g[AMBIENT_TRACE_PROVIDER_SYMBOL]
  } else {
    g[AMBIENT_TRACE_PROVIDER_SYMBOL] = provider
  }
}

export function getAmbientTrace(): AmbientTrace | undefined {
  const provider = (globalThis as GlobalWithAmbientTrace)[AMBIENT_TRACE_PROVIDER_SYMBOL]
  return provider ? provider() : undefined
}
