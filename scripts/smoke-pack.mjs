import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const tscEntry = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc')

/**
 * Execute a subprocess synchronously and surface stdout/stderr clearly on failure.
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} cwd
 * @returns {string}
 */
function run(cmd, args, cwd) {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    const execErr = /** @type {Error & { stdout?: string | Buffer; stderr?: string | Buffer }} */ (
      err
    )
    const stdout = execErr.stdout ? String(execErr.stdout).trim() : ''
    const stderr = execErr.stderr ? String(execErr.stderr).trim() : ''
    const details = [stdout && `stdout:\n${stdout}`, stderr && `stderr:\n${stderr}`]
      .filter(Boolean)
      .join('\n')
    throw new Error(`Command failed: ${cmd} ${args.join(' ')}${details ? `\n${details}` : ''}`)
  }
}

/**
 * Check whether an executable is available on PATH.
 * @param {string} cmd
 * @returns {boolean}
 */
function hasBinary(cmd) {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const ALLOWED_ROOT_FILES = new Set([
  'package/package.json',
  'package/README.md',
  'package/LICENSE.md',
  'package/CHANGELOG.md',
])

const CONSUMER_SOURCE = `import {
  type Context,
  type ContextOf,
  Get,
  Handle,
  HttpError,
  Router,
  Use,
  badRequest,
  createApp,
  createService,
  etag,
  xPoweredBy,
} from 'microdose'
import {
  ServiceClientError,
  type StandardJSONSchemaV1,
  type StandardSchemaV1,
  createClient,
  defineContract,
  route,
} from 'microdose/client'
import {
  bodyLimit,
  cors,
  idempotency,
  problemDetails,
  rateLimit,
  securityHeaders,
  timeout,
  webhookHmac,
} from 'microdose/middleware'
import { generateOpenApi } from 'microdose/openapi'

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) {
    throw new Error(\`\${label}: expected \${JSON.stringify(expected)}, got \${JSON.stringify(actual)}\`)
  }
}

@Use(xPoweredBy('microdose'), etag())
@Router('/api')
class ApiRouter {
  @Get('/users/:id')
  getUser(ctx: Context) {
    return ctx.json({ id: ctx.params.id ?? '', ok: true })
  }

  @Get('/bad')
  fail() {
    throw badRequest('bad payload')
  }
}

@Router({ children: [ApiRouter], use: [xPoweredBy('microdose'), etag()] })
class AppRouter {
  @Get('/')
  home(ctx: Context) {
    return ctx.html('Hello from tarball!')
  }
}

// 1. Verify v2.0 createApp + fetch() + live HTTP server backwards compatibility
const app = createApp(AppRouter, {
  onError: (err, ctx) => {
    if (err instanceof HttpError) {
      return ctx.json({ error: err.message }, err.status)
    }
    return ctx.sendStatus(500)
  },
})

const errRes = await app.fetch(new Request('http://localhost/api/bad'))
assertEqual(errRes.status, 400, 'fetch error status')
const errJson = (await errRes.json()) as { error: string }
assertEqual(errJson.error, 'bad payload', 'fetch error message')

const server = await app.listen({ port: 0, hostname: '127.0.0.1' })

try {
  const homeRes = await fetch(\`\${server.url}/\`)
  assertEqual(homeRes.status, 200, 'home status')
  assertEqual(homeRes.headers.get('x-powered-by'), 'microdose', 'x-powered-by')
  const homeEtag = homeRes.headers.get('etag')
  if (!homeEtag || !homeEtag.startsWith('W/"')) {
    throw new Error(\`Expected weak ETag, got \${String(homeEtag)}\`)
  }
  assertEqual(await homeRes.text(), 'Hello from tarball!', 'home body')

  const notModRes = await fetch(\`\${server.url}/\`, {
    headers: { 'If-None-Match': homeEtag, 'Cache-Control': 'max-age=0' },
  })
  assertEqual(notModRes.status, 304, '304 status')
  assertEqual(await notModRes.text(), '', '304 body')

  const userRes = await fetch(\`\${server.url}/api/users/42\`)
  assertEqual(userRes.status, 200, 'user status')
  const userJson = (await userRes.json()) as { id: string; ok: boolean }
  assertEqual(userJson.id, '42', 'user id')
  assertEqual(userJson.ok, true, 'user ok')
} finally {
  await server.close()
}

// 2. Verify v2.1 microservice vertical slice across all 4 subpath exports
const orderBodySchema: StandardSchemaV1<{ sku: string }> & StandardJSONSchemaV1<{ sku: string }> = {
  '~standard': {
    version: 1,
    vendor: 'smoke',
    validate(val) {
      const rec = val as Record<string, unknown>
      if (typeof rec?.sku !== 'string' || rec.sku.length === 0) {
        return { issues: [{ path: ['sku'], message: 'sku required' }] }
      }
      return { value: { sku: rec.sku } }
    },
    jsonSchema: {
      input: () => ({ type: 'object', required: ['sku'], properties: { sku: { type: 'string' } } }),
      output: () => ({ type: 'object', required: ['sku'], properties: { sku: { type: 'string' } } }),
    },
  },
}

const orderResSchema: StandardSchemaV1<{ id: string; sku: string }> &
  StandardJSONSchemaV1<{ id: string; sku: string }> = {
  '~standard': {
    version: 1,
    vendor: 'smoke',
    validate: (val) => ({ value: val as { id: string; sku: string } }),
    jsonSchema: {
      input: () => ({
        type: 'object',
        required: ['id', 'sku'],
        properties: { id: { type: 'string' }, sku: { type: 'string' } },
      }),
      output: () => ({
        type: 'object',
        required: ['id', 'sku'],
        properties: { id: { type: 'string' }, sku: { type: 'string' } },
      }),
    },
  },
}

const ordersContract = defineContract('/v1/orders', {
  create: route.post('/', {
    body: orderBodySchema,
    response: orderResSchema,
    status: 201,
  }),
})

const standaloneDoc = generateOpenApi([ordersContract], { title: 'Orders', version: '1.0.0' })
assertEqual(standaloneDoc.openapi, '3.1.0', 'standalone openapi version')

@Router(ordersContract)
class OrdersController {
  private seq = 0

  @Handle(ordersContract.create, { validateResponse: true })
  create(ctx: ContextOf<typeof ordersContract.create>) {
    this.seq++
    return { id: \`ord-\${this.seq}\`, sku: ctx.body.sku }
  }
}

const service = createService({
  name: 'smoke-orders',
  version: '2.1.0',
  routes: [OrdersController],
  contracts: [ordersContract],
  logging: false,
  shutdown: { signals: false },
  use: [
    cors(),
    securityHeaders({ xFrameOptions: 'DENY' }),
    bodyLimit({ maxBytes: 1024 }),
    timeout({ ms: 5000 }),
    rateLimit({ limit: 50, windowMs: 60_000 }),
    idempotency(),
    webhookHmac({
      header: 'x-smoke-sig',
      secret: async () => ['smoke-secret-1', undefined],
      skip: (ctx) => ctx.get('x-smoke-sig') === null,
    }),
    problemDetails(),
  ],
})

const running = await service.start({ port: 0, hostname: '127.0.0.1' })

try {
  const health = await fetch(\`\${running.url}/healthz\`)
  assertEqual(health.status, 200, 'healthz status')
  const ready = await fetch(\`\${running.url}/readyz\`)
  assertEqual(ready.status, 200, 'readyz status')
  const startup = await fetch(\`\${running.url}/startupz\`)
  assertEqual(startup.status, 200, 'startupz status')
  const openapiRes = await fetch(\`\${running.url}/openapi.json\`)
  assertEqual(openapiRes.status, 200, 'openapi status')
  const openapiJson = (await openapiRes.json()) as { openapi: string }
  assertEqual(openapiJson.openapi, '3.1.0', 'mounted openapi version')

  const secRes = await fetch(\`\${running.url}/v1/orders\`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sku: '' }),
  })
  assertEqual(secRes.headers.get('x-content-type-options'), 'nosniff', 'security header nosniff')
  assertEqual(secRes.headers.get('x-frame-options'), 'DENY', 'security header x-frame-options')

  const client = createClient(ordersContract, {
    baseUrl: running.url,
    retries: { maxAttempts: 2, baseDelayMs: 5 },
  })
  const created1 = await client.create(
    { body: { sku: 'RING-1' } },
    { headers: { 'Idempotency-Key': 'smoke-key-1' } },
  )
  const created2 = await client.create(
    { body: { sku: 'RING-1' } },
    { headers: { 'Idempotency-Key': 'smoke-key-1' } },
  )
  assertEqual(created1.id, 'ord-1', 'first create id')
  assertEqual(created2.id, 'ord-1', 'replayed idempotent id')

  let sawValidationErr = false
  try {
    await client.create({ body: { sku: '' } })
  } catch (err) {
    if (err instanceof ServiceClientError && err.status === 422) {
      sawValidationErr = true
    }
  }
  assertEqual(sawValidationErr, true, '422 validation error decoded to ServiceClientError')

  console.log(\`smoke-pack runtime check passed on \${running.runtime} (\${running.url})\`)
} finally {
  await running.close()
}
`

const tmpRoot = mkdtempSync(join(tmpdir(), 'microdose-smoke-'))

try {
  // 1. Pack local tarball using npm pack (mirrors exact npm publish file inclusion)
  run('npm', ['pack', '--pack-destination', tmpRoot], repoRoot)
  const tgzName = readdirSync(tmpRoot).find((name) => name.endsWith('.tgz'))
  assert.ok(tgzName, 'Expected npm pack to produce a .tgz tarball')
  const tgzPath = join(tmpRoot, tgzName)

  // Verify tarball matches strict publish allowlist (zero leaked files or directories)
  const tarList = run('tar', ['-tzf', tgzPath], tmpRoot)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  for (const requiredFile of [
    ...ALLOWED_ROOT_FILES,
    'package/dist/index.js',
    'package/dist/index.d.ts',
    'package/dist/index.js.map',
    'package/dist/client_entry.js',
    'package/dist/client_entry.d.ts',
    'package/dist/client_entry.js.map',
    'package/dist/openapi_entry.js',
    'package/dist/openapi_entry.d.ts',
    'package/dist/openapi_entry.js.map',
    'package/dist/middleware_entry.js',
    'package/dist/middleware_entry.d.ts',
    'package/dist/middleware_entry.js.map',
  ]) {
    assert.ok(tarList.includes(requiredFile), `Tarball must include ${requiredFile}`)
  }

  for (const entry of tarList) {
    const allowed = ALLOWED_ROOT_FILES.has(entry) || entry.startsWith('package/dist/')
    assert.ok(allowed, `Tarball contains unexpected file outside publish allowlist: ${entry}`)
  }

  // 2. Create isolated ESM consumer project and install the packed tarball offline
  const consumerDir = join(tmpRoot, 'consumer')
  mkdirSync(consumerDir, { recursive: true })
  writeFileSync(
    join(consumerDir, 'package.json'),
    JSON.stringify(
      {
        name: 'microdose-smoke-consumer',
        private: true,
        type: 'module',
      },
      null,
      2,
    ),
  )

  run('npm', ['install', '--no-audit', '--no-fund', '--offline', tgzPath], consumerDir)

  // Verify zero transitive dependencies were installed alongside microdose
  const installedPkgs = readdirSync(join(consumerDir, 'node_modules')).filter(
    (name) => !name.startsWith('.'),
  )
  assert.deepStrictEqual(
    installedPkgs,
    ['microdose'],
    `Expected only microdose in node_modules, found: ${installedPkgs.join(', ')}`,
  )

  // Verify every published .js.map in the installed package embeds inline sourcesContent
  const mapFiles = tarList.filter((entry) => entry.endsWith('.js.map'))
  assert.ok(mapFiles.length > 0, 'Expected .js.map files in packed dist/')
  for (const entry of mapFiles) {
    const relPath = entry.slice('package/'.length)
    const mapPath = join(consumerDir, 'node_modules', 'microdose', relPath)
    const parsed = /** @type {{ sources?: unknown[]; sourcesContent?: unknown[] }} */ (
      JSON.parse(readFileSync(mapPath, 'utf8'))
    )
    assert.ok(
      Array.isArray(parsed.sources) &&
        Array.isArray(parsed.sourcesContent) &&
        parsed.sourcesContent.length === parsed.sources.length &&
        parsed.sourcesContent.every((src) => typeof src === 'string' && src.length > 0),
      `Sourcemap ${relPath} must embed non-empty inline sourcesContent`,
    )
  }

  // Verify microdose/client and microdose/openapi built JS graphs contain ZERO node:* imports and ZERO Buffer references
  const installedDist = join(consumerDir, 'node_modules', 'microdose', 'dist')
  const importRe = /(?:from|import)\s+['"]([^'"]+)['"]/g
  for (const entryJs of ['client_entry.js', 'openapi_entry.js']) {
    const visited = new Set()
    const queue = [join(installedDist, entryJs)]
    while (queue.length > 0) {
      const file = queue.pop()
      if (!file || visited.has(file)) continue
      visited.add(file)
      const js = readFileSync(file, 'utf8')
      assert.ok(!/\bBuffer\b/.test(js), `Packed ${file} must not reference Node Buffer`)
      for (const m of js.matchAll(importRe)) {
        const spec = m[1]
        if (!spec) continue
        assert.ok(!spec.startsWith('node:'), `Packed ${file} must not import "${spec}"`)
        if (spec.startsWith('.')) {
          queue.push(join(file, '..', spec))
        }
      }
    }
    assert.ok(visited.size >= 2, `Expected to verify >=2 built modules for ${entryJs}`)
  }
  console.log(
    'smoke-pack browser/edge zero-node-imports check passed (microdose/client + microdose/openapi)',
  )

  writeFileSync(join(consumerDir, 'consumer.ts'), CONSUMER_SOURCE)

  // 3. Verify TypeScript compilation under BOTH NodeNext and Bundler module resolution
  // with skipLibCheck: false and types: [] to guarantee published .d.ts has zero ambient type leaks.
  const baseCompilerOptions = {
    target: 'ES2022',
    lib: ['ES2022', 'DOM'],
    strict: true,
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    verbatimModuleSyntax: true,
    skipLibCheck: false,
    types: [],
  }

  writeFileSync(
    join(consumerDir, 'tsconfig.nodenext.json'),
    JSON.stringify(
      {
        compilerOptions: {
          ...baseCompilerOptions,
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          outDir: 'dist',
        },
        include: ['consumer.ts'],
      },
      null,
      2,
    ),
  )

  writeFileSync(
    join(consumerDir, 'tsconfig.bundler.json'),
    JSON.stringify(
      {
        compilerOptions: {
          ...baseCompilerOptions,
          module: 'ESNext',
          moduleResolution: 'Bundler',
          noEmit: true,
        },
        include: ['consumer.ts'],
      },
      null,
      2,
    ),
  )

  run(process.execPath, [tscEntry, '-p', 'tsconfig.nodenext.json'], consumerDir)
  console.log('smoke-pack tsc check passed (moduleResolution: NodeNext)')

  run(process.execPath, [tscEntry, '-p', 'tsconfig.bundler.json'], consumerDir)
  console.log('smoke-pack tsc check passed (moduleResolution: Bundler)')

  // 4. Execute consumer on Node
  const nodeOut = run(process.execPath, ['dist/consumer.js'], consumerDir)
  process.stdout.write(nodeOut)

  // 5. Execute consumer directly on Bun (when available in environment)
  if (hasBinary('bun')) {
    const bunOut = run('bun', ['consumer.ts'], consumerDir)
    process.stdout.write(bunOut)
  } else {
    throw new Error('bun binary is required for dual-runtime smoke-pack verification')
  }
} finally {
  rmSync(tmpRoot, { recursive: true, force: true })
}
