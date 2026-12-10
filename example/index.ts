import { serve } from '../src/index.js'
import { AppRouter } from './app.js'

const port = Number(process.env.PORT ?? 3000)

const server = await serve(AppRouter, { port })
console.log(`microdose (${server.runtime}) listening at ${server.url}`)
