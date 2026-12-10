import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { computeETag, isFresh } from '../src/etag.js'

describe('ETag & HTTP freshness', () => {
  it('matches Express 5 (etag@2.0.0) weak SHA-1 format byte-for-byte', () => {
    assert.equal(computeETag('Hello world!'), 'W/"c-00hq6RNueFa8QiEjhep5cJRHWAI"')
    assert.equal(computeETag(''), 'W/"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"')
    assert.equal(computeETag(new Uint8Array(0)), 'W/"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"')
    assert.equal(
      computeETag(new TextEncoder().encode('Hello world!')),
      'W/"c-00hq6RNueFa8QiEjhep5cJRHWAI"',
    )
  })

  it('handles multi-byte UTF-8 characters with exact UTF-8 byte length', () => {
    const emoji = '🚀🔥' // 8 UTF-8 bytes, 4 UTF-16 code units
    const strTag = computeETag(emoji)
    const bufTag = computeETag(new TextEncoder().encode(emoji))
    assert.equal(strTag, bufTag)
    assert.ok(strTag.startsWith('W/"8-'), `Expected hex byte length 8, got ${strTag}`)
  })

  it('supports strong ETag generation', () => {
    assert.equal(computeETag('Hello world!', { weak: false }), '"c-00hq6RNueFa8QiEjhep5cJRHWAI"')
    assert.equal(computeETag('', { weak: false }), '"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"')
  })

  it('evaluates RFC 9110 weak ETag comparison in isFresh', () => {
    const tag = 'W/"c-00hq6RNueFa8QiEjhep5cJRHWAI"'
    const strong = '"c-00hq6RNueFa8QiEjhep5cJRHWAI"'

    assert.equal(isFresh({ ifNoneMatch: tag }, { etag: tag }), true)
    assert.equal(isFresh({ ifNoneMatch: strong }, { etag: tag }), true)
    assert.equal(isFresh({ ifNoneMatch: tag }, { etag: strong }), true)
    assert.equal(isFresh({ ifNoneMatch: '*' }, { etag: tag }), true)
    assert.equal(isFresh({ ifNoneMatch: `"other", ${tag}, "x"` }, { etag: tag }), true)
    assert.equal(isFresh({ ifNoneMatch: '"other"' }, { etag: tag }), false)
    assert.equal(isFresh({ ifNoneMatch: tag }, { etag: null }), false)
  })

  it('honors Cache-Control: no-cache and If-Modified-Since', () => {
    const tag = 'W/"c-00hq6RNueFa8QiEjhep5cJRHWAI"'
    assert.equal(isFresh({ ifNoneMatch: tag, cacheControl: 'no-cache' }, { etag: tag }), false)
    assert.equal(
      isFresh({ ifNoneMatch: tag, cacheControl: 'max-age=0, no-cache' }, { etag: tag }),
      false,
    )

    const t1 = 'Wed, 21 Oct 2025 07:28:00 GMT'
    const t2 = 'Wed, 21 Oct 2025 08:28:00 GMT'
    assert.equal(isFresh({ ifModifiedSince: t2 }, { lastModified: t1 }), true)
    assert.equal(isFresh({ ifModifiedSince: t1 }, { lastModified: t1 }), true)
    assert.equal(isFresh({ ifModifiedSince: t1 }, { lastModified: t2 }), false)
    assert.equal(isFresh({ ifModifiedSince: 'not-a-date' }, { lastModified: t1 }), false)
  })
})
