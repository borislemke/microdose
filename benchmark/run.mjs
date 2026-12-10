import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BUN_SERVERS,
  NODE_SERVERS,
  runParityCheck,
  spawnServer,
  stopServer,
} from './parity-check.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = resolve(__dirname, '..')
const RESULTS_DIR = resolve(__dirname, 'results')

const WARMUP_SEC = Number(process.env.BENCH_WARMUP_SEC ?? 2)
const DURATION_SEC = Number(process.env.BENCH_DURATION_SEC ?? 5)
const TRIALS = Number(process.env.BENCH_TRIALS ?? 3)
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY ?? 128)
const COOLDOWN_MS = 500

const PARITY_SCENARIOS = [
  {
    id: 'static_html',
    name: 'Static HTML (GET /)',
    expectedStatus: '200',
    buildArgs: (url) => [`${url}/`],
  },
  {
    id: 'dynamic_json',
    name: 'Dynamic JSON (GET /api/users/42?fields=...)',
    expectedStatus: '200',
    buildArgs: (url) => [`${url}/api/users/42?fields=name,role`],
  },
  {
    id: 'conditional_304',
    name: 'Conditional 304 (If-None-Match)',
    expectedStatus: '304',
    buildArgs: (url, etag) => [
      '-H',
      `If-None-Match: ${etag}`,
      `${url}/api/users/42?fields=name,role`,
    ],
  },
  {
    id: 'negotiate_accept',
    name: 'Accept Negotiation (GET /api/items/42)',
    expectedStatus: '200',
    buildArgs: (url) => [
      '-H',
      'Accept: application/json;q=0.9, text/html;q=0.5',
      `${url}/api/items/42`,
    ],
  },
  {
    id: 'post_json',
    name: 'JSON Body Parse (POST /api/users)',
    expectedStatus: '201',
    buildArgs: (url) => [
      '-m',
      'POST',
      '-H',
      'Content-Type: application/json',
      '-d',
      '{"name":"Alice","role":"admin"}',
      `${url}/api/users`,
    ],
  },
]

const LEAN_SCENARIOS = [
  {
    id: 'lean_json',
    name: 'Lean JSON (etag & x-powered-by OFF)',
    expectedStatus: '200',
    buildArgs: (url) => [`${url}/api/lean/users/42?fields=name,role`],
  },
]

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

function sampleRssMb(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()
    const kb = Number(out)
    return Number.isFinite(kb) ? kb / 1024 : 0
  } catch {
    return 0
  }
}

function runOha(args) {
  return new Promise((resolveOha, rejectOha) => {
    const proc = spawn('oha', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (d) => {
      stdout += d.toString()
    })
    proc.stderr.on('data', (d) => {
      stderr += d.toString()
    })
    proc.once('error', rejectOha)
    proc.once('close', (code) => {
      if (code !== 0) {
        rejectOha(new Error(`oha exited with code ${code}: ${stderr}`))
      } else {
        resolveOha(stdout)
      }
    })
  })
}

