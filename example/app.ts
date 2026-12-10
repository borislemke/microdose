import { type Context, Get, Router, Use, xPoweredBy } from '../src/index.js'
import { BooksRouter } from './books.js'
import { UsersRouter } from './users.js'

@Use(xPoweredBy('microdose'))
@Router('/', [UsersRouter, BooksRouter])
export class AppRouter {
  @Get('/')
  hello(ctx: Context) {
    return ctx.html('Hello world!')
  }
}
