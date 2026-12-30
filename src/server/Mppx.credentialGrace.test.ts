import { Challenge, Credential, Mcp, Method, PaymentRequest, Receipt, z } from 'mppx'
import { Expires, Mppx, Transport } from 'mppx/server'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vp/test'

/** A push method: the payer sends the payment, then presents its transaction hash. */
const deposit = Method.from({
  name: 'deposit',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ hash: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string(), recipient: z.string() }),
  },
})

const url = 'https://example.com/resource'

function setup(credentialGrace?: Method.CredentialGraceFn<typeof deposit>) {
  const broadcast = vi.fn(async ({ credential }: Method.VerifyContext<typeof deposit>) =>
    Receipt.from({
      method: 'deposit',
      reference: credential.payload.hash,
      status: 'success',
      timestamp: new Date().toISOString(),
    }),
  )
  const validate = vi.fn(async ({ credential }: Method.ValidateContext<typeof deposit>) => ({
    challenge: credential.challenge,
    credential,
    details: {},
    intent: 'charge' as const,
    method: 'deposit' as const,
    request: credential.challenge.request,
  }))
  const method = Method.toServer(deposit, {
    broadcast,
    credentialGrace,
    validate,
  })
  const mppx = Mppx.create({
    methods: [method],
    realm: 'example.com',
    secretKey: 'credential-grace-secret-key-of-32-bytes',
  })
  const handle = (credential?: string) =>
    mppx.charge({
      amount: '1',
      currency: 'usd',
      expires: Expires.minutes(1),
      recipient: 'addr-1',
    })(new Request(url, credential ? { headers: { Authorization: credential } } : undefined))
  /** A Credential for a fresh Challenge from this server. */
  const pay = async (payload: unknown = { hash: 'tx-1' }) => {
    const result = await handle()
    if (result.status !== 402) throw new Error('expected a Challenge')
    const challenge = Challenge.fromResponse(result.challenge)
    return Credential.serialize(Credential.from({ challenge, payload }))
  }
  return { broadcast, handle, method, mppx, pay, validate }
}

/** The problem type a rejected Credential gets. */
async function problem(result: Awaited<ReturnType<ReturnType<typeof setup>['handle']>>) {
  if (result.status !== 402) throw new Error('expected a rejection')
  return ((await result.challenge.json()) as { type: string }).type
}

/** The metadata the Challenge HMAC covers. */
const opaque = (credential: string) =>
  PaymentRequest.deserialize(Credential.deserialize(credential).challenge.opaque!)