async function benchmarkServer(serverDef, mode, scenarios) {
  const { child, url } = await spawnServer(serverDef, mode)
  const scenarioResults = {}
  let peakRssMb = sampleRssMb(child.pid)

  try {
    // Capture live ETag for conditional 304 scenario
    let liveUserEtag = ''
    if (mode === 'parity') {
      const probe = await fetch(`${url}/api/users/42?fields=name,role`)
      liveUserEtag = probe.headers.get('etag') ?? ''
      await probe.text()
    }

    for (const sc of scenarios) {
      const targetArgs = sc.buildArgs(url, liveUserEtag)

      // Warm-up
      await runOha([
        '-z',
        `${WARMUP_SEC}s`,
        '-c',
        '64',
        '-w',
        '--no-tui',
        '--output-format',
        'json',
        ...targetArgs,
      ])

      const rpsSamples = []
      const p50Samples = []
      const p95Samples = []
      const p99Samples = []
      const mbpsSamples = []
      let totalErrors = 0

      for (let t = 0; t < TRIALS; t++) {
        await new Promise((r) => setTimeout(r, COOLDOWN_MS))
        const raw = await runOha([
          '-z',
          `${DURATION_SEC}s`,
          '-c',
          String(CONCURRENCY),
          '-w',
          '--no-tui',
          '--output-format',
          'json',
          ...targetArgs,
        ])
        peakRssMb = Math.max(peakRssMb, sampleRssMb(child.pid))

        const parsed = JSON.parse(raw)
        const errDist = parsed.errorDistribution ?? {}
        for (const [k, count] of Object.entries(errDist)) {
          if (k !== 'aborted due to deadline') {
            totalErrors += Number(count)
          }
        }

        const statusDist = parsed.statusCodeDistribution ?? {}
        const expectedCount = Number(statusDist[sc.expectedStatus] ?? 0)
        const allStatusCount = Object.values(statusDist).reduce((a, b) => a + Number(b), 0)
        if (expectedCount === 0 || expectedCount !== allStatusCount) {
          throw new Error(
            `${serverDef.id} [${sc.id}] returned unexpected statuses: ${JSON.stringify(statusDist)} (expected 100% ${sc.expectedStatus})`,
          )
        }
        if (totalErrors > 0) {
          throw new Error(
            `${serverDef.id} [${sc.id}] encountered ${totalErrors} transport errors: ${JSON.stringify(errDist)}`,
          )
        }

        rpsSamples.push(parsed.summary.requestsPerSec)
        p50Samples.push(parsed.metrics.latency_ms.p50)
        p95Samples.push(parsed.metrics.latency_ms.p95)
        p99Samples.push(parsed.metrics.latency_ms.p99)
        mbpsSamples.push((parsed.summary.sizePerSec ?? 0) / (1024 * 1024))
      }

      scenarioResults[sc.id] = {
        rps: median(rpsSamples),
        rpsTrials: rpsSamples,
        p50Ms: median(p50Samples),
        p95Ms: median(p95Samples),
        p99Ms: median(p99Samples),
        mbPerSec: median(mbpsSamples),
        errors: totalErrors,
      }

      console.log(
        `    ${sc.id.padEnd(18)} ${Math.round(scenarioResults[sc.id].rps)
          .toLocaleString('en-US')
          .padStart(
            9,
          )} req/s  p50=${scenarioResults[sc.id].p50Ms.toFixed(2)}ms  p99=${scenarioResults[sc.id].p99Ms.toFixed(2)}ms`,
      )
    }
  } finally {
    await stopServer(child)
  }

  return {
    id: serverDef.id,
    label: serverDef.label,
    peakRssMb: Number(peakRssMb.toFixed(1)),
    scenarios: scenarioResults,
  }
}

async function runRuntimeBenchmarks(runtime, onlyId, modeFilter) {
  const allServers = runtime === 'bun' ? BUN_SERVERS : NODE_SERVERS
  const servers = onlyId ? allServers.filter((s) => s.id === onlyId) : allServers

  // Run parity pre-flight gate first
  await runParityCheck(runtime)

  let existing = null
  if (!onlyId && modeFilter !== 'all') {
    try {
      existing = JSON.parse(readFileSync(resolve(RESULTS_DIR, `${runtime}.json`), 'utf8'))
    } catch {
      existing = null
    }
  }

  let parity = existing?.parity ?? []
  if (modeFilter === 'all' || modeFilter === 'parity') {
    console.log(`\n=== Running ${runtime.toUpperCase()} Benchmarks (Parity Mode) ===`)
    parity = []
    for (const s of servers) {
      console.log(`  -> ${s.label} (${runtime}, parity)`)
      parity.push(await benchmarkServer(s, 'parity', PARITY_SCENARIOS))
    }
  }

  let lean = existing?.lean ?? []
  if (modeFilter === 'all' || modeFilter === 'lean') {
    console.log(`\n=== Running ${runtime.toUpperCase()} Benchmarks (Lean Mode) ===`)
    lean = []
    for (const s of servers) {
      console.log(`  -> ${s.label} (${runtime}, lean)`)
      lean.push(await benchmarkServer(s, 'lean', LEAN_SCENARIOS))
    }
  }

  const runtimeVersion =
    runtime === 'bun'
      ? execFileSync('bun', ['--version'], { encoding: 'utf8' }).trim()
      : execFileSync('node', ['--version'], { encoding: 'utf8' }).trim()

  const output = {
    runtime,
    runtimeVersion,
    timestamp: new Date().toISOString(),
    config: {
      warmupSec: WARMUP_SEC,
      durationSec: DURATION_SEC,
      trials: TRIALS,
      concurrency: CONCURRENCY,
      routesCount: 20,
    },
    parity,
    lean,
  }

  if (!onlyId) {
    mkdirSync(RESULTS_DIR, { recursive: true })
    writeFileSync(resolve(RESULTS_DIR, `${runtime}.json`), `${JSON.stringify(output, null, 2)}\n`)
  }
  return output
}

