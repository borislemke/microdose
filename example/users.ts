import { type Context, Get, Post, Router, Use, etag } from '../src/index.js'

interface User {
  id: string
  name: string
  role: string
}

const USERS = new Map<string, User>([
  ['1', { id: '1', name: 'Alice', role: 'admin' }],
  ['2', { id: '2', name: 'Bob', role: 'member' }],
])

@Use(etag())
@Router('/users')
export class UsersRouter {
  @Get('/')
  list(ctx: Context) {
    const role = ctx.query.role
    const items = Array.from(USERS.values()).filter((u) => !role || u.role === role)
    return ctx.json({ users: items })
  }

  @Get('/:id')
  getOne(ctx: Context) {
    const id = ctx.params.id ?? ''
    const user = USERS.get(id)
    if (!user) {
      return ctx.json({ error: 'User not found' }, 404)
    }
    return ctx.json(user)
  }

  @Post('/')
  async create(ctx: Context) {
    const body = await ctx.json<{ name?: string; role?: string }>()
    const id = String(USERS.size + 1)
    const user: User = {
      id,
      name: body.name ?? 'Anonymous',
      role: body.role ?? 'member',
    }
    USERS.set(id, user)
    return ctx.json(user, 201)
  }
}
