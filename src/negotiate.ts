export interface AcceptSpec {
  readonly type: string
  readonly subtype: string
  readonly q: number
  readonly specificity: number
  readonly index: number
  readonly params: Readonly<Record<string, string>>
}

const EMPTY_PARAMS: Readonly<Record<string, string>> = Object.freeze({})

const MIME_ALIASES: Readonly<Record<string, string>> = {
  json: 'application/json',
  html: 'text/html',
  htm: 'text/html',
  text: 'text/plain',
  txt: 'text/plain',
  xml: 'application/xml',
  bin: 'application/octet-stream',
  form: 'application/x-www-form-urlencoded',
}

export function resolveMimeType(candidate: string): string {
  // Fast path: already trimmed MIME without ';'
  const len = candidate.length
  if (
    len > 0 &&
    candidate.charCodeAt(0) > 32 &&
    candidate.charCodeAt(len - 1) > 32 &&
    candidate.indexOf('/') !== -1 &&
    candidate.indexOf(';') === -1
  ) {
    return candidate.toLowerCase()
  }
  const trimmed = candidate.trim().toLowerCase()
  const semi = trimmed.indexOf(';')
  const base = semi === -1 ? trimmed : trimmed.slice(0, semi).trim()
  return MIME_ALIASES[base] ?? base
}

export function defaultContentTypeForMime(mime: string): string {
  if (mime === 'application/json') return 'application/json; charset=utf-8'
  if (mime === 'text/html') return 'text/html; charset=utf-8'
  if (mime === 'text/plain') return 'text/plain; charset=utf-8'
  if (mime.includes(';')) return mime
  if (
    mime.startsWith('text/') ||
    mime === 'application/xml' ||
    mime.endsWith('+json') ||
    mime.endsWith('+xml')
  ) {
    return `${mime}; charset=utf-8`
  }
  return mime
}

function parseAcceptInternal(header: string): AcceptSpec[] {
  const specs: AcceptSpec[] = []
  const len = header.length
  let start = 0
  let specIdx = 0

  while (start < len) {
    let comma = header.indexOf(',', start)
    if (comma === -1) comma = len

    // Trim leading/trailing spaces on slice [start, comma)
    let pStart = start
    let pEnd = comma
    while (pStart < pEnd && header.charCodeAt(pStart) <= 32) pStart++
    while (pEnd > pStart && header.charCodeAt(pEnd - 1) <= 32) pEnd--

    if (pStart < pEnd) {
      let semi = header.indexOf(';', pStart)
      if (semi === -1 || semi > pEnd) semi = pEnd

      let mEnd = semi
      while (mEnd > pStart && header.charCodeAt(mEnd - 1) <= 32) mEnd--

      const slash = header.indexOf('/', pStart)
      if (slash !== -1 && slash < mEnd) {
        let tEnd = slash
        while (tEnd > pStart && header.charCodeAt(tEnd - 1) <= 32) tEnd--
        let sStart = slash + 1
        while (sStart < mEnd && header.charCodeAt(sStart) <= 32) sStart++

        if (tEnd > pStart && mEnd > sStart) {
          const type = header.slice(pStart, tEnd).toLowerCase()
          const subtype = header.slice(sStart, mEnd).toLowerCase()

          let q = 1
          let paramCount = 0
          let params: Record<string, string> | null = null

          let cur = semi + 1
          while (cur < pEnd) {
            let nextSemi = header.indexOf(';', cur)
            if (nextSemi === -1 || nextSemi > pEnd) nextSemi = pEnd

            const eq = header.indexOf('=', cur)
            if (eq !== -1 && eq < nextSemi) {
              let kStart = cur
              let kEnd = eq
              while (kStart < kEnd && header.charCodeAt(kStart) <= 32) kStart++
              while (kEnd > kStart && header.charCodeAt(kEnd - 1) <= 32) kEnd--

              let vStart = eq + 1
              let vEnd = nextSemi
              while (vStart < vEnd && header.charCodeAt(vStart) <= 32) vStart++
              while (vEnd > vStart && header.charCodeAt(vEnd - 1) <= 32) vEnd--

              if (
                vEnd - vStart >= 2 &&
                header.charCodeAt(vStart) === 34 &&
                header.charCodeAt(vEnd - 1) === 34
              ) {
                vStart++
                vEnd--
              }

              // Fast check for key === 'q' / 'Q'
              if (
                kEnd - kStart === 1 &&
                (header.charCodeAt(kStart) === 113 || header.charCodeAt(kStart) === 81)
              ) {
                const parsed = Number(header.slice(vStart, vEnd))
                if (!Number.isNaN(parsed) && Number.isFinite(parsed)) {
                  q = parsed < 0 ? 0 : parsed > 1 ? 1 : parsed
                } else {
                  q = 0
                }
                break
              }

              if (params === null) params = {}
              params[header.slice(kStart, kEnd).toLowerCase()] = header
                .slice(vStart, vEnd)
                .toLowerCase()
              paramCount++
            }
            cur = nextSemi + 1
          }

          let specificity = 0
          if (type !== '*') {
            specificity = subtype === '*' ? 1 : 2 + paramCount
          }

          specs.push({
            type,
            subtype,
            q,
            specificity,
            index: specIdx,
            params: params ?? EMPTY_PARAMS,
          })
        }
      }
    }

    specIdx++
    start = comma + 1
  }

  return specs
}

