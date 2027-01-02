import { Methods } from 'mppx/tempo'
import { describe, expect, expectTypeOf, test } from 'vp/test'

const secondsPerDay = 86_400n

describe('charge', () => {
  test('has correct name and intent', () => {
    expect(Methods.charge.intent).toBe('charge')
    expect(Methods.charge.name).toBe('tempo')
  })

  test('types: intent is literal', () => {
    expectTypeOf(Methods.charge.intent).toEqualTypeOf<'charge'>()
  })

  test('types: name is literal', () => {
    expectTypeOf(Methods.charge.name).toEqualTypeOf<'tempo'>()
  })

  test('schema: validates valid request', () => {
    const result = Methods.charge.schema.request.safeParse({
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      expires: '2025-02-05T12:05:00Z',
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
    })
    expect(result.success).toBe(true)
  })

  test('schema: validates request with methodDetails', () => {
    const result = Methods.charge.schema.request.safeParse({
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      expires: '2025-02-05T12:05:00Z',
      chainId: 42431,
      feePayer: true,
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
    })
    expect(result.success).toBe(true)
  })

  test('schema: validates request with supportedModes', () => {
    const result = Methods.charge.schema.request.safeParse({
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      supportedModes: ['pull'],
    })
    expect(result.success).toBe(true)
    if (!result.success) return

    expect(result.data.methodDetails?.supportedModes).toEqual(['pull'])
  })

  test('schema: serializes the machine-token hint into methodDetails', () => {
    const currency = '0x20c0000000000000000000000000000000000001'
    const recipient = '0x1234567890abcdef1234567890abcdef12345678'
    const result = Methods.charge.schema.request.safeParse({
      machineTokenEnabled: true,
      amount: '1',
      currency,
      decimals: 6,
      recipient,
    })
    expect(result.success).toBe(true)
    if (!result.success) return

    expect(result.data).toMatchObject({
      currency,
      methodDetails: { machineTokenEnabled: true },
      recipient,
    })
  })

  test('schema: rejects empty supportedModes', () => {
    const result = Methods.charge.schema.request.safeParse({
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      supportedModes: [],
    })
    expect(result.success).toBe(false)
  })

  test('schema: validates request with splits', () => {
    const result = Methods.charge.schema.request.safeParse({
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      splits: [
        {
          amount: '0.25',
          recipient: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
        },
        {
          amount: '0.1',
          memo: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
          recipient: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        },
      ],
    })
    expect(result.success).toBe(true)
    if (!result.success) return

    expect(result.data.methodDetails?.splits).toEqual([
      {
        amount: '250000',
        recipient: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
      },
      {
        amount: '100000',
        memo: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
        recipient: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      },
    ])
  })

  test('schema: rejects empty splits', () => {
    const result = Methods.charge.schema.request.safeParse({
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      splits: [],
    })
    expect(result.success).toBe(false)
  })

  test('schema: rejects more than 10 splits', () => {
    const result = Methods.charge.schema.request.safeParse({
      amount: '11',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      splits: Array.from({ length: 11 }, (_, index) => ({
        amount: '0.1',
        recipient: `0x${(index + 1).toString(16).padStart(40, '0')}`,
      })),
    })
    expect(result.success).toBe(false)
  })

  test('schema: rejects split totals greater than or equal to amount', () => {
    const result = Methods.charge.schema.request.safeParse({
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      splits: [
        {
          amount: '0.5',
          recipient: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
        },
        {
          amount: '0.5',
          recipient: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        },
      ],
    })
    expect(result.success).toBe(false)
  })

  test('schema: rejects zero-amount with splits', () => {
    const result = Methods.charge.schema.request.safeParse({
      amount: '0',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      splits: [
        {
          amount: '0.1',
          recipient: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
        },
      ],
    })
    expect(result.success).toBe(false)
  })

  test('schema: accepts zero-amount without splits', () => {
    const result = Methods.charge.schema.request.safeParse({
      amount: '0',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
    })
    expect(result.success).toBe(true)
  })

  test('schema: rejects invalid request', () => {
    const result = Methods.charge.schema.request.safeParse({
      amount: '1',
    })
    expect(result.success).toBe(false)
  })

  test('schema: validates transaction payload', () => {
    const result = Methods.charge.schema.credential.payload.safeParse({
      signature: '0x76f90100000000000000000000000000000000000000000000000000000000000000000000',
      type: 'transaction',
    })
    expect(result.success).toBe(true)
  })

  test('schema: validates hash payload', () => {
    const result = Methods.charge.schema.credential.payload.safeParse({
      hash: '0x1a2b3c4d5e6f7890abcdef1234567890abcdef1234567890abcdef1234567890',
      type: 'hash',
    })
    expect(result.success).toBe(true)
  })

  test('schema: rejects invalid payload type', () => {
    const result = Methods.charge.schema.credential.payload.safeParse({
      signature: '0x...',
      type: 'keyAuthorization',
    })
    expect(result.success).toBe(false)
  })
})

