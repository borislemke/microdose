import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { negotiateAccept, parseAccept } from '../src/negotiate.js'

describe('RFC 9110 Accept content negotiation', () => {
  it('parses and sorts media ranges by q desc, specificity desc, original order asc', () => {
    const specs = parseAccept('text/*;q=0.8, text/html;q=0.8, application/json;q=0.9, */*;q=0.5')
    assert.deepStrictEqual(
      specs.map((s) => `${s.type}/${s.subtype}:${s.q}`),
      ['application/json:0.9', 'text/html:0.8', 'text/*:0.8', '*/*:0.5'],
    )
  })

  it('drops q=0 entries from parseAccept and excludes them in negotiateAccept', () => {
    const specs = parseAccept('text/html;q=0, */*;q=0.8')
    assert.equal(specs.length, 1)
    assert.equal(specs[0]?.type, '*')

    // Crucial RFC 9110 check: text/html;q=0 MUST reject text/html even with */*;q=0.8!
    assert.equal(
      negotiateAccept('text/html;q=0, */*;q=0.8', ['text/html', 'application/json']),
      'application/json',
    )
    assert.equal(negotiateAccept('text/html;q=0, */*;q=0.8', ['text/html']), null)
  })

  it('respects q-values and wildcard specificity', () => {
    assert.equal(
      negotiateAccept('application/json;q=0.9, text/html;q=0.5', ['text/html', 'application/json']),
      'application/json',
    )
    assert.equal(
      negotiateAccept('text/html;q=0.9, application/json;q=0.5', ['application/json', 'text/html']),
      'text/html',
    )
    assert.equal(
      negotiateAccept('text/*, application/json;q=0.5', ['application/json', 'text/plain']),
      'text/plain',
    )
    assert.equal(negotiateAccept('text/plain, text/*', ['text/html', 'text/plain']), 'text/plain')
  })

  it('supports short MIME aliases and default fallback on missing or */* Accept', () => {
    assert.equal(negotiateAccept(null, ['json', 'html']), 'json')
    assert.equal(negotiateAccept('*/*', ['html', 'json']), 'html')
    assert.equal(negotiateAccept('application/json', ['html', 'json', 'text']), 'json')
    assert.equal(negotiateAccept('text/plain', ['json', 'html', 'text']), 'text')
    assert.equal(negotiateAccept('image/png', ['json', 'html', 'text']), null)
  })

  it('returns null for empty candidate list', () => {
    assert.equal(negotiateAccept('*/*', []), null)
  })

  it('matches media-range parameters per RFC 9110 and handles whitespace in candidates/Accept', () => {
    assert.equal(
      negotiateAccept('text/html;level=1;q=0.1, text/html;q=0.9, application/json;q=0.5', [
        'text/html',
        'application/json',
      ]),
      'text/html',
    )
    assert.equal(
      negotiateAccept('text/html;level=1, application/json;q=0.5', [
        'text/html',
        'application/json',
      ]),
      'application/json',
    )
    assert.equal(
      negotiateAccept('text/html;level=1;q=0.5, text/html;level=2;q=0.9', [
        'text/html;level=1',
        'text/html;level=2',
      ]),
      'text/html;level=2',
    )
    assert.equal(negotiateAccept('application/json', [' application/json ']), ' application/json ')
    assert.equal(negotiateAccept('text / html', ['application/json', 'text/html']), 'text/html')
  })
})