export function parseAccept(header: string): AcceptSpec[] {
  const specs = parseAcceptInternal(header).filter((s) => s.q > 0)
  specs.sort((a, b) => {
    if (b.q !== a.q) return b.q - a.q
    if (b.specificity !== a.specificity) return b.specificity - a.specificity
    return a.index - b.index
  })
  return specs
}

function parseCandidateParams(candidate: string): Record<string, string> | null {
  const semi = candidate.indexOf(';')
  if (semi === -1) return null
  let params: Record<string, string> | null = null
  const len = candidate.length
  let cur = semi + 1
  while (cur < len) {
    let nextSemi = candidate.indexOf(';', cur)
    if (nextSemi === -1) nextSemi = len
    const eq = candidate.indexOf('=', cur)
    if (eq !== -1 && eq < nextSemi) {
      let kStart = cur
      let kEnd = eq
      while (kStart < kEnd && candidate.charCodeAt(kStart) <= 32) kStart++
      while (kEnd > kStart && candidate.charCodeAt(kEnd - 1) <= 32) kEnd--
      let vStart = eq + 1
      let vEnd = nextSemi
      while (vStart < vEnd && candidate.charCodeAt(vStart) <= 32) vStart++
      while (vEnd > vStart && candidate.charCodeAt(vEnd - 1) <= 32) vEnd--
      if (
        vEnd - vStart >= 2 &&
        candidate.charCodeAt(vStart) === 34 &&
        candidate.charCodeAt(vEnd - 1) === 34
      ) {
        vStart++
        vEnd--
      }
      if (kEnd > kStart) {
        if (params === null) params = {}
        params[candidate.slice(kStart, kEnd).toLowerCase()] = candidate
          .slice(vStart, vEnd)
          .toLowerCase()
      }
    }
    cur = nextSemi + 1
  }
  return params
}

function specMatchesMime(
  spec: AcceptSpec,
  candType: string,
  candSubtype: string,
  candParams: Record<string, string> | null,
): boolean {
  const typeMatch =
    (spec.type === '*' && spec.subtype === '*') ||
    (spec.type === candType && (spec.subtype === '*' || spec.subtype === candSubtype))
  if (!typeMatch) return false

  if (spec.params !== EMPTY_PARAMS) {
    if (candParams === null) return false
    for (const key in spec.params) {
      if (candParams[key] !== spec.params[key]) return false
    }
  }
  return true
}

export function negotiateAccept(
  acceptHeader: string | null | undefined,
  candidates: readonly string[],
): string | null {
  const candLen = candidates.length
  if (candLen === 0) return null

  const firstCandidate = candidates[0]
  if (firstCandidate === undefined) return null

  if (!acceptHeader) return firstCandidate
  const trimmed = acceptHeader.trim()
  if (trimmed.length === 0 || trimmed === '*/*') return firstCandidate

  // Zero-allocation fast path for simple single exact media type (e.g. "application/json", "text/html")
  if (
    trimmed.indexOf(',') === -1 &&
    trimmed.indexOf(';') === -1 &&
    trimmed.indexOf('*') === -1 &&
    trimmed.indexOf(' ') === -1
  ) {
    const lower = trimmed.toLowerCase()
    for (let c = 0; c < candLen; c++) {
      const cand = candidates[c]
      if (cand !== undefined && resolveMimeType(cand) === lower) {
        return cand
      }
    }
    return null
  }

  const specs = parseAcceptInternal(trimmed)
  const specLen = specs.length
  if (specLen === 0) return null

  let bestCandidate: string | null = null
  let bestQ = -1
  let bestSpecificity = -1
  let bestAcceptIndex = Number.POSITIVE_INFINITY

  for (let c = 0; c < candLen; c++) {
    const candidate = candidates[c]
    if (candidate === undefined) continue

    const mime = resolveMimeType(candidate)
    const slash = mime.indexOf('/')
    if (slash === -1) continue
    const candType = mime.slice(0, slash)
    const candSubtype = mime.slice(slash + 1)
    const candParams = candidate.indexOf(';') === -1 ? null : parseCandidateParams(candidate)

    let matchedSpec: AcceptSpec | null = null
    for (let s = 0; s < specLen; s++) {
      const spec = specs[s]
      if (!spec || !specMatchesMime(spec, candType, candSubtype, candParams)) continue
      if (
        matchedSpec === null ||
        spec.specificity > matchedSpec.specificity ||
        (spec.specificity === matchedSpec.specificity && spec.q > matchedSpec.q) ||
        (spec.specificity === matchedSpec.specificity &&
          spec.q === matchedSpec.q &&
          spec.index < matchedSpec.index)
      ) {
        matchedSpec = spec
      }
    }

    if (matchedSpec === null || matchedSpec.q === 0) continue

    if (
      matchedSpec.q > bestQ ||
      (matchedSpec.q === bestQ && matchedSpec.specificity > bestSpecificity) ||
      (matchedSpec.q === bestQ &&
        matchedSpec.specificity === bestSpecificity &&
        matchedSpec.index < bestAcceptIndex)
    ) {
      bestQ = matchedSpec.q
      bestSpecificity = matchedSpec.specificity
      bestAcceptIndex = matchedSpec.index
      bestCandidate = candidate
    }
  }

  return bestCandidate
}
