import { Challenge, Credential, Errors, Method, z } from 'mppx'
import { Mppx, tempo } from 'mppx/server'
import { Base64 } from 'ox'
import { describe, expect, expectTypeOf, test } from 'vp/test'

import * as Store from './Store.js'

describe('from', () => {
  test('behavior: creates intent', () => {
    const method = Method.from({
      name: 'tempo',
      intent: 'charge',
      schema: {
        credential: {
          payload: z.object({
            signature: z.string(),
          }),
        },
        request: z.object({
          amount: z.string(),
          currency: z.string(),
        }),
      },
    })

    expect(method.intent).toBe('charge')
    expect(method.name).toBe('tempo')
    expect(method.schema.request).toBeDefined()
    expect(method.schema.credential.payload).toBeDefined()
  })

  test('types: intent literal is inferred', () => {
    const method = Method.from({
      name: 'tempo',
      intent: 'charge',
      schema: {
        credential: { payload: z.object({ sig: z.string() }) },
        request: z.object({ amount: z.string() }),
      },
    })

    expectTypeOf(method.intent).toEqualTypeOf<'charge'>()
  })

  test('types: name literal is inferred', () => {
    const method = Method.from({
      name: 'tempo',
      intent: 'charge',
      schema: {
        credential: { payload: z.object({ sig: z.string() }) },
        request: z.object({ amount: z.string() }),
      },
    })

    expectTypeOf(method.name).toEqualTypeOf<'tempo'>()
  })

  test('types: schema types are preserved', () => {
    const requestSchema = z.object({
      amount: z.string(),
      currency: z.string(),
    })
    const payloadSchema = z.object({
      signature: z.string(),
      type: z.literal('transaction'),
    })

    const method = Method.from({
      name: 'tempo',
      intent: 'charge',
      schema: {
        credential: { payload: payloadSchema },
        request: requestSchema,
      },
    })

    expectTypeOf(method.schema.request).toEqualTypeOf(requestSchema)
    expectTypeOf(method.schema.credential.payload).toEqualTypeOf(payloadSchema)
  })
})