describe('parseChargeTransfer', () => {
  const currency = '0x20c0000000000000000000000000000000000001'
  const recipient = '0x1111111111111111111111111111111111111111'
  const other = '0x2222222222222222222222222222222222222222'
  const request = { amount: '1000000', currency, recipient }

  test('returns a valid transfer with extra fields unchanged', () => {
    const value = {
      ...request,
      description: 'search',
      methodDetails: {
        chainId: 4217,
        feePayer: true,
        splits: [{ amount: '100', recipient: other }],
        supportedModes: ['pull'],
      },
    }
    expect(Methods.parseChargeTransfer(value)).toEqual(value)
  })

  test('the server builder output parses', () => {
    const built = Methods.charge.schema.request.parse({
      amount: '1.5',
      chainId: 4217,
      currency,
      decimals: 6,
      recipient,
      splits: [{ amount: '0.5', recipient: other }],
    })
    expect(Methods.parseChargeTransfer(built)).toEqual(built)
  })

  test('accepts leading zeros without changing the amount', () => {
    const amount = `${'0'.repeat(80)}1`
    expect(Methods.parseChargeTransfer({ ...request, amount }).amount).toBe(amount)
  })

  test.each([
    ['zero amount', { amount: '0' }],
    ['decimal amount', { amount: '1.5' }],
    ['amount over uint256', { amount: (1n << 256n).toString() }],
    ['oversized amount', { amount: '9'.repeat(10_000) }],
    ['bad currency', { currency: 'USD' }],
    ['missing recipient', { recipient: undefined }],
    ['bad chain ID', { methodDetails: { chainId: 1.5 } }],
    ['string fee payer', { methodDetails: { feePayer: 'true' } }],
    ['empty splits', { methodDetails: { splits: [] } }],
    ['zero split', { methodDetails: { splits: [{ amount: '0', recipient: other }] } }],
    [
      'splits reach the amount',
      { methodDetails: { splits: [{ amount: '1000000', recipient: other }] } },
    ],
  ])('rejects %s', (_, change) => {
    expect(() => Methods.parseChargeTransfer({ ...request, ...change })).toThrow(
      'Invalid Tempo charge transfer.',
    )
  })
})

describe('session', () => {
  test('has correct name and intent', () => {
    expect(Methods.session.intent).toBe('session')
    expect(Methods.session.name).toBe('tempo')
  })

  test('schema: rejects zero-amount request', () => {
    const result = Methods.session.schema.request.safeParse({
      amount: '0',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      escrowContract: '0x1234567890abcdef1234567890abcdef12345678',
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      unitType: 'token',
    })

    expect(result.success).toBe(false)
  })

  test('schema: encodes minVoucherDelta in base units', () => {
    const request = Methods.session.schema.request.parse({
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      escrowContract: '0x1234567890abcdef1234567890abcdef12345678',
      minVoucherDelta: '0.1',
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      unitType: 'token',
    })

    expect(request.amount).toBe('1000000')
    expect(request.methodDetails?.minVoucherDelta).toBe('100000')
  })

  test('schema: advertises a session fee token in method details', () => {
    const feeToken = '0x0000000000000000000000000000000000000005'
    const request = Methods.session.schema.request.parse({
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      feeToken,
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      unitType: 'token',
    })

    expect(request.methodDetails?.feeToken).toBe(feeToken)
  })

  test('schema: preserves precompile session snapshots in method details', () => {
    const sessionSnapshot = {
      acceptedCumulative: '2',
      channelId: `0x${'11'.repeat(32)}` as const,
      deposit: '5',
      descriptor: {
        authorizedSigner: '0x0000000000000000000000000000000000000006',
        expiringNonceHash: `0x${'22'.repeat(32)}` as const,
        operator: '0x0000000000000000000000000000000000000000',
        payee: '0x0000000000000000000000000000000000000002',
        payer: '0x0000000000000000000000000000000000000001',
        salt: `0x${'33'.repeat(32)}` as const,
        token: '0x0000000000000000000000000000000000000003',
      },
      requiredCumulative: '3',
      settled: '0',
      spent: '2',
      units: 2,
    }
    const request = Methods.session.schema.request.parse({
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      sessionSnapshot,
      unitType: 'token',
    })

    expect(request.methodDetails?.sessionSnapshot).toEqual(sessionSnapshot)
  })

  test('schema: advertises precompile session operator in method details', () => {
    const operator = '0x0000000000000000000000000000000000000006'
    const request = Methods.session.schema.request.parse({
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      operator,
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      unitType: 'token',
    })

    expect(request.methodDetails?.operator).toBe(operator)
  })
})

