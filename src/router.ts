import type { HttpMethod } from './metadata.js'
import type { CompiledPipeline } from './middleware.js'
import { normalizePath, safeDecodeParam, stripTrailingSlash } from './url.js'

export interface PatternChild {
  readonly regex: RegExp
  readonly paramCount: number
  readonly node: TrieNode
}

interface RouteLeaf {
  readonly handler: CompiledPipeline
  readonly paramNames: readonly string[]
}

interface TrieNode {
  staticChildren: Map<string, TrieNode> | null
  patternChildren: PatternChild[] | null
  paramChild: TrieNode | null
  wildcardChild: TrieNode | null
  leaf: RouteLeaf | null
}

export type FoundMatch = {
  readonly kind: 'found'
  readonly handler: CompiledPipeline
  readonly params: Record<string, string>
}

export type RouteMatch =
  | FoundMatch
  | { readonly kind: 'method_not_allowed'; readonly allowed: readonly string[] }
  | { readonly kind: 'not_found' }

const EMPTY_PARAMS: Record<string, string> = Object.freeze({})
const NOT_FOUND_MATCH: RouteMatch = Object.freeze({ kind: 'not_found' as const })

function createNode(): TrieNode {
  return {
    staticChildren: null,
    patternChildren: null,
    paramChild: null,
    wildcardChild: null,
    leaf: null,
  }
}

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileMixedSegment(segment: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = []
  let pattern = '^'
  let i = 0
  while (i < segment.length) {
    if (segment.charCodeAt(i) === 58) {
      let end = i + 1
      while (end < segment.length && /[A-Za-z0-9_]/.test(segment[end] ?? '')) {
        end++
      }
      if (end > i + 1) {
        const name = segment.slice(i + 1, end)
        paramNames.push(name)
        pattern += '([^/]+)'
        i = end
      } else {
        pattern += ':'
        i++
      }
    } else {
      const nextColon = segment.indexOf(':', i)
      const litEnd = nextColon === -1 ? segment.length : nextColon
      pattern += escapeRegex(segment.slice(i, litEnd))
      i = litEnd
    }
  }
  pattern += '$'
  return { regex: new RegExp(pattern), paramNames }
}

function isDynamicPath(path: string): boolean {
  return path.indexOf(':') !== -1 || path.indexOf('*') !== -1
}

export function isBunNativePath(path: string): boolean {
  if (path === '/') return true
  const segments = path.slice(1).split('/')
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (!seg) continue
    if (seg === '*') {
      if (i !== segments.length - 1) return false
    } else if (seg.includes('*')) {
      return false
    } else if (seg.includes(':')) {
      if (!/^:[A-Za-z_][A-Za-z0-9_]*$/.test(seg)) return false
    }
  }
  return true
}

function walkTree(
  node: TrieNode,
  pathname: string,
  len: number,
  pos: number,
  paramIdx: number,
  params: Record<string, string>,
): RouteLeaf | null {
  if (pos >= len) {
    if (node.leaf !== null) return node.leaf
    if (node.wildcardChild !== null && node.wildcardChild.leaf !== null) {
      const leaf = node.wildcardChild.leaf
      const pName = leaf.paramNames[paramIdx]
      if (pName !== undefined) params[pName] = ''
      return leaf
    }
    return null
  }

  const nextSlash = pathname.indexOf('/', pos)
  const segEnd = nextSlash === -1 ? len : nextSlash
  const seg = pathname.slice(pos, segEnd)
  const nextPos = nextSlash === -1 ? len : nextSlash + 1

  if (node.staticChildren !== null) {
    const staticChild = node.staticChildren.get(seg)
    if (staticChild !== undefined) {
      const matched = walkTree(staticChild, pathname, len, nextPos, paramIdx, params)
      if (matched !== null) return matched
    }
  }

  if (node.patternChildren !== null) {
    for (let i = 0; i < node.patternChildren.length; i++) {
      const pat = node.patternChildren[i]
      if (!pat) continue
      const m = pat.regex.exec(seg)
      if (m !== null) {
        const matched = walkTree(
          pat.node,
          pathname,
          len,
          nextPos,
          paramIdx + pat.paramCount,
          params,
        )
        if (matched !== null) {
          for (let j = 0; j < pat.paramCount; j++) {
            const pName = matched.paramNames[paramIdx + j]
            if (pName !== undefined) {
              params[pName] = safeDecodeParam(m[j + 1] ?? '')
            }
          }
          return matched
        }
      }
    }
  }

  if (node.paramChild !== null) {
    const matched = walkTree(node.paramChild, pathname, len, nextPos, paramIdx + 1, params)
    if (matched !== null) {
      const pName = matched.paramNames[paramIdx]
      if (pName !== undefined) {
        params[pName] = safeDecodeParam(seg)
      }
      return matched
    }
  }

  if (node.wildcardChild !== null && node.wildcardChild.leaf !== null) {
    const leaf = node.wildcardChild.leaf
    const pName = leaf.paramNames[paramIdx]
    if (pName !== undefined) {
      params[pName] = safeDecodeParam(pathname.slice(pos))
    }
    return leaf
  }

  return null
}