describe('credential execution', () => {
  const base = Method.from({
    name: 'alpha',
    intent: 'charge',
    schema: {
      credential: { payload: z.object({ token: z.string() }) },
      request: z.object({ amount: z.string() }),
    },
  })

  function credential() {
    return Credential.from({
      challenge: Challenge.from({
        id: 'challenge-id',
        expires: new Date(Date.now() + 60_000).toISOString(),
        intent: 'charge',
        method: 'alpha',
        realm: 'example.com',
        request: { amount: '1000' },
      }),
      payload: { token: 'valid' },
    })
  }

  test('requires broadcast with validate', () => {
    expect(() =>
      // @ts-expect-error Split validation requires a terminal broadcast hook.
      Method.toServer(base, {
        validate: async () => ({}) as never,
      }),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: alpha/charge has no broadcast function.]`)
  })

  test('Mppx.create rejects a hand-built method without broadcast', () => {
    const method = { ...base, validate: async () => ({}) } as unknown as Method.AnyServer
    expect(() =>
      Mppx.create({
        methods: [method],
        realm: 'example.com',
        secretKey: 'test-secret-key-test-secret-key-32',
      }),
    ).toThrowErrorMatchingInlineSnapshot(`[TypeError: alpha/charge has no broadcast function.]`)
  })

  test('rejects the removed onPaymentSuccess option', () => {
    expect(() =>
      Method.toServer(base, {
        broadcast: async () => ({}) as never,
        onPaymentSuccess: async () => {},
      }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: alpha/charge: onPaymentSuccess was removed. Listen with mppx.on('payment.success', handler) and filter by context.method.]`,
    )
  })

  test('method factories reject the removed onPaymentSuccess option', () => {
    // @ts-expect-error onPaymentSuccess was removed.
    expect(() => tempo.charge({ store: Store.memory(), onPaymentSuccess: async () => {} })).toThrow(
      /tempo\/charge: onPaymentSuccess was removed/,
    )
  })

  test('method factories reject removed options', () => {
    // @ts-expect-error currency was removed.
    expect(() => tempo({ currency: '0x20c0000000000000000000000000000000000000' })).toThrow(
      /tempo: currency was removed. Use currencies: \[ousd, currency\]/,
    )
    expect(() =>
      // @ts-expect-error zoneCredentialGraceMs was renamed.
      tempo.charge({ store: Store.memory(), zoneCredentialGraceMs: 1_000 }),
    ).toThrow(/tempo\/charge: zoneCredentialGraceMs was removed. Use credentialGraceMs./)
    expect(() =>
      tempo.charge({
        store: Store.memory(),
        // @ts-expect-error in-flight limits moved to sponsorBudget.
        feePayerPolicy: { maxInFlightReservations: 1 },
      }),
    ).toThrow(/maxInFlightReservations was removed. Use sponsorBudget./)
  })

  test('does not carry a base method payment recorder into a new server method', () => {
    const configured = {
      ...Method.toServer(base, { broadcast: async () => ({}) as never }),
      onPaymentSuccess: async () => {},
    }
    const server = Method.toServer(configured, { broadcast: async () => ({}) as never })
    expect('onPaymentSuccess' in server).toBe(false)
  })

  test('points a removed verify hook to the migration', () => {
    expect(() =>
      Method.toServer(base, {
        // @ts-expect-error verify was removed.
        verify: async () => ({}) as never,
      }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: alpha/charge has no broadcast function. The combined \`verify\` hook was removed: split it into \`validate\` and \`broadcast\` (see MIGRATING.md).]`,
    )
  })

  test('validates without broadcasting', async () => {
    const calls: string[] = []
    const method = Method.toServer(base, {
      async validate({ credential, request }) {
        calls.push('validate')
        return {
          challenge: credential.challenge,
          credential,
          details: {},
          intent: 'charge',
          method: 'alpha',
          request,
        }
      },
      async broadcast() {
        calls.push('broadcast')
        return {
          method: 'alpha',
          reference: 'reference',
          status: 'success',
          timestamp: new Date().toISOString(),
        }
      },
    })

    await Method.validateCredential([method], credential())

    expect(calls).toEqual(['validate'])
  })

  test('revalidates before broadcasting', async () => {
    const calls: string[] = []
    const method = Method.toServer(base, {
      async validate({ credential, request }) {
        calls.push('validate')
        return {
          challenge: credential.challenge,
          credential,
          details: {},
          intent: 'charge',
          method: 'alpha',
          request,
        }
      },
      async broadcast() {
        calls.push('broadcast')
        return {
          method: 'alpha',
          reference: 'reference',
          status: 'success',
          timestamp: new Date().toISOString(),
        }
      },
    })

    await Method.broadcastCredential([method], credential())

    expect(calls).toEqual(['validate', 'broadcast'])
  })
})

describe('toClient', () => {
  const base = Method.from({
    name: 'alpha',
    intent: 'charge',
    schema: {
      credential: { payload: z.object({ token: z.string() }) },
      request: z.object({ amount: z.string() }),
    },
  })

  test.each(['caf\\u00e9.example.com', 'merchant\\u2014api.example.com'])(
    'behavior: refuses a legacy unicode-escaped realm (%s) without signing',
    async (realm) => {
      let signed = 0
      const method = Method.toClient(base, {
        async createCredential() {
          signed++
          return 'credential'
        },
      })
      const request = Base64.fromString(JSON.stringify({ amount: '1' }), { pad: false, url: true })
      const challenge = Challenge.deserialize(
        `Payment id="a", realm="${realm}", method="alpha", intent="charge", request="${request}"`,
      )

      await expect(method.createCredential({ challenge: challenge as never })).rejects.toThrow(
        Errors.LegacyUnicodeEscapedChallengeError,
      )
      expect(signed).toBe(0)
    },
  )
  test('behavior: calls createCredential with the method as receiver', async () => {
    const method = Method.toClient(base, {
      createCredential: async function (this: { name: string }) {
        return this.name
      },
    })
    const challenge = Challenge.from({
      id: 'a',
      intent: 'charge',
      method: 'alpha',
      realm: 'example.com',
      request: { amount: '1' },
    })

    await expect(method.createCredential({ challenge: challenge as never })).resolves.toBe('alpha')
  })
})
