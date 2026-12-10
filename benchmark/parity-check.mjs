import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = resolve(__dirname, '..')

export const NODE_SERVERS = [
  {
    id: 'raw-node',
    label: 'raw node:http',
    script: resolve(__dirname, 'servers/raw-node.mjs'),
    cmd: 'node',
  },
  {
    id: 'microdose',
    label: 'microdose v2',
    script: resolve(__dirname, 'dist/microdose-node.js'),
    cmd: 'node',
  },
  {
    id: 'fastify',
    label: 'Fastify 5',
    script: resolve(__dirname, 'servers/fastify.mjs'),
    cmd: 'node',
  },
  { id: 'hono', label: 'Hono 5', script: resolve(__dirname, 'servers/hono.mjs'), cmd: 'node' },
  { id: 'koa', label: 'Koa 3', script: resolve(__dirname, 'servers/koa.mjs'), cmd: 'node' },
  {
    id: 'express',
    label: 'Express 5',
    script: resolve(__dirname, 'servers/express.mjs'),
    cmd: 'node',
  },
]

export const BUN_SERVERS = [
  {
    id: 'raw-bun',
    label: 'raw Bun.serve',
    script: resolve(__dirname, 'servers/raw-bun.ts'),
    cmd: 'bun',
  },
  {
    id: 'microdose',
    label: 'microdose v2',
    script: resolve(__dirname, 'servers/microdose.ts'),
    cmd: 'bun',
  },
  {
    id: 'elysia',
    label: 'Elysia 1.4',
    script: resolve(__dirname, 'servers/elysia.ts'),
    cmd: 'bun',
  },
  { id: 'hono', label: 'Hono 5', script: resolve(__dirname, 'servers/hono.mjs'), cmd: 'bun' },
  {
    id: 'fastify',
    label: 'Fastify 5',
    script: resolve(__dirname, 'servers/fastify.mjs'),
    cmd: 'bun',
  },
  {
    id: 'express',
    label: 'Express 5',
    script: resolve(__dirname, 'servers/express.mjs'),
    cmd: 'bun',
  },
]

export function getFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', rejectPort)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolvePort(port))
    })
  })
}

export async function spawnServer(serverDef, mode) {
  const port = await getFreePort()
  const url = `http://127.0.0.1:${port}`
  const child = spawn(serverDef.cmd, [serverDef.script], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      MODE: mode,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let stderr = ''
  let stdout = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString()
  })
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString()
  })

  const startedAt = Date.now()
  while (Date.now() - startedAt < 10_000) {
    if (child.exitCode !== null) {
      throw new Error(
        `Server ${serverDef.id} (${serverDef.cmd}, ${mode}) exited early with code ${child.exitCode}\nstdout: ${stdout}\nstderr: ${stderr}`,
      )
    }
    try {
      const res = await fetch(`${url}/health`)
      if (res.status === 200) {
        await res.text()
        return { child, port, url }
      }
    } catch {
      // Wait for socket bind
    }
    await new Promise((r) => setTimeout(r, 40))
  }

  child.kill('SIGKILL')
  throw new Error(
    `Server ${serverDef.id} (${serverDef.cmd}, ${mode}) timed out waiting for /health\nstdout: ${stdout}\nstderr: ${stderr}`,
  )
}

export async function stopServer(child) {
  if (!child || child.exitCode !== null) return
  await new Promise((resolveStop) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, 2000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolveStop()
    })
    child.kill('SIGTERM')
  })
}

const WEAK_ETAG_RE = /^W\/"[^"]+"$/

function rawRequest(urlStr, options = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      urlStr,
      {
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const buf = Buffer.concat(chunks)
          const headers = new Map()
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) {
              headers.set(k.toLowerCase(), Array.isArray(v) ? v.join(', ') : v)
            }
          }
          resolveReq({
            status: res.statusCode ?? 0,
            headers: {
              get: (name) => headers.get(name.toLowerCase()) ?? null,
            },
            text: () => buf.toString('utf8'),
            json: () => JSON.parse(buf.toString('utf8')),
          })
        })
      },
    )
    req.on('error', rejectReq)
    if (options.body) {
      req.write(options.body)
    }
    req.end()
  })
}

