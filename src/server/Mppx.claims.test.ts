import { afterEach, describe, expect, test, vi } from 'vp/test'

import { createCredentialClaims } from './Mppx.js'

const expires = () => new Date(Date.now() + 60_000).toISOString()

describe('createCredentialClaims', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  test('refuses a live claim and frees a released one', () => {
    const claims = createCredentialClaims(2)
    expect(claims.claim('a', expires())).toBe(true)
    expect(claims.claim('a', expires())).toBe('replayed')
    claims.release('a')
    expect(claims.claim('a', expires())).toBe(true)
  })

  test('never evicts pending claims: refuses new ones when full', () => {
    const claims = createCredentialClaims(2)
    expect(claims.claim('a', expires())).toBe(true)
    expect(claims.claim('b', expires())).toBe(true)
    expect(claims.claim('c', expires())).toBe('full')
    // The pending claims survive the refusal.
    expect(claims.claim('a', expires())).toBe('replayed')
    expect(claims.claim('b', expires())).toBe('replayed')
    claims.release('a')
    expect(claims.claim('c', expires())).toBe(true)
  })

  test('settled claims leave room for pending ones and are evicted oldest first', () => {
    const claims = createCredentialClaims(2)
    for (const id of ['a', 'b', 'c']) {
      expect(claims.claim(id, expires())).toBe(true)
      claims.settle(id)
    }
    // Over the cap, the oldest settled claim went first.
    expect(claims.claim('b', expires())).toBe('replayed')
    expect(claims.claim('c', expires())).toBe('replayed')
    expect(claims.claim('a', expires())).toBe(true)
  })

  test('an expired claim is replaced', () => {
    vi.useFakeTimers()
    const claims = createCredentialClaims(2)
    expect(claims.claim('a', new Date(Date.now() + 1_000).toISOString())).toBe(true)
    vi.advanceTimersByTime(2_000)
    expect(claims.claim('a', expires())).toBe(true)
  })

  test('a full store frees expired claims within a second', () => {
    vi.useFakeTimers()
    const claims = createCredentialClaims(2)
    const soon = new Date(Date.now() + 1_000).toISOString()
    expect(claims.claim('a', soon)).toBe(true)
    expect(claims.claim('b', soon)).toBe(true)
    vi.advanceTimersByTime(2_000)
    expect(claims.claim('c', expires())).toBe(true)
  })
})