function getPackageVersions() {
  const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8'))
  const versions = {}
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    try {
      const p = JSON.parse(
        readFileSync(resolve(__dirname, 'node_modules', name, 'package.json'), 'utf8'),
      )
      versions[name] = p.version
    } catch {
      versions[name] = pkg.dependencies[name]
    }
  }
  return versions
}

function fmtRps(n) {
  return Math.round(n).toLocaleString('en-US')
}

function renderScenarioTable(entries, scenarioId, showExpressRatio) {
  const sorted = entries
    .slice()
    .sort((a, b) => (b.scenarios[scenarioId]?.rps ?? 0) - (a.scenarios[scenarioId]?.rps ?? 0))

  const expressEntry = entries.find((e) => e.id === 'express')
  const expressRps = expressEntry?.scenarios[scenarioId]?.rps ?? 0

  const header = showExpressRatio
    ? '| Framework | Req/sec (median) | vs Express 5 | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |'
    : '| Framework | Req/sec (median) | p50 (ms) | p95 (ms) | p99 (ms) | Peak RSS (MB) | Errors |'
  const sep = showExpressRatio
    ? '|---|---:|---:|---:|---:|---:|---:|---:|'
    : '|---|---:|---:|---:|---:|---:|---:|'

  const rows = sorted.map((e) => {
    const s = e.scenarios[scenarioId]
    const label = e.id === 'microdose' ? `**${e.label}**` : e.label
    const ratio = expressRps > 0 ? `${(s.rps / expressRps).toFixed(2)}x` : '-'
    if (showExpressRatio) {
      return `| ${label} | ${fmtRps(s.rps)} | ${ratio} | ${s.p50Ms.toFixed(2)} | ${s.p95Ms.toFixed(2)} | ${s.p99Ms.toFixed(2)} | ${e.peakRssMb.toFixed(1)} | ${s.errors} |`
    }
    return `| ${label} | ${fmtRps(s.rps)} | ${s.p50Ms.toFixed(2)} | ${s.p95Ms.toFixed(2)} | ${s.p99Ms.toFixed(2)} | ${e.peakRssMb.toFixed(1)} | ${s.errors} |`
  })

  return [header, sep, ...rows].join('\n')
}

function renderSummaryMatrix(data) {
  const allScenarios = [
    ...PARITY_SCENARIOS.map((s) => ({ id: s.id, short: s.id, source: 'parity' })),
    ...LEAN_SCENARIOS.map((s) => ({ id: s.id, short: s.id, source: 'lean' })),
  ]

  const leanById = new Map(data.lean.map((e) => [e.id, e]))
  const header = `| Framework | ${allScenarios.map((s) => s.short).join(' | ')} | Peak RSS |`
  const sep = `|---|${allScenarios.map(() => '---:').join('|')}|---:|`

  const rows = data.parity.map((e) => {
    const leanEntry = leanById.get(e.id)
    const label = e.id === 'microdose' ? `**${e.label}**` : e.label
    const cells = allScenarios.map((sc) => {
      const m = sc.source === 'parity' ? e.scenarios[sc.id] : leanEntry?.scenarios[sc.id]
      return m ? fmtRps(m.rps) : '-'
    })
    return `| ${label} | ${cells.join(' | ')} | ${e.peakRssMb.toFixed(1)} MB |`
  })

  return [header, sep, ...rows].join('\n')
}