describe('subscription', () => {
  test('has correct name and intent', () => {
    expect(Methods.subscription.intent).toBe('subscription')
    expect(Methods.subscription.name).toBe('tempo')
  })

  test('schema: validates request and encodes amount in base units', () => {
    const request = Methods.subscription.schema.request.parse({
      accessKey: {
        accessKeyAddress: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
        keyType: 'secp256k1',
      },
      amount: '10',
      chainId: 4217,
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      periodCount: '1',
      periodUnit: 'day',
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      subscriptionExpires: '2026-01-01T00:00:00Z',
    })

    expect(request.amount).toBe('10000000')
    expect(request.methodDetails?.chainId).toBe(4217)
    expect(request.methodDetails?.accessKey).toEqual({
      accessKeyAddress: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
      keyType: 'secp256k1',
    })
    expect('accessKey' in request).toBe(false)
  })

  test('schema: accepts subscriptionExpires as a Date', () => {
    const request = Methods.subscription.schema.request.parse({
      amount: '10',
      chainId: 4217,
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      periodCount: '1',
      periodUnit: 'day',
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      subscriptionExpires: new Date('2026-01-01T00:00:00Z'),
    })

    expect(request.subscriptionExpires).toBe('2026-01-01T00:00:00.000Z')
  })

  test.each([
    { input: 1, expected: '1', desc: 'number' },
    { input: 1n, expected: '1', desc: 'bigint' },
  ])('schema: accepts periodCount as $desc', ({ input, expected }) => {
    const request = Methods.subscription.schema.request.parse({
      amount: '10',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      periodCount: input,
      periodUnit: 'day',
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      subscriptionExpires: '2026-01-01T00:00:00Z',
    })

    expect(request.periodCount).toBe(expected)
  })

  test('schema: rejects non-numeric periodCount', () => {
    const result = Methods.subscription.schema.request.safeParse({
      amount: '10',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      periodCount: 'month',
      periodUnit: 'day',
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      subscriptionExpires: '2026-01-01T00:00:00Z',
    })

    expect(result.success).toBe(false)
  })

  test('schema: rejects unsafe number periodCount', () => {
    const result = Methods.subscription.schema.request.safeParse({
      amount: '10',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      periodCount: Number.MAX_SAFE_INTEGER + 1,
      periodUnit: 'day',
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      subscriptionExpires: '2026-01-01T00:00:00Z',
    })

    expect(result.success).toBe(false)
  })

  test('schema: rejects calendar-month periods that Tempo cannot represent exactly', () => {
    const result = Methods.subscription.schema.request.safeParse({
      amount: '10',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      periodCount: '1',
      periodUnit: 'month',
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      subscriptionExpires: '2026-01-01T00:00:00Z',
    })

    expect(result.success).toBe(false)
  })

  test('schema: rejects periods whose mapped seconds exceed uint64', () => {
    const result = Methods.subscription.schema.request.safeParse({
      amount: '10',
      currency: '0x20c0000000000000000000000000000000000001',
      decimals: 6,
      periodCount: String((1n << 64n) / secondsPerDay + 1n),
      periodUnit: 'day',
      recipient: '0x1234567890abcdef1234567890abcdef12345678',
      subscriptionExpires: '2026-01-01T00:00:00Z',
    })

    expect(result.success).toBe(false)
  })

  test('schema: validates key authorization payload', () => {
    const result = Methods.subscription.schema.credential.payload.safeParse({
      signature: '0x1234',
      type: 'keyAuthorization',
    })

    expect(result.success).toBe(true)
  })
})
