import { type Context, type HandlerResult, type Payload, normalizeResult } from './context.js'

export type NextFunction = () => Promise<Payload | Response>

export type Middleware = (
  ctx: Context,
  next: NextFunction,
) => HandlerResult | Promise<HandlerResult>

export type RouteHandler = (ctx: Context) => HandlerResult | Promise<HandlerResult>

export type CompiledPipeline = (ctx: Context) => Payload | Response | Promise<Payload | Response>

export type SyncPostHook = (
  ctx: Context,
  result: Payload | Response,
) => Payload | Response | Promise<Payload | Response>

export const SYNC_POST_HOOK = Symbol('microdose.syncPostHook')
export const PREFLIGHT_MIDDLEWARE = Symbol('microdose.preflightMiddleware')

interface SyncPostHookMiddleware extends Middleware {
  readonly [SYNC_POST_HOOK]?: SyncPostHook
  readonly [PREFLIGHT_MIDDLEWARE]?: true
}

export function attachSyncPostHook(mw: Middleware, hook: SyncPostHook): Middleware {
  ;(mw as { [SYNC_POST_HOOK]?: SyncPostHook })[SYNC_POST_HOOK] = hook
  return mw
}

export function markPreflightMiddleware(mw: Middleware): Middleware {
  ;(mw as { [PREFLIGHT_MIDDLEWARE]?: true })[PREFLIGHT_MIDDLEWARE] = true
  return mw
}

export function isPreflightMiddleware(mw: Middleware): boolean {
  return (mw as SyncPostHookMiddleware)[PREFLIGHT_MIDDLEWARE] === true
}

function getSyncPostHook(mw: Middleware): SyncPostHook | undefined {
  return (mw as SyncPostHookMiddleware)[SYNC_POST_HOOK]
}

function wrapBaseHandler(handler: RouteHandler): CompiledPipeline {
  return (ctx: Context): Payload | Response | Promise<Payload | Response> => {
    const res = handler(ctx)
    if (res instanceof Promise) {
      return res.then((resolved) => normalizeResult(ctx, resolved))
    }
    return normalizeResult(ctx, res)
  }
}

function runHooksFrom(
  hooks: readonly SyncPostHook[],
  startIdx: number,
  ctx: Context,
  initial: Payload | Response,
): Payload | Response | Promise<Payload | Response> {
  let current: Payload | Response = initial
  for (let i = startIdx; i < hooks.length; i++) {
    const hook = hooks[i]
    if (!hook) continue
    const nextRes = hook(ctx, current)
    if (nextRes instanceof Promise) {
      const nextStart = i + 1
      return nextStart < hooks.length
        ? nextRes.then((resolved) => runHooksFrom(hooks, nextStart, ctx, resolved))
        : nextRes
    }
    current = nextRes
  }
  return current
}

function wrapWithSyncPostHooks(
  inner: CompiledPipeline,
  hooks: readonly SyncPostHook[],
): CompiledPipeline {
  if (hooks.length === 1) {
    const hook = hooks[0] as SyncPostHook
    return (ctx: Context): Payload | Response | Promise<Payload | Response> => {
      const out = inner(ctx)
      if (out instanceof Promise) {
        return out.then((resolved) => hook(ctx, resolved))
      }
      return hook(ctx, out)
    }
  }

  if (hooks.length === 2) {
    const h0 = hooks[0] as SyncPostHook
    const h1 = hooks[1] as SyncPostHook
    return (ctx: Context): Payload | Response | Promise<Payload | Response> => {
      const out = inner(ctx)
      if (out instanceof Promise) {
        return out.then((resolved) => {
          const r0 = h0(ctx, resolved)
          if (r0 instanceof Promise) return r0.then((v) => h1(ctx, v))
          return h1(ctx, r0)
        })
      }
      const r0 = h0(ctx, out)
      if (r0 instanceof Promise) return r0.then((v) => h1(ctx, v))
      return h1(ctx, r0)
    }
  }

  return (ctx: Context): Payload | Response | Promise<Payload | Response> => {
    const out = inner(ctx)
    if (out instanceof Promise) {
      return out.then((resolved) => runHooksFrom(hooks, 0, ctx, resolved))
    }
    return runHooksFrom(hooks, 0, ctx, out)
  }
}

function wrapWithAsyncMiddleware(inner: CompiledPipeline, mw: Middleware): CompiledPipeline {
  return (ctx: Context): Promise<Payload | Response> => {
    let called = false
    const next: NextFunction = (): Promise<Payload | Response> => {
      if (called) {
        return Promise.reject(new Error('next() called multiple times'))
      }
      called = true
      try {
        const res = inner(ctx)
        return res instanceof Promise ? res : Promise.resolve(res)
      } catch (err) {
        return Promise.reject(err)
      }
    }

    try {
      const out = mw(ctx, next)
      if (out instanceof Promise) {
        return out.then((resolved) => normalizeResult(ctx, resolved))
      }
      return Promise.resolve(normalizeResult(ctx, out))
    } catch (err) {
      return Promise.reject(err)
    }
  }
}

export function composePipeline(
  middlewares: readonly Middleware[],
  handler: RouteHandler,
): CompiledPipeline {
  let pipeline = wrapBaseHandler(handler)
  const len = middlewares.length
  if (len === 0) {
    return pipeline
  }

  // Right-fold from innermost to outermost without mutating the input array.
  // Collapse consecutive sync post-hooks into a single wrapper (1 .then() on async routes!).
  let pendingHooks: SyncPostHook[] = []

  for (let i = len - 1; i >= 0; i--) {
    const mw = middlewares[i]
    if (!mw) continue
    const postHook = getSyncPostHook(mw)
    if (postHook !== undefined) {
      pendingHooks.push(postHook)
    } else {
      if (pendingHooks.length > 0) {
        pipeline = wrapWithSyncPostHooks(pipeline, pendingHooks)
        pendingHooks = []
      }
      pipeline = wrapWithAsyncMiddleware(pipeline, mw)
    }
  }

  if (pendingHooks.length > 0) {
    pipeline = wrapWithSyncPostHooks(pipeline, pendingHooks)
  }

  return pipeline
}