async function verifyParityServer(serverDef) {
  const { child, url } = await spawnServer(serverDef, 'parity')
  const tags = {}
  try {
    // 1. GET /
    const rRoot = await rawRequest(`${url}/`)
    assert.equal(rRoot.status, 200, `${serverDef.id}: GET / status`)
    const rootText = rRoot.text()
    assert.equal(rootText, 'Hello world!', `${serverDef.id}: GET / body`)
    const rootCt = (rRoot.headers.get('content-type') ?? '').toLowerCase()
    assert.ok(
      rootCt.includes('text/html') && rootCt.includes('charset=utf-8'),
      `${serverDef.id}: GET / content-type=${rootCt}`,
    )
    assert.equal(rRoot.headers.get('content-length'), '12', `${serverDef.id}: GET / content-length`)
    const rootEtag = rRoot.headers.get('etag') ?? ''
    assert.match(rootEtag, WEAK_ETAG_RE, `${serverDef.id}: GET / weak etag=${rootEtag}`)
    assert.ok(rRoot.headers.get('x-powered-by'), `${serverDef.id}: GET / x-powered-by`)
    tags.root = rootEtag

    // 2. HEAD /
    const rHead = await rawRequest(`${url}/`, { method: 'HEAD' })
    assert.equal(rHead.status, 200, `${serverDef.id}: HEAD / status`)
    assert.equal(rHead.text().length, 0, `${serverDef.id}: HEAD / body must be empty`)
    assert.equal(
      rHead.headers.get('content-length'),
      '12',
      `${serverDef.id}: HEAD / content-length`,
    )
    assert.equal(rHead.headers.get('etag'), rootEtag, `${serverDef.id}: HEAD / etag`)

    // 3. GET /api/users/42?fields=name,role
    const rUser = await rawRequest(`${url}/api/users/42?fields=name,role`)
    assert.equal(rUser.status, 200, `${serverDef.id}: GET /api/users/42 status`)
    const userRaw = rUser.text()
    assert.deepStrictEqual(JSON.parse(userRaw), {
      id: '42',
      name: 'User 42',
      fields: 'name,role',
      active: true,
    })
    const userCt = (rUser.headers.get('content-type') ?? '').toLowerCase()
    assert.ok(
      userCt.includes('application/json') && userCt.includes('charset=utf-8'),
      `${serverDef.id}: GET /api/users/42 ct=${userCt}`,
    )
    assert.equal(rUser.headers.get('content-length'), String(Buffer.byteLength(userRaw, 'utf8')))
    const userEtag = rUser.headers.get('etag') ?? ''
    assert.match(userEtag, WEAK_ETAG_RE, `${serverDef.id}: GET /api/users/42 weak etag`)
    assert.ok(rUser.headers.get('x-powered-by'), `${serverDef.id}: GET /api/users/42 x-powered-by`)
    tags.user = userEtag

    // 4. Conditional 304 on /api/users/42
    const r304 = await rawRequest(`${url}/api/users/42?fields=name,role`, {
      headers: { 'If-None-Match': userEtag },
    })
    assert.equal(r304.status, 304, `${serverDef.id}: conditional 304 status`)
    assert.equal(r304.text().length, 0, `${serverDef.id}: 304 body must be empty`)
    assert.equal(r304.headers.get('etag'), userEtag, `${serverDef.id}: 304 retained etag`)

    // 5. Content negotiation /api/items/42
    const rNegJson = await rawRequest(`${url}/api/items/42`, {
      headers: { Accept: 'application/json;q=0.9, text/html;q=0.5' },
    })
    assert.equal(rNegJson.status, 200, `${serverDef.id}: negotiate json status`)
    const negJsonRaw = rNegJson.text()
    assert.deepStrictEqual(JSON.parse(negJsonRaw), { id: '42', kind: 'item', name: 'Item 42' })
    assert.ok(
      (rNegJson.headers.get('vary') ?? '').toLowerCase().includes('accept'),
      `${serverDef.id}: vary accept`,
    )
    const itemEtag = rNegJson.headers.get('etag') ?? ''
    assert.match(itemEtag, WEAK_ETAG_RE, `${serverDef.id}: negotiate json etag`)
    tags.item = itemEtag

    const rNegHtml = await rawRequest(`${url}/api/items/42`, { headers: { Accept: 'text/html' } })
    assert.equal(rNegHtml.status, 200)
    assert.equal(rNegHtml.text(), '<h1>Item 42</h1>')
    assert.ok((rNegHtml.headers.get('content-type') ?? '').toLowerCase().includes('text/html'))
    assert.ok((rNegHtml.headers.get('vary') ?? '').toLowerCase().includes('accept'))

    const rNegText = await rawRequest(`${url}/api/items/42`, { headers: { Accept: 'text/plain' } })
    assert.equal(rNegText.status, 200)
    assert.equal(rNegText.text(), 'Item 42')
    assert.ok((rNegText.headers.get('content-type') ?? '').toLowerCase().includes('text/plain'))

    const r406 = await rawRequest(`${url}/api/items/42`, { headers: { Accept: 'image/png' } })
    assert.equal(r406.status, 406, `${serverDef.id}: 406 status`)

    // 6. POST /api/users
    const postPayload = JSON.stringify({ name: 'Alice', role: 'admin' })
    const rPost = await rawRequest(`${url}/api/users`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(postPayload, 'utf8')),
      },
      body: postPayload,
    })
    assert.equal(rPost.status, 201, `${serverDef.id}: POST /api/users status`)
    const postRaw = rPost.text()
    assert.deepStrictEqual(JSON.parse(postRaw), { created: true, name: 'Alice', role: 'admin' })
    const postCt = (rPost.headers.get('content-type') ?? '').toLowerCase()
    assert.ok(
      postCt.includes('application/json') && postCt.includes('charset=utf-8'),
      `${serverDef.id}: POST ct=${postCt}`,
    )
    assert.equal(rPost.headers.get('content-length'), String(Buffer.byteLength(postRaw, 'utf8')))
    const postEtag = rPost.headers.get('etag') ?? ''
    assert.match(postEtag, WEAK_ETAG_RE, `${serverDef.id}: POST weak etag=${postEtag}`)
    assert.ok(rPost.headers.get('x-powered-by'), `${serverDef.id}: POST x-powered-by`)
    tags.post = postEtag

    // 7. 404 /nope
    const r404 = await rawRequest(`${url}/nope`)
    assert.equal(r404.status, 404, `${serverDef.id}: 404 status`)
  } finally {
    await stopServer(child)
  }
  return tags
}

