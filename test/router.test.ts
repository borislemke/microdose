import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { CompiledPipeline } from '../src/middleware.js'
import { RadixRouter, isBunNativePath } from '../src/router.js'

function tag(name: string): CompiledPipeline {
  const fn = (() => {
    throw new Error(`stub:${name}`)
  }) as unknown as CompiledPipeline & { routeName: string }
  fn.routeName = name
  return fn
}

function getTag(handler: CompiledPipeline): string {
  return (handler as unknown as { routeName: string }).routeName
}

describe('RadixRouter', () => {
  it('matches static routes in O(1) and strips trailing slashes by default', () => {
    const router = new RadixRouter()
    router.add('GET', '/', tag('root'))
    router.add('GET', '/api/users', tag('users'))

    const m1 = router.match('GET', '/')
    assert.equal(m1.kind, 'found')
    assert.equal(getTag(m1.handler), 'root')

    const m2 = router.match('GET', '/api/users/')
    assert.equal(m2.kind, 'found')
    assert.equal(getTag(m2.handler), 'users')
  })

  it('respects strictRouting when enabled', () => {
    const router = new RadixRouter({ strictRouting: true })
    router.add('GET', '/hello', tag('hello'))

    assert.equal(router.match('GET', '/hello').kind, 'found')
    assert.equal(router.match('GET', '/hello/').kind, 'not_found')
  })

  it('extracts and URL-decodes :params while strictly checking static segments (v0.8 regression)', () => {
    const router = new RadixRouter()
    router.add('GET', '/users/:id/posts/:postId', tag('userPost'))

    const ok = router.match('GET', '/users/john%20doe/posts/42')
    assert.equal(ok.kind, 'found')
    assert.equal(getTag(ok.handler), 'userPost')
    assert.deepStrictEqual(ok.params, { id: 'john doe', postId: '42' })

    // v0.8 bug: /anything/john matched /users/:id because static segments were ignored!
    assert.equal(router.match('GET', '/anything/john/posts/42').kind, 'not_found')
    assert.equal(router.match('GET', '/users/john/comments/42').kind, 'not_found')
  })

  it('enforces static > :param > * precedence regardless of registration order (v0.8 README bug)', () => {
    const router = new RadixRouter()
    // Register wildcard FIRST, static LAST
    router.add('GET', '/*', tag('wildcard'))
    router.add('GET', '/users/:id', tag('userParam'))
    router.add('GET', '/users/me', tag('userStatic'))
    router.add('GET', '/', tag('root'))

    const root = router.match('GET', '/')
    assert.equal(root.kind, 'found')
    assert.equal(getTag(root.handler), 'root')

    const staticUser = router.match('GET', '/users/me')
    assert.equal(staticUser.kind, 'found')
    assert.equal(getTag(staticUser.handler), 'userStatic')

    const paramUser = router.match('GET', '/users/42')
    assert.equal(paramUser.kind, 'found')
    assert.equal(getTag(paramUser.handler), 'userParam')
    assert.deepStrictEqual(paramUser.params, { id: '42' })

    const catchAll = router.match('GET', '/deep/nested/path')
    assert.equal(catchAll.kind, 'found')
    assert.equal(getTag(catchAll.handler), 'wildcard')
    assert.deepStrictEqual(catchAll.params, { '*': 'deep/nested/path' })
  })

  it('supports backtracking when static prefix has no deeper match', () => {
    const router = new RadixRouter()
    router.add('GET', '/users/new', tag('newUser'))
    router.add('GET', '/users/:id/posts', tag('userPosts'))

    const m = router.match('GET', '/users/new/posts')
    assert.equal(m.kind, 'found')
    assert.equal(getTag(m.handler), 'userPosts')
    assert.deepStrictEqual(m.params, { id: 'new' })
  })

  it('supports mixed-segment params and identifies Bun-native eligible paths', () => {
    const router = new RadixRouter()
    router.add('GET', '/files/doc-:id.pdf', tag('doc'))

    const m = router.match('GET', '/files/doc-abc%201.pdf')
    assert.equal(m.kind, 'found')
    assert.equal(getTag(m.handler), 'doc')
    assert.deepStrictEqual(m.params, { id: 'abc 1' })

    assert.equal(isBunNativePath('/api/users/:id'), true)
    assert.equal(isBunNativePath('/files/*'), true)
    assert.equal(isBunNativePath('/files/doc-:id.pdf'), false)
    assert.equal(isBunNativePath('/a/*/b'), false)
  })

  it('maps HEAD to GET automatically and returns 405 with Allow header for wrong methods', () => {
    const router = new RadixRouter()
    router.add('GET', '/items/:id', tag('getItem'))
    router.add('DELETE', '/items/:id', tag('delItem'))

    const head = router.match('HEAD', '/items/7')
    assert.equal(head.kind, 'found')
    assert.equal(getTag(head.handler), 'getItem')

    const post = router.match('POST', '/items/7')
    assert.equal(post.kind, 'method_not_allowed')
    assert.deepStrictEqual(post.allowed, ['DELETE', 'GET', 'HEAD'])

    // Unknown method like OPTIONS or PROPFIND never crashes (v0.8 crash regression)
    const opts = router.match('OPTIONS', '/items/7')
    assert.equal(opts.kind, 'method_not_allowed')
    assert.deepStrictEqual(opts.allowed, ['DELETE', 'GET', 'HEAD'])
  })

  it('preserves distinct :param names at the same trie depth without overwriting', () => {
    const router = new RadixRouter()
    router.add('GET', '/users/:id/profile', tag('profile'))
    router.add('GET', '/users/:userId/settings', tag('settings'))
    router.add('GET', '/users/:uid/posts/:postId', tag('userPost'))
    router.add('GET', '/users/:ownerId/*rest', tag('userRest'))

    const mProfile = router.match('GET', '/users/42/profile')
    assert.equal(mProfile.kind, 'found')
    assert.equal(getTag(mProfile.handler), 'profile')
    assert.deepStrictEqual(mProfile.params, { id: '42' })

    const mSettings = router.match('GET', '/users/42/settings')
    assert.equal(mSettings.kind, 'found')
    assert.equal(getTag(mSettings.handler), 'settings')
    assert.deepStrictEqual(mSettings.params, { userId: '42' })

    const mPost = router.match('GET', '/users/alice/posts/99')
    assert.equal(mPost.kind, 'found')
    assert.equal(getTag(mPost.handler), 'userPost')
    assert.deepStrictEqual(mPost.params, { uid: 'alice', postId: '99' })

    const mRest = router.match('GET', '/users/bob/a/b/c')
    assert.equal(mRest.kind, 'found')
    assert.equal(getTag(mRest.handler), 'userRest')
    assert.deepStrictEqual(mRest.params, { ownerId: 'bob', rest: 'a/b/c' })
  })

  it('treats bare colons without identifier chars in mixed segments as literals', () => {
    const router = new RadixRouter()
    router.add('GET', '/items/v1:', tag('literalColon'))

    const m = router.match('GET', '/items/v1:')
    assert.equal(m.kind, 'found')
    assert.equal(getTag(m.handler), 'literalColon')
    assert.deepStrictEqual(m.params, {})
    assert.equal(router.match('GET', '/items/v1x').kind, 'not_found')
  })
})
