import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  .replace(/\\/g, '/')
  .replace(/\/$/, '')

const [lcovPath = 'coverage/lcov.info', minLineArg = '85', minFuncArg = '85'] =
  process.argv.slice(2)
const minLines = Number(minLineArg)
const minFuncs = Number(minFuncArg)

if (
  !Number.isFinite(minLines) ||
  !Number.isFinite(minFuncs) ||
  minLines < 0 ||
  minLines > 100 ||
  minFuncs < 0 ||
  minFuncs > 100
) {
  console.error(
    `Invalid coverage thresholds (expected 0-100): lines=${minLineArg}, functions=${minFuncArg}`,
  )
  process.exit(1)
}

if (!existsSync(lcovPath)) {
  console.error(`Coverage report not found: ${lcovPath}`)
  process.exit(1)
}

/**
 * Determine whether an LCOV SF: path refers to a tracked source file under src/.
 * Normalizes path separators and strips the repo root prefix when absolute so
 * parent directories named "src" cannot contaminate coverage totals.
 * @param {string} rawFile
 * @returns {boolean}
 */
function isSourceFile(rawFile) {
  let normalized = rawFile.replace(/\\/g, '/')
  if (normalized.startsWith('./')) {
    normalized = normalized.slice(2)
  }
  if (normalized.startsWith(`${repoRoot}/`)) {
    normalized = normalized.slice(repoRoot.length + 1)
  }
  return normalized.startsWith('src/')
}

/**
 * Parse a non-negative integer counter from an LCOV record line.
 * @param {string} rawValue
 * @param {string} label
 * @returns {number}
 */
function parseCounter(rawValue, label) {
  const trimmed = rawValue.trim()
  if (!/^\d+$/.test(trimmed)) {
    console.error(`Malformed LCOV counter for ${label}: ${JSON.stringify(rawValue)}`)
    process.exit(1)
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < 0) {
    console.error(`Invalid LCOV counter for ${label}: ${JSON.stringify(rawValue)}`)
    process.exit(1)
  }
  return value
}

const raw = readFileSync(lcovPath, 'utf8')
let linesFound = 0
let linesHit = 0
let funcsFound = 0
let funcsHit = 0
let inSrcRecord = false

for (const rawLine of raw.split(/\r?\n/)) {
  const line = rawLine.trim()
  if (line.startsWith('SF:')) {
    inSrcRecord = isSourceFile(line.slice(3).trim())
  } else if (line === 'end_of_record') {
    inSrcRecord = false
  } else if (inSrcRecord) {
    if (line.startsWith('LF:')) linesFound += parseCounter(line.slice(3), 'LF')
    else if (line.startsWith('LH:')) linesHit += parseCounter(line.slice(3), 'LH')
    else if (line.startsWith('FNF:')) funcsFound += parseCounter(line.slice(4), 'FNF')
    else if (line.startsWith('FNH:')) funcsHit += parseCounter(line.slice(4), 'FNH')
  }
}

if (linesFound === 0 || funcsFound === 0) {
  console.error(`No src/ coverage records found in ${lcovPath}`)
  process.exit(1)
}

if (linesHit > linesFound || funcsHit > funcsFound) {
  console.error(
    `Corrupt LCOV totals in ${lcovPath}: lines ${linesHit}/${linesFound}, functions ${funcsHit}/${funcsFound}`,
  )
  process.exit(1)
}

const linePct = (linesHit / linesFound) * 100
const funcPct = (funcsHit / funcsFound) * 100

console.log(
  `Aggregate Bun coverage: lines ${linePct.toFixed(2)}% (${linesHit}/${linesFound}), functions ${funcPct.toFixed(2)}% (${funcsHit}/${funcsFound})`,
)

let failed = false
if (linePct < minLines) {
  console.error(`Line coverage ${linePct.toFixed(2)}% is below threshold ${minLines}%`)
  failed = true
}
if (funcPct < minFuncs) {
  console.error(`Function coverage ${funcPct.toFixed(2)}% is below threshold ${minFuncs}%`)
  failed = true
}

if (failed) {
  process.exit(1)
}