async function verifyLeanServer(serverDef) {
  const { child, url } = await spawnServer(serverDef, 'lean')
  try {
    const res = await rawRequest(`${url}/api/lean/users/42?fields=name,role`)
    assert.equal(res.status, 200, `${serverDef.id} (lean): status`)
    const body = res.json()
    assert.deepStrictEqual(body, {
      id: '42',
      name: 'User 42',
      fields: 'name,role',
      active: true,
    })
    assert.equal(res.headers.get('etag'), null, `${serverDef.id} (lean): etag must be absent`)
    assert.equal(
      res.headers.get('x-powered-by'),
      null,
      `${serverDef.id} (lean): x-powered-by must be absent`,
    )
  } finally {
    await stopServer(child)
  }
}

export async function runParityCheck(runtime) {
  if (runtime === 'node' && !existsSync(resolve(__dirname, 'dist/microdose-node.js'))) {
    execFileSync(
      resolve(ROOT_DIR, 'node_modules/.bin/tsc'),
      ['-p', resolve(__dirname, 'tsconfig.json')],
      { stdio: 'inherit' },
    )
  }
  const servers = runtime === 'bun' ? BUN_SERVERS : NODE_SERVERS
  const etagsByServer = new Map()

  console.log(`\n=== HTTP Parity Pre-Flight Gate (${runtime.toUpperCase()}) ===`)
  for (const s of servers) {
    const tags = await verifyParityServer(s)
    await verifyLeanServer(s)
    etagsByServer.set(s.id, tags)
    console.log(`  PASS  ${s.label.padEnd(16)} parity + lean verified (root ETag: ${tags.root})`)
  }

  // Exact byte-for-byte weak SHA-1 ETag parity between microdose and Express 5
  const uTags = etagsByServer.get('microdose')
  const eTags = etagsByServer.get('express')
  assert.ok(uTags && eTags, 'Both microdose and express must be present in parity check')
  assert.deepStrictEqual(
    uTags,
    eTags,
    `microdose and Express 5 ETags must match byte-for-byte!\nmicrodose: ${JSON.stringify(uTags)}\nexpress:   ${JSON.stringify(eTags)}`,
  )
  console.log('  PASS  Exact byte-for-byte ETag match between microdose v2 and Express 5')
  return etagsByServer
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const idx = process.argv.indexOf('--runtime')
  const runtime = idx !== -1 ? process.argv[idx + 1] : typeof Bun !== 'undefined' ? 'bun' : 'node'
  if (runtime !== 'node' && runtime !== 'bun') {
    console.error(`Unsupported runtime: ${runtime}. Use --runtime node or --runtime bun`)
    process.exit(1)
  }
  await runParityCheck(runtime)
}
