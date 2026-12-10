import express from 'express'
import {
  FILLER_ROUTES,
  HELLO_HTML,
  buildCreatedUser,
  buildItemHtml,
  buildItemJson,
  buildItemText,
  buildUserPayload,
  getEnvConfig,
} from '../shared.mjs'

const { port, host, mode } = getEnvConfig()

const app = express()
app.use(express.json())

if (mode === 'lean') {
  app.disable('etag')
  app.disable('x-powered-by')
} else {
  app.set('etag', 'weak')
}

for (const r of FILLER_ROUTES) {
  const m = r.method.toLowerCase()
  app[m](r.path, (req, res) => {
    if (r.method === 'DELETE') {
      res.status(204).end()
      return
    }
    res.status(r.method === 'POST' ? 201 : 200).json({ route: r.path, params: req.params })
  })
}

app.get('/health', (_req, res) => {
  res.type('text/plain; charset=utf-8').send('ok')
})

app.get('/', (_req, res) => {
  res.send(HELLO_HTML)
})

app.get('/api/users/:id', (req, res) => {
  const rawFields = req.query.fields
  const fields = Array.isArray(rawFields) ? rawFields.join(',') : (rawFields ?? null)
  res.json(buildUserPayload(req.params.id, fields))
})

app.get('/api/items/:id', (req, res) => {
  const id = req.params.id
  res.format({
    'application/json': () => res.json(buildItemJson(id)),
    'text/html': () => res.type('text/html; charset=utf-8').send(buildItemHtml(id)),
    'text/plain': () => res.type('text/plain; charset=utf-8').send(buildItemText(id)),
    default: () => res.status(406).type('text/plain; charset=utf-8').send('Not Acceptable'),
  })
})

app.post('/api/users', (req, res) => {
  res.status(201).json(buildCreatedUser(req.body))
})

app.get('/api/lean/users/:id', (req, res) => {
  const rawFields = req.query.fields
  const fields = Array.isArray(rawFields) ? rawFields.join(',') : (rawFields ?? null)
  res.json(buildUserPayload(req.params.id, fields))
})

app.listen(port, host, () => {
  console.log(`READY http://${host}:${port}`)
})
