import fastifyEtag from '@fastify/etag'
import Fastify from 'fastify'
import {
  FILLER_ROUTES,
  HELLO_HTML,
  buildCreatedUser,
  buildItemHtml,
  buildItemJson,
  buildItemText,
  buildUserPayload,
  getEnvConfig,
  negotiateFormat,
} from '../shared.mjs'

const { port, host, mode } = getEnvConfig()

const app = Fastify({ logger: false })

if (mode === 'parity') {
  await app.register(fastifyEtag, { algorithm: 'sha1', weak: true })
  app.addHook('onSend', (_req, reply, payload, done) => {
    if (!reply.getHeader('x-powered-by')) {
      reply.header('x-powered-by', 'fastify')
    }
    done(null, payload)
  })
}

for (const r of FILLER_ROUTES) {
  app.route({
    method: r.method,
    url: r.path,
    handler: (req, reply) => {
      if (r.method === 'DELETE') {
        return reply.code(204).send()
      }
      return reply.code(r.method === 'POST' ? 201 : 200).send({ route: r.path, params: req.params })
    },
  })
}

app.get('/health', (_req, reply) => {
  return reply.type('text/plain; charset=utf-8').send('ok')
})

app.get('/', (_req, reply) => {
  return reply.type('text/html; charset=utf-8').send(HELLO_HTML)
})

app.get('/api/users/:id', (req, reply) => {
  const query = req.query ?? {}
  const rawFields = query.fields
  const fields = Array.isArray(rawFields) ? rawFields.join(',') : (rawFields ?? null)
  return reply.send(buildUserPayload(req.params.id, fields))
})

app.get('/api/items/:id', (req, reply) => {
  const id = req.params.id
  reply.header('vary', 'Accept')
  const matched = negotiateFormat(req.headers.accept)
  if (matched === 'application/json') {
    return reply.send(buildItemJson(id))
  }
  if (matched === 'text/html') {
    return reply.type('text/html; charset=utf-8').send(buildItemHtml(id))
  }
  if (matched === 'text/plain') {
    return reply.type('text/plain; charset=utf-8').send(buildItemText(id))
  }
  return reply.code(406).type('text/plain; charset=utf-8').send('Not Acceptable')
})

app.post('/api/users', (req, reply) => {
  return reply.code(201).send(buildCreatedUser(req.body))
})

app.get('/api/lean/users/:id', (req, reply) => {
  const query = req.query ?? {}
  const rawFields = query.fields
  const fields = Array.isArray(rawFields) ? rawFields.join(',') : (rawFields ?? null)
  return reply.send(buildUserPayload(req.params.id, fields))
})

await app.listen({ port, host })
console.log(`READY http://${host}:${port}`)