export class RadixRouter {
  private readonly _strictRouting: boolean
  private readonly _staticRoutes = new Map<string, Map<string, FoundMatch>>()
  private readonly _dynamicTrees = new Map<string, TrieNode>()
  private readonly _registeredMethods = new Set<HttpMethod>()
  private _getStatic: Map<string, FoundMatch> | null = null
  private _getDynamic: TrieNode | null = null
  private _postStatic: Map<string, FoundMatch> | null = null
  private _postDynamic: TrieNode | null = null

  constructor(options?: { strictRouting?: boolean }) {
    this._strictRouting = options?.strictRouting ?? false
  }

  add(method: HttpMethod, rawPath: string, handler: CompiledPipeline): void {
    const path = normalizePath(rawPath)
    this._registeredMethods.add(method)

    if (!isDynamicPath(path)) {
      let methodMap = this._staticRoutes.get(method)
      if (!methodMap) {
        methodMap = new Map()
        this._staticRoutes.set(method, methodMap)
        if (method === 'GET') this._getStatic = methodMap
        else if (method === 'POST') this._postStatic = methodMap
      }
      if (!methodMap.has(path)) {
        methodMap.set(path, Object.freeze({ kind: 'found', handler, params: EMPTY_PARAMS }))
      }
      return
    }

    let root = this._dynamicTrees.get(method)
    if (!root) {
      root = createNode()
      this._dynamicTrees.set(method, root)
      if (method === 'GET') this._getDynamic = root
      else if (method === 'POST') this._postDynamic = root
    }

    const segments = path === '/' ? [] : path.slice(1).split('/')
    const routeParamNames: string[] = []
    let node = root

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]
      if (!seg) continue

      if (seg === '*' || seg.startsWith('*')) {
        const name = seg.length > 1 ? seg.slice(1) : '*'
        routeParamNames.push(name)
        if (!node.wildcardChild) {
          node.wildcardChild = createNode()
        }
        node = node.wildcardChild
        break
      }

      if (seg.charCodeAt(0) === 58 && seg.indexOf(':', 1) === -1 && /^:[A-Za-z0-9_]+$/.test(seg)) {
        routeParamNames.push(seg.slice(1))
        if (!node.paramChild) {
          node.paramChild = createNode()
        }
        node = node.paramChild
      } else if (seg.includes(':')) {
        if (!node.patternChildren) {
          node.patternChildren = []
        }
        const { regex, paramNames } = compileMixedSegment(seg)
        for (let p = 0; p < paramNames.length; p++) {
          const pName = paramNames[p]
          if (pName !== undefined) routeParamNames.push(pName)
        }
        const childNode = createNode()
        node.patternChildren.push({ regex, paramCount: paramNames.length, node: childNode })
        node = childNode
      } else {
        if (!node.staticChildren) {
          node.staticChildren = new Map()
        }
        let child = node.staticChildren.get(seg)
        if (!child) {
          child = createNode()
          node.staticChildren.set(seg, child)
        }
        node = child
      }
    }

    if (node.leaf === null) {
      node.leaf = { handler, paramNames: routeParamNames }
    }
  }

  private _matchDynamicRoot(root: TrieNode, pathname: string): FoundMatch | null {
    const params: Record<string, string> = {}
    const len = pathname.length
    const startPos = len > 1 && pathname.charCodeAt(0) === 47 ? 1 : len
    const leaf = walkTree(root, pathname, len, startPos, 0, params)
    if (leaf === null) return null
    return { kind: 'found', handler: leaf.handler, params }
  }

  private _matchForMethod(method: string, pathname: string): FoundMatch | null {
    if (method === 'GET') {
      const staticMap = this._getStatic
      if (staticMap !== null) {
        const m = staticMap.get(pathname)
        if (m !== undefined) return m
      }
      return this._getDynamic !== null ? this._matchDynamicRoot(this._getDynamic, pathname) : null
    }
    if (method === 'POST') {
      const staticMap = this._postStatic
      if (staticMap !== null) {
        const m = staticMap.get(pathname)
        if (m !== undefined) return m
      }
      return this._postDynamic !== null ? this._matchDynamicRoot(this._postDynamic, pathname) : null
    }
    const staticMap = this._staticRoutes.get(method)
    if (staticMap !== undefined) {
      const staticMatch = staticMap.get(pathname)
      if (staticMatch !== undefined) {
        return staticMatch
      }
    }
    const root = this._dynamicTrees.get(method)
    return root !== undefined ? this._matchDynamicRoot(root, pathname) : null
  }

  match(method: string, rawPathname: string): RouteMatch {
    const pathname = this._strictRouting ? rawPathname : stripTrailingSlash(rawPathname)

    const direct = this._matchForMethod(method, pathname)
    if (direct !== null) {
      return direct
    }

    if (method === 'HEAD') {
      const getMatch = this._matchForMethod('GET', pathname)
      if (getMatch !== null) {
        return getMatch
      }
    }

    const allMatch = this._matchForMethod('ALL', pathname)
    if (allMatch !== null) {
      return allMatch
    }

    const allowed: string[] = []
    for (const regMethod of this._registeredMethods) {
      if (regMethod === 'ALL' || regMethod === method) continue
      if (this._matchForMethod(regMethod, pathname) !== null) {
        allowed.push(regMethod)
      }
    }

    if (allowed.length > 0) {
      if (allowed.includes('GET') && !allowed.includes('HEAD')) {
        allowed.push('HEAD')
      }
      allowed.sort()
      return { kind: 'method_not_allowed', allowed }
    }

    return NOT_FOUND_MATCH
  }
}
