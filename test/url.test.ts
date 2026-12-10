import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  normalizePath,
  parseQuery,
  safeDecodeParam,
  splitPathAndQuery,
  stripTrailingSlash,
} from '../src/url.js'

describe('url helpers', () => {
  it('normalizes path segments and strips trailing slashes except root', () => {
    assert.equal(normalizePath(), '/')
    assert.equal(normalizePath('/'), '/')
    assert.equal(normalizePath('///'), '/')
    assert.equal(normalizePath('users'), '/users')
    assert.equal(normalizePath('/users/'), '/users')
    assert.equal(normalizePath('/api/', '/users/', '/:id/'), '/api/users/:id')
    assert.equal(normalizePath('api', 'v1//users///profile//'), '/api/v1/users/profile')
  })

  it('strips trailing slashes safely', () => {
    assert.equal(stripTrailingSlash('/'), '/')
    assert.equal(stripTrailingSlash('/hello'), '/hello')
    assert.equal(stripTrailingSlash('/hello/'), '/hello')
    assert.equal(stripTrailingSlash('/hello///'), '/hello')
    assert.equal(stripTrailingSlash('///'), '/')
  })

  it('splits pathname and query string for both origin-form and absolute-form URLs', () => {
    assert.deepStrictEqual(splitPathAndQuery('/api/users/42'), ['/api/users/42', ''])
    assert.deepStrictEqual(splitPathAndQuery('/api/users/42?fields=name,role&active=1'), [
      '/api/users/42',
      'fields=name,role&active=1',
    ])
    assert.deepStrictEqual(splitPathAndQuery('http://localhost:3000/api/users/42?x=1'), [
      '/api/users/42',
      'x=1',
    ])
    assert.deepStrictEqual(splitPathAndQuery('http://localhost:3000/'), ['/', ''])
    assert.deepStrictEqual(splitPathAndQuery('http://localhost:3000?a=1'), ['/', 'a=1'])
    assert.deepStrictEqual(splitPathAndQuery(''), ['/', ''])
  })

  it('decodes percent-encoded params safely without throwing on malformed input', () => {
    assert.equal(safeDecodeParam('hello'), 'hello')
    assert.equal(safeDecodeParam('hello%20world'), 'hello world')
    assert.equal(safeDecodeParam('caf%C3%A9'), 'café')
    assert.equal(safeDecodeParam('%E0%A4%A'), '%E0%A4%A')
  })

  it('parses query strings including repeated keys, plus signs, and empty values', () => {
    assert.deepStrictEqual(parseQuery(''), {})
    assert.deepStrictEqual(parseQuery('?a=1&b=hello+world&c=%2Ftest'), {
      a: '1',
      b: 'hello world',
      c: '/test',
    })
    assert.deepStrictEqual(parseQuery('tag=a&tag=b&tag=c&flag'), {
      tag: ['a', 'b', 'c'],
      flag: '',
    })
    assert.deepStrictEqual(parseQuery('&&a=1&&'), { a: '1' })
    // Guards against prototype pollution
    assert.deepStrictEqual(parseQuery('__proto__=polluted&constructor=bad&ok=1'), { ok: '1' })
  })
})
