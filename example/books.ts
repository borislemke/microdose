import { type Context, Get, Router, Use, etag } from '../src/index.js'

@Use(etag())
@Router('/books')
export class BooksRouter {
  @Get('/:id')
  getBook(ctx: Context) {
    const id = ctx.params.id ?? 'unknown'
    return ctx.format({
      'application/json': () => ctx.json({ id, title: `Book #${id}` }),
      'text/html': () => ctx.html(`<h1>Book #${id}</h1>`),
      'text/plain': () => ctx.text(`Book #${id}`),
    })
  }
}