function renderBenchmarkMarkdown(nodeData, bunData) {
  const versions = getPackageVersions()
  const ohaVer = execFileSync('oha', ['--version'], { encoding: 'utf8' }).trim()
  const cpuModel = os.cpus()[0]?.model ?? 'Apple Silicon'
  const cpuCores = os.cpus().length
  const totalRamGb = Math.round(os.totalmem() / (1024 * 1024 * 1024))
  const macVer = (() => {
    try {
      return `macOS ${execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim()}`
    } catch {
      return `${os.platform()} ${os.release()}`
    }
  })()

  const lines = [
    '# microdose v2 — Overhead & Footprint Benchmark Suite',
    '',
    'Parity-verified benchmarks measuring how little CPU and memory overhead **`microdose` v2.0.0** adds over raw `node:http` and `Bun.serve` compared to modern Node.js and Bun frameworks — with **identical HTTP work** (weak SHA-1 ETag hashing, `If-None-Match` → `304`, RFC 9110 `Accept` content negotiation + `Vary: Accept`, `Content-Type; charset=utf-8`, `Content-Length`, `X-Powered-By`, and JSON body parsing) across a **20-route** service.',
    '',
    '## Test Environment & Methodology',
    '',
    `- **Hardware**: ${cpuModel} (${cpuCores} cores, ${totalRamGb} GB RAM), ${macVer}`,
    `- **Runtimes**: Node \`${nodeData?.runtimeVersion ?? 'N/A'}\` · Bun \`${bunData?.runtimeVersion ?? 'N/A'}\``,
    `- **Load Generator**: \`${ohaVer}\` (Rust multi-threaded HTTP/1.1 keep-alive client; prevents JS load-generator CPU bottlenecks)`,
    `- **Protocol**: Automated HTTP parity pre-flight gate (\`benchmark/parity-check.mjs\`) → ${WARMUP_SEC}s warm-up (\`-c 64\`) → ${TRIALS} timed trials × ${DURATION_SEC}s (\`-c ${CONCURRENCY} -w\`) with ${COOLDOWN_MS}ms cooldown; median reported; **0 transport/status errors** enforced.`,
    '- **App Topology**: Every server registers **20 identical routes** (14 filler REST endpoints + 5 benchmarked endpoints + `/health`) so linear routers cannot game a 1-route table.',
    '- **Zero Shortcuts**: No `TURBO_MODE` routing bypass, no static pre-cached ETags, no skipped SHA-1 hashing on `POST`. Every Parity Mode request computes a fresh weak SHA-1 ETag and sets full headers.',
    '',
    '### Pinned Package Versions',
    '',
    '| Package | Version | Parity ETag Implementation |',
    '|---|---|---|',
    '| `microdose` | `2.0.0` | Built-in `etag()` (`Bun.SHA1.hash` / `node:crypto.hash("sha1")`, Express byte-identical) |',
    `| \`express\` | \`${versions.express}\` | Built-in weak SHA-1 ETag (default ON) |`,
    `| \`fastify\` | \`${versions.fastify}\` | Official \`@fastify/etag@${versions['@fastify/etag']}\` (\`{ algorithm: 'sha1', weak: true }\`) |`,
    `| \`hono\` | \`${versions.hono}\` | Official \`hono/etag\` (\`{ weak: true }\`) + \`@hono/node-server@${versions['@hono/node-server']}\` (+ SHA-1 ETag on POST) |`,
    `| \`elysia\` | \`${versions.elysia}\` | \`mapResponse\` weak SHA-1 ETag (\`Bun.SHA1.hash\`) + \`fresh@${versions.fresh}\` |`,
    `| \`koa\` | \`${versions.koa}\` | \`@koa/router@${versions['@koa/router']}\` + weak SHA-1 ETag (\`crypto.hash\`) + \`ctx.fresh\` |`,
    '',
    '### Parity Gate Verification',
    '',
    'Before every benchmark run, `benchmark/parity-check.mjs` asserts across **every** framework:',
    '- Exact HTTP status codes (`200`, `201`, `304`, `404`, `406`), exact JSON/HTML/text bodies, exact UTF-8 `Content-Length`, lowercase `Content-Type` with `charset=utf-8`, `Vary: Accept` on negotiated routes, `X-Powered-By`, and `HEAD /` empty body with matching `ETag`/`Content-Length`.',
    '- Weak SHA-1 ETag present in Parity Mode (`^W\\/"[^"]+"$`), absent in Lean Mode, and **byte-for-byte identical** between `microdose v2` and `Express 5`.',
    '',
  ]

  if (nodeData) {
    lines.push(
      `## Node.js Results (\`node ${nodeData.runtimeVersion}\`)`,
      '',
      '### Overview Matrix (Median Req/sec)',
      '',
      renderSummaryMatrix(nodeData),
      '',
    )
    for (const sc of PARITY_SCENARIOS) {
      lines.push(`### Node — ${sc.name}`, '', renderScenarioTable(nodeData.parity, sc.id, true), '')
    }
    for (const sc of LEAN_SCENARIOS) {
      lines.push(`### Node — ${sc.name}`, '', renderScenarioTable(nodeData.lean, sc.id, true), '')
    }
  }

  if (bunData) {
    lines.push(
      `## Bun Results (\`bun ${bunData.runtimeVersion}\`)`,
      '',
      '### Overview Matrix (Median Req/sec)',
      '',
      renderSummaryMatrix(bunData),
      '',
    )
    for (const sc of PARITY_SCENARIOS) {
      lines.push(`### Bun — ${sc.name}`, '', renderScenarioTable(bunData.parity, sc.id, true), '')
    }
    for (const sc of LEAN_SCENARIOS) {
      lines.push(`### Bun — ${sc.name}`, '', renderScenarioTable(bunData.lean, sc.id, true), '')
    }
  }

  lines.push(
    '## 2018 vs 2026 Retrospective',
    '',
    '- **2018 v0.8 Benchmark (MacBook Pro 2015, Node 10, `autocannon -p 10 -c 1000`)**: `microdose` reported ~19,069 req/s (~22,398 with `TURBO_MODE`) vs Express 4 at ~11,899 req/s on a single `/` route, **without** ETag hashing, content negotiation, `Content-Length` byte accuracy, or full HTTP headers — making the 2018 comparison apples-to-oranges.',
    '- **2026 v2.0 Benchmark (Apple M1 Max, Node 26 & Bun 1.3.14, `oha`)**: Every framework performs identical RFC 9110 work (weak SHA-1 ETag, `304`, `Accept` negotiation, `Vary`, `Content-Length`, JSON parsing) inside a realistic 20-route router, with Lean Mode reported separately to isolate pure framework routing + serialization overhead.',
    '',
    '## Reproducing Locally',
    '',
    '```bash',
    'npm run build',
    'npm run bench:parity   # Verify strict HTTP parity across all frameworks',
    'npm run bench:all      # Run full Node + Bun suites and regenerate BENCHMARK.md',
    '```',
    '',
  )

  return lines.join('\n')
}