const paymentExpired = 'https://paymentauth.org/problems/payment-expired'

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z'), toFake: ['Date'] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('credentialGrace', () => {
  test('default: rejects an expired Credential before the method runs', async () => {
    const { broadcast, handle, pay, validate } = setup()
    const credential = await pay()
    expect(opaque(credential)).not.toHaveProperty('_mppx_expiry_grace')
    vi.setSystemTime(Date.now() + 61_000)

    expect(await problem(await handle(credential))).toBe(paymentExpired)
    expect(validate).not.toHaveBeenCalled()
    expect(broadcast).not.toHaveBeenCalled()
  })

  test('behavior: runs validate and broadcast for a Credential within the grace', async () => {
    const { broadcast, handle, pay, validate } = setup(() => 30_000)
    const credential = await pay()
    expect(opaque(credential)).toMatchObject({
      _mppx_expiry_grace: '2',
    })
    vi.setSystemTime(Date.now() + 89_000)

    expect((await handle(credential)).status).toBe(200)
    expect(validate).toHaveBeenCalledOnce()
    expect(broadcast).toHaveBeenCalledOnce()
  })

  test('behavior: rejects a Credential once the grace ends', async () => {
    const { broadcast, handle, pay } = setup(() => 30_000)
    const credential = await pay()
    vi.setSystemTime(Date.now() + 90_000)

    expect(await problem(await handle(credential))).toBe(paymentExpired)
    expect(broadcast).not.toHaveBeenCalled()
  })

  test.each([undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'behavior: gives no grace for %s',
    async (graceMs) => {
      const { broadcast, handle, pay } = setup(() => graceMs)
      const credential = await pay()
      vi.setSystemTime(Date.now() + 60_001)

      expect(await problem(await handle(credential))).toBe(paymentExpired)
      expect(broadcast).not.toHaveBeenCalled()
    },
  )

  test('behavior: asks only for an expired Credential with a valid payload', async () => {
    const credentialGrace = vi.fn<Method.CredentialGraceFn<typeof deposit>>(({ credential }) =>
      credential.payload.hash === 'tx-1' ? 30_000 : undefined,
    )
    const { handle, pay } = setup(credentialGrace)

    expect((await handle(await pay())).status).toBe(200)
    expect(credentialGrace).not.toHaveBeenCalled()

    const [invalid, other, late] = [
      await pay({ txid: 'tx-1' }),
      await pay({ hash: 'tx-2' }),
      await pay(),
    ]
    vi.setSystemTime(Date.now() + 61_000)
    expect(await problem(await handle(invalid))).toBe(paymentExpired)
    expect(credentialGrace).not.toHaveBeenCalled()
    expect(await problem(await handle(other))).toBe(paymentExpired)
    expect((await handle(late)).status).toBe(200)
    expect(credentialGrace.mock.lastCall![0].credential).toMatchObject({
      challenge: { request: { recipient: 'addr-1' } },
      payload: { hash: 'tx-1' },
    })
  })

  test('behavior: gives no grace to a Challenge issued without the option', async () => {
    const credential = await setup().pay()
    const { broadcast, handle } = setup(() => 30_000)
    vi.setSystemTime(Date.now() + 61_000)

    expect(await problem(await handle(credential))).toBe(paymentExpired)

    // Adding the mark to the Challenge breaks its HMAC.
    const { challenge, payload } = Credential.deserialize(credential)
    const marked = {
      ...challenge,
      opaque: PaymentRequest.serialize({ ...opaque(credential), _mppx_expiry_grace: '2' }),
    }
    const forged = Credential.serialize(Credential.from({ challenge: marked, payload }))
    expect(await problem(await handle(forged))).toBe(
      'https://paymentauth.org/problems/invalid-challenge',
    )
    expect(broadcast).not.toHaveBeenCalled()
  })

  test('behavior: applies to standalone validation and broadcast', async () => {
    const { broadcast, method, mppx, pay, validate } = setup(() => 30_000)
    const credential = await pay()
    vi.setSystemTime(Date.now() + 61_000)

    await mppx.validateCredential(credential)
    await mppx.broadcastCredential(credential)
    await Method.validateCredential([method], credential)
    await Method.broadcastCredential([method], credential)

    expect(broadcast).toHaveBeenCalledTimes(2)
    expect(validate).toHaveBeenCalledTimes(4)
  })

  test('behavior: refuses a payload whose schema throws as expired', async () => {
    const parsing = Method.from({
      ...deposit,
      schema: {
        ...deposit.schema,
        credential: {
          payload: z.pipe(
            z.object({ hash: z.string() }),
            z.transform(({ hash }) => ({ hash: JSON.parse(hash) as string })),
          ),
        },
      },
    })
    const broadcast = vi.fn()
    const method = Method.toServer(parsing, { broadcast, credentialGrace: () => 30_000 })
    const challenge = Challenge.fromMethod(method, {
      expires: Expires.minutes(1),
      realm: 'example.com',
      request: { amount: '1', currency: 'usd', recipient: 'addr-1' },
      secretKey: 'credential-grace-secret-key-of-32-bytes',
    })
    vi.setSystemTime(Date.now() + 61_000)

    await expect(
      Method.broadcastCredential([method], Credential.from({ challenge, payload: { hash: '{' } })),
    ).rejects.toMatchObject({ type: paymentExpired })
    expect(broadcast).not.toHaveBeenCalled()
  })

  test.each([false, true])(
    'behavior: a composed Credential goes to the offer that issued it (graced: %s)',
    async (graced) => {
      const offer = (credentialGrace?: Method.CredentialGraceFn<typeof deposit>) => {
        const broadcast = vi.fn(async () =>
          Receipt.from({
            method: 'deposit',
            reference: 'tx-1',
            status: 'success',
            timestamp: new Date().toISOString(),
          }),
        )
        return { broadcast, method: Method.toServer(deposit, { broadcast, credentialGrace }) }
      }
      const [strict, lenient] = [offer(), offer(() => 30_000)]
      const mppx = Mppx.create({
        methods: [strict.method, lenient.method],
        realm: 'example.com',
        secretKey: 'credential-grace-secret-key-of-32-bytes',
      })
      const options = {
        amount: '1',
        currency: 'usd',
        expires: Expires.minutes(1),
        recipient: 'addr-1',
      }
      const issuer = graced ? lenient : strict
      const other = graced ? strict : lenient
      const handle = mppx.compose([other.method, options], [issuer.method, options])
      const result = await handle(new Request(url))
      if (result.status !== 402) throw new Error('expected a Challenge')
      const challenge = Challenge.fromResponseList(result.challenge)[1]!
      const authorization = Credential.serialize(
        Credential.from({ challenge, payload: { hash: 'tx-1' } }),
      )
      if (graced) vi.setSystemTime(Date.now() + 61_000)

      const paid = await handle(new Request(url, { headers: { Authorization: authorization } }))

      expect(paid.status).toBe(200)
      expect(issuer.broadcast).toHaveBeenCalledOnce()
      expect(other.broadcast).not.toHaveBeenCalled()
    },
  )

  test('behavior: a grouped route sends a Credential past a withheld offer without a grace', async () => {
    const strict = vi.fn()
    const { broadcast, method: lenient } = setup(() => 30_000)
    const withheld = Method.toServer(deposit, { broadcast: strict, canOffer: () => false })
    const route = { amount: '1', currency: 'usd', expires: Expires.minutes(1), recipient: 'addr-1' }
    const mppx = Mppx.create({
      methods: [withheld, lenient],
      realm: 'example.com',
      secretKey: 'credential-grace-secret-key-of-32-bytes',
    })
    const handle = mppx['deposit/charge'](route)
    const result = await handle(new Request(url))
    if (result.status !== 402) throw new Error('expected a Challenge')
    const [challenge, ...others] = Challenge.fromResponseList(result.challenge)
    expect(others).toHaveLength(0)
    const authorization = Credential.serialize(
      Credential.from({ challenge: challenge!, payload: { hash: 'tx-1' } }),
    )
    vi.setSystemTime(Date.now() + 61_000)

    const paid = await handle(new Request(url, { headers: { Authorization: authorization } }))

    expect(paid.status).toBe(200)
    expect(broadcast).toHaveBeenCalledOnce()
    expect(strict).not.toHaveBeenCalled()
  })

  test('behavior: an MCP route sends a Credential to the offer with a grace', async () => {
    const strict = vi.fn()
    const { broadcast, method: lenient } = setup(() => 30_000)
    const options = {
      amount: '1',
      currency: 'usd',
      expires: Expires.minutes(1),
      recipient: 'addr-1',
    }
    const withoutGrace = Method.toServer(deposit, { broadcast: strict })
    const mppx = Mppx.create({
      methods: [withoutGrace, lenient],
      realm: 'example.com',
      secretKey: 'credential-grace-secret-key-of-32-bytes',
      transport: Transport.mcp(),
    })
    const handle = mppx.compose([withoutGrace, options], [lenient, options])
    const call = (credential?: Credential.Credential) =>
      handle({
        id: 1,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          name: 'paid_tool',
          ...(credential && { _meta: { [Mcp.credentialMetaKey]: credential } }),
        },
      })
    const result = await call()
    if (result.status !== 402) throw new Error('expected a Challenge')
    const { challenges } = (result.challenge as { error: { data: Mcp.ErrorObject['data'] } }).error
      .data!
    const challenge = challenges[1] as Challenge.Challenge
    vi.setSystemTime(Date.now() + 61_000)

    const paid = await call(Credential.from({ challenge, payload: { hash: 'tx-1' } }))

    expect(paid.status).toBe(200)
    expect(broadcast).toHaveBeenCalledOnce()
    expect(strict).not.toHaveBeenCalled()
  })

  test('behavior: marks a Challenge built with Challenge.fromMethod', async () => {
    const { broadcast, method, mppx } = setup(() => 30_000)
    const parameters = {
      expires: Expires.minutes(1),
      meta: { order: '1' },
      realm: 'example.com',
      request: { amount: '1', currency: 'usd', recipient: 'addr-1' },
      secretKey: 'credential-grace-secret-key-of-32-bytes',
    } as const
    const present = (challenge: Challenge.Challenge) =>
      Credential.serialize(Credential.from({ challenge, payload: { hash: 'tx-1' } }))
    const marked = present(Challenge.fromMethod(method, parameters))
    expect(opaque(marked)).toEqual({ _mppx_expiry_grace: '2', order: '1' })
    const unmarked = present(Challenge.fromMethod(deposit, parameters))
    expect(opaque(unmarked)).toEqual({ order: '1' })
    vi.setSystemTime(Date.now() + 61_000)

    await mppx.broadcastCredential(marked)
    await expect(mppx.broadcastCredential(unmarked)).rejects.toMatchObject({ type: paymentExpired })
    expect(broadcast).toHaveBeenCalledOnce()
  })

  test('behavior: a method built from a configured one keeps none of its grace', async () => {
    const base = setup(() => 30_000)
    const credential = await base.pay()
    const { broadcast } = base
    const copy = Method.toServer(base.method, { broadcast })
    vi.setSystemTime(Date.now() + 61_000)

    await expect(Method.broadcastCredential([copy], credential)).rejects.toMatchObject({
      type: paymentExpired,
    })
    expect(broadcast).not.toHaveBeenCalled()
  })

  test('error: throws what credentialGrace throws', async () => {
    const { broadcast, handle, pay } = setup(() => {
      throw new Error('lookup failed')
    })
    const credential = await pay()
    vi.setSystemTime(Date.now() + 61_000)

    await expect(handle(credential)).rejects.toThrow('lookup failed')
    expect(broadcast).not.toHaveBeenCalled()
  })
})
