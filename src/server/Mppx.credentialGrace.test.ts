import { Challenge, Credential, Errors, Mcp, Method, PaymentRequest, Receipt, z } from 'mppx'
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

function setup(credentialGraceMs?: number) {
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
    credentialGraceMs,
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

describe('credentialGraceMs', () => {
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
    const { broadcast, handle, pay, validate } = setup(30_000)
    const credential = await pay()
    expect(opaque(credential)).toMatchObject({
      _mppx_expiry_grace: 'ms=30000',
    })
    vi.setSystemTime(Date.now() + 89_000)

    expect((await handle(credential)).status).toBe(200)
    expect(validate).toHaveBeenCalledOnce()
    expect(broadcast).toHaveBeenCalledOnce()
  })

  test('behavior: rejects a Credential once the grace ends', async () => {
    const { broadcast, handle, pay } = setup(30_000)
    const credential = await pay()
    vi.setSystemTime(Date.now() + 90_000)

    expect(await problem(await handle(credential))).toBe(paymentExpired)
    expect(broadcast).not.toHaveBeenCalled()
  })

  test('behavior: 0 gives no grace', async () => {
    const { broadcast, handle, pay } = setup(0)
    const credential = await pay()
    expect(opaque(credential)).not.toHaveProperty('_mppx_expiry_grace')
    vi.setSystemTime(Date.now() + 60_001)

    expect(await problem(await handle(credential))).toBe(paymentExpired)
    expect(broadcast).not.toHaveBeenCalled()
  })

  test.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('error: rejects %s', (graceMs) => {
    expect(() => setup(graceMs)).toThrow(
      'deposit/charge: credentialGraceMs must be a non-negative integer.',
    )
  })

  test.each([
    { name: 'a longer one does not extend it', issued: 30_000, now: 90_000, last: 89_999 },
    { name: 'a shorter one shortens it', issued: 90_000, now: 30_000, last: 89_999 },
  ])(
    'behavior: keeps an issued grace when the option changes: $name',
    async ({ issued, now, last }) => {
      const credential = await setup(issued).pay()
      const { broadcast, handle } = setup(now)
      const start = Date.now()

      vi.setSystemTime(start + last)
      expect((await handle(credential)).status).toBe(200)
      vi.setSystemTime(start + last + 1)
      expect(await problem(await handle(credential))).toBe(paymentExpired)
      expect(broadcast).toHaveBeenCalledOnce()
    },
  )

  test('behavior: records kept until redeemableUntil outlast the grace of every server', async () => {
    const used = new Map<string, number>()
    let validating: Promise<void> | undefined
    /** Servers that share a secret key and a record of used payments, but not their grace. */
    const server = (credentialGraceMs: number) => {
      const redeemed = vi.fn()
      const method = Method.toServer(deposit, {
        async broadcast({ credential }) {
          const { hash } = credential.payload
          const until = Method.redeemableUntil(credential.challenge)
          if (until <= Date.now())
            throw new Errors.PaymentExpiredError({ expires: credential.challenge.expires! })
          if ((used.get(hash) ?? 0) > Date.now()) throw new Errors.CredentialReplayedError()
          used.set(hash, until)
          redeemed()
          return Receipt.from({
            method: 'deposit',
            reference: hash,
            status: 'success',
            timestamp: new Date().toISOString(),
          })
        },
        credentialGraceMs,
        async validate({ credential }) {
          await validating
          return {
            challenge: credential.challenge,
            credential,
            details: {},
            intent: 'charge',
            method: 'deposit',
            request: credential.challenge.request,
          }
        },
      })
      return { method, redeemed }
    }
    const [short, long] = [server(30_000), server(90_000)]
    const start = Date.now()
    const challenge = Challenge.fromMethod(long.method, {
      expires: Expires.minutes(1),
      realm: 'example.com',
      request: { amount: '1', currency: 'usd', recipient: 'addr-1' },
      secretKey: 'credential-grace-secret-key-of-32-bytes',
    })
    expect(Method.redeemableUntil(challenge)).toBe(start + 150_000)
    const credential = Credential.from({ challenge, payload: { hash: 'tx-1' } })

    vi.setSystemTime(start + 59_000)
    await Method.broadcastCredential([short.method], credential)
    for (const elapsed of [91_000, 149_999]) {
      vi.setSystemTime(start + elapsed)
      await expect(Method.broadcastCredential([long.method], credential)).rejects.toBeInstanceOf(
        Errors.CredentialReplayedError,
      )
    }
    // A request accepted in time, whose validation outlasts the record.
    let finish = () => {}
    validating = new Promise((resolve) => (finish = resolve))
    const late = Method.broadcastCredential([long.method], credential)
    vi.setSystemTime(start + 150_000)
    finish()
    await expect(late).rejects.toMatchObject({ type: paymentExpired })

    await expect(Method.broadcastCredential([long.method], credential)).rejects.toMatchObject({
      type: paymentExpired,
    })
    expect(short.redeemed).toHaveBeenCalledOnce()
    expect(long.redeemed).not.toHaveBeenCalled()
  })

  test('behavior: gives no grace to a Challenge issued without the option', async () => {
    const credential = await setup().pay()
    const { broadcast, handle } = setup(30_000)
    vi.setSystemTime(Date.now() + 61_000)

    expect(await problem(await handle(credential))).toBe(paymentExpired)

    // Adding the mark to the Challenge breaks its HMAC.
    const { challenge, payload } = Credential.deserialize(credential)
    const marked = {
      ...challenge,
      opaque: PaymentRequest.serialize({ ...opaque(credential), _mppx_expiry_grace: 'ms=30000' }),
    }
    const forged = Credential.serialize(Credential.from({ challenge: marked, payload }))
    expect(await problem(await handle(forged))).toBe(
      'https://paymentauth.org/problems/invalid-challenge',
    )
    expect(broadcast).not.toHaveBeenCalled()
  })

  test('behavior: applies to standalone validation and broadcast', async () => {
    const { broadcast, method, mppx, pay, validate } = setup(30_000)
    const credential = await pay()
    vi.setSystemTime(Date.now() + 61_000)

    await mppx.validateCredential(credential)
    await mppx.broadcastCredential(credential)
    await Method.validateCredential([method], credential)
    await Method.broadcastCredential([method], credential)

    expect(broadcast).toHaveBeenCalledTimes(2)
    expect(validate).toHaveBeenCalledTimes(4)
  })

  test.each([
    { issuerMs: 0, otherMs: 30_000 },
    { issuerMs: 30_000, otherMs: 0 },
    { issuerMs: 90_000, otherMs: 30_000 },
    { issuerMs: 30_000, otherMs: 90_000 },
  ])(
    'behavior: a composed Credential goes to the offer that issued it ($issuerMs before $otherMs)',
    async ({ issuerMs, otherMs }) => {
      const offer = (credentialGraceMs: number) => {
        const broadcast = vi.fn(async () =>
          Receipt.from({
            method: 'deposit',
            reference: 'tx-1',
            status: 'success',
            timestamp: new Date().toISOString(),
          }),
        )
        return { broadcast, method: Method.toServer(deposit, { broadcast, credentialGraceMs }) }
      }
      const [issuer, other] = [offer(issuerMs), offer(otherMs)]
      const mppx = Mppx.create({
        methods: [other.method, issuer.method],
        realm: 'example.com',
        secretKey: 'credential-grace-secret-key-of-32-bytes',
      })
      const options = {
        amount: '1',
        currency: 'usd',
        expires: Expires.minutes(1),
        recipient: 'addr-1',
      }
      const handle = mppx.compose([other.method, options], [issuer.method, options])
      const result = await handle(new Request(url))
      if (result.status !== 402) throw new Error('expected a Challenge')
      const challenge = Challenge.fromResponseList(result.challenge)[1]!
      const authorization = Credential.serialize(
        Credential.from({ challenge, payload: { hash: 'tx-1' } }),
      )
      vi.setSystemTime(Date.now() + 60_000 + issuerMs - 1)

      const paid = await handle(new Request(url, { headers: { Authorization: authorization } }))

      expect(paid.status).toBe(200)
      expect(issuer.broadcast).toHaveBeenCalledOnce()
      expect(other.broadcast).not.toHaveBeenCalled()
    },
  )

  test.each(['http', 'mcp'] as const)(
    'behavior: offers whose request hook adds a field are told apart by their grace (%s)',
    async (transport) => {
      const order = Method.from({
        ...deposit,
        schema: {
          ...deposit.schema,
          request: z.object({
            amount: z.string(),
            currency: z.string(),
            externalId: z.optional(z.string()),
            recipient: z.string(),
          }),
        },
      })
      const offer = (credentialGraceMs: number) => {
        const broadcast = vi.fn(async () =>
          Receipt.from({
            method: 'deposit',
            reference: 'tx-1',
            status: 'success',
            timestamp: new Date().toISOString(),
          }),
        )
        const method = Method.toServer(order, {
          broadcast,
          credentialGraceMs,
          request: ({ request }) => ({ ...request, externalId: 'order-1' }),
        })
        return { broadcast, method }
      }
      const [strict, issuer] = [offer(0), offer(30_000)]
      const request = { amount: '1', currency: 'usd', recipient: 'addr-1' }
      const options = { ...request, expires: Expires.minutes(1) }
      const config = {
        methods: [strict.method, issuer.method],
        realm: 'example.com',
        secretKey: 'credential-grace-secret-key-of-32-bytes',
      } as const
      const challenge = Challenge.fromMethod(issuer.method, {
        expires: options.expires,
        realm: config.realm,
        request: { ...request, externalId: 'order-1' },
        secretKey: config.secretKey,
      })
      const credential = Credential.from({ challenge, payload: { hash: 'tx-1' } })
      vi.setSystemTime(Date.now() + 61_000)

      const paid =
        transport === 'http'
          ? await Mppx.create(config).compose(
              [strict.method, options],
              [issuer.method, options],
            )(new Request(url, { headers: { Authorization: Credential.serialize(credential) } }))
          : await Mppx.create({ ...config, transport: Transport.mcp() }).compose(
              [strict.method, options],
              [issuer.method, options],
            )({
              id: 1,
              jsonrpc: '2.0',
              method: 'tools/call',
              params: { _meta: { [Mcp.credentialMetaKey]: credential }, name: 'paid_tool' },
            })

      expect(paid.status).toBe(200)
      expect(issuer.broadcast).toHaveBeenCalledOnce()
      expect(strict.broadcast).not.toHaveBeenCalled()
    },
  )

  test.each(['http', 'mcp'] as const)(
    'behavior: after the option changes, the offer with the longest grace gets the Credential (%s)',
    async (transport) => {
      const { method: before } = setup(60_000)
      const { broadcast: short, method: first } = setup(10_000)
      const { broadcast: long, method: second } = setup(50_000)
      const options = {
        amount: '1',
        currency: 'usd',
        expires: Expires.minutes(1),
        recipient: 'addr-1',
      }
      const config = {
        methods: [first, second],
        realm: 'example.com',
        secretKey: 'credential-grace-secret-key-of-32-bytes',
      } as const
      const { expires, ...request } = options
      const challenge = Challenge.fromMethod(before, { ...config, expires, request })
      const credential = Credential.from({ challenge, payload: { hash: 'tx-1' } })
      vi.setSystemTime(Date.now() + 80_000)

      const paid =
        transport === 'http'
          ? await Mppx.create(config).compose(
              [first, options],
              [second, options],
            )(new Request(url, { headers: { Authorization: Credential.serialize(credential) } }))
          : await Mppx.create({ ...config, transport: Transport.mcp() }).compose(
              [first, options],
              [second, options],
            )({
              id: 1,
              jsonrpc: '2.0',
              method: 'tools/call',
              params: { _meta: { [Mcp.credentialMetaKey]: credential }, name: 'paid_tool' },
            })

      expect(paid.status).toBe(200)
      expect(long).toHaveBeenCalledOnce()
      expect(short).not.toHaveBeenCalled()
    },
  )

  test('behavior: a grouped route sends a Credential past a withheld offer without a grace', async () => {
    const strict = vi.fn()
    const { broadcast, method: lenient } = setup(30_000)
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
    const { broadcast, method: lenient } = setup(30_000)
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
    const { broadcast, method, mppx } = setup(30_000)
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
    expect(opaque(marked)).toEqual({ _mppx_expiry_grace: 'ms=30000', order: '1' })
    const unmarked = present(Challenge.fromMethod(deposit, parameters))
    expect(opaque(unmarked)).toEqual({ order: '1' })
    vi.setSystemTime(Date.now() + 61_000)

    await mppx.broadcastCredential(marked)
    await expect(mppx.broadcastCredential(unmarked)).rejects.toMatchObject({ type: paymentExpired })
    expect(broadcast).toHaveBeenCalledOnce()
  })

  test('behavior: a method built from a configured one keeps none of its grace', async () => {
    const base = setup(30_000)
    const credential = await base.pay()
    const { broadcast } = base
    const copy = Method.toServer(base.method, { broadcast })
    vi.setSystemTime(Date.now() + 61_000)

    await expect(Method.broadcastCredential([copy], credential)).rejects.toMatchObject({
      type: paymentExpired,
    })
    expect(broadcast).not.toHaveBeenCalled()
  })
})