async function main() {
  // Verify oha is installed
  try {
    execFileSync('oha', ['--version'], { stdio: 'ignore' })
  } catch {
    console.error('Error: `oha` is not installed. Install via: brew install oha')
    process.exit(1)
  }

  // Compile benchmark Node entry so compiled dist/microdose-node.js is always fresh
  execFileSync(
    resolve(ROOT_DIR, 'node_modules/.bin/tsc'),
    ['-p', resolve(__dirname, 'tsconfig.json')],
    {
      stdio: 'inherit',
    },
  )

  const idx = process.argv.indexOf('--runtime')
  const requested = idx !== -1 ? process.argv[idx + 1] : 'all'
  const onlyIdx = process.argv.indexOf('--only')
  const onlyId = onlyIdx !== -1 ? process.argv[onlyIdx + 1] : null
  const modeIdx = process.argv.indexOf('--mode')
  const modeFilter = modeIdx !== -1 ? process.argv[modeIdx + 1] : 'all'

  let nodeData = null
  let bunData = null

  if (requested === 'all' || requested === 'node') {
    nodeData = await runRuntimeBenchmarks('node', onlyId, modeFilter)
  } else if (!onlyId) {
    try {
      nodeData = JSON.parse(readFileSync(resolve(RESULTS_DIR, 'node.json'), 'utf8'))
    } catch {
      // optional
    }
  }

  if (requested === 'all' || requested === 'bun') {
    bunData = await runRuntimeBenchmarks('bun', onlyId, modeFilter)
  } else if (!onlyId) {
    try {
      bunData = JSON.parse(readFileSync(resolve(RESULTS_DIR, 'bun.json'), 'utf8'))
    } catch {
      // optional
    }
  }

  if (!onlyId) {
    const md = renderBenchmarkMarkdown(nodeData, bunData)
    writeFileSync(resolve(ROOT_DIR, 'BENCHMARK.md'), md)
    console.log(`\nUpdated ${resolve(ROOT_DIR, 'BENCHMARK.md')}`)
  }
}

await main()
