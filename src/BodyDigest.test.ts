import { BodyDigest } from 'mppx'
import { describe, expect, test } from 'vp/test'

describe('compute', () => {
  test('behavior: computes sha-256 digest from string', () => {
    const digest = BodyDigest.compute('{"amount":"1000"}')
    expect(digest).toMatch(/^sha-256=:[A-Za-z0-9+/]+=*:$/)
    expect(digest).toMatchInlineSnapshot(`"sha-256=:Bxp4xJtbVfsB9npD5AEWUnIk76Cuv8Au4ECDA+F0biY=:"`)
  })

  test('behavior: computes sha-256 digest from object', () => {
    const digest = BodyDigest.compute({ amount: '1000' })
    expect(digest).toMatchInlineSnapshot(`"sha-256=:Bxp4xJtbVfsB9npD5AEWUnIk76Cuv8Au4ECDA+F0biY=:"`)
  })

  test('behavior: same input produces same digest', () => {
    const body = '{"foo":"bar"}'
    const digest1 = BodyDigest.compute(body)
    const digest2 = BodyDigest.compute(body)
    expect(digest1).toBe(digest2)
  })

  test('behavior: different inputs produce different digests', () => {
    const digest1 = BodyDigest.compute('{"a":"1"}')
    const digest2 = BodyDigest.compute('{"a":"2"}')
    expect(digest1).not.toBe(digest2)
  })
})

describe('verify', () => {
  test('behavior: returns true for matching digest', () => {
    const body = '{"amount":"1000"}'
    const digest = BodyDigest.compute(body)
    const result = BodyDigest.verify(digest, body)
    expect(result).toBe(true)
  })

  test('behavior: returns false for non-matching digest', () => {
    const digest = BodyDigest.compute('{"amount":"1000"}')
    const result = BodyDigest.verify(digest, '{"amount":"2000"}')
    expect(result).toBe(false)
  })

  test('behavior: accepts the RFC 9530 byte-sequence form', () => {
    const body = '{"amount":"1000"}'
    const hash = BodyDigest.compute(body).slice('sha-256=:'.length, -1)
    expect(BodyDigest.verify(`sha-256=:${hash}:`, body)).toBe(true)
    expect(BodyDigest.verify(`sha-256=:${hash}:`, '{"amount":"2000"}')).toBe(false)
    expect(BodyDigest.verify('sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:', '')).toBe(
      true,
    )
  })

  test('behavior: accepts the bare form earlier versions issued', () => {
    const body = '{"amount":"1000"}'
    const hash = BodyDigest.compute(body).slice('sha-256=:'.length, -1)
    expect(BodyDigest.verify(`sha-256=${hash}`, body)).toBe(true)
    expect(BodyDigest.verify(`sha-256=${hash}`, '{"amount":"2000"}')).toBe(false)
    expect(BodyDigest.verify(`sha-256=${hash.replace(/=+$/, '')}`, body)).toBe(true)
  })

  test('behavior: accepts a byte sequence without padding', () => {
    const body = '{"amount":"1000"}'
    const hash = BodyDigest.compute(body).slice('sha-256=:'.length, -1).replace(/=+$/, '')
    expect(BodyDigest.verify(`sha-256=:${hash}:`, body)).toBe(true)
    expect(BodyDigest.verify(`sha-256=:${hash}:`, '{"amount":"2000"}')).toBe(false)
  })

  test('behavior: rejects malformed byte sequences', () => {
    const body = '{"amount":"1000"}'
    const hash = BodyDigest.compute(body).slice('sha-256=:'.length, -1)
    for (const digest of [
      `sha-256=:${hash}`,
      `sha-256=${hash}:`,
      `sha-256=::${hash}::`,
      `sha-256=:${hash}: `,
      `sha-256=:${hash}:;param=1`,
      'sha-256=::',
    ] as const)
      expect(BodyDigest.verify(digest as BodyDigest.BodyDigest, body)).toBe(false)
  })
})
