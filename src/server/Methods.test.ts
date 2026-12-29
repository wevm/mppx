import { evm, stripe, tempo } from 'mppx/server'
import { Methods as StripeMethods } from 'mppx/stripe'
import { describe, expect, test, vi } from 'vp/test'
import { accounts } from '~test/tempo/viem.js'

import * as Store from '../Store.js'

const recipient = '0x0000000000000000000000000000000000000001'

describe('Tempo machine token', () => {
  test('applies the global option only to charge', () => {
    const [direct] = tempo.charge({ store: Store.memory(), machineTokenEnabled: true })
    const [globalCharge, globalSession] = tempo({
      store: Store.memory(),
      machineTokenEnabled: true,
    })

    expect((direct.defaults as { machineTokenEnabled?: boolean }).machineTokenEnabled).toBe(true)
    expect((globalCharge.defaults as { machineTokenEnabled?: boolean }).machineTokenEnabled).toBe(
      true,
    )
    expect(globalSession.defaults).not.toHaveProperty('machineTokenEnabled')
  })

  test('rejects MACH as a direct charge currency', async () => {
    const [method] = tempo.charge({
      store: Store.memory(),
      getClient: () => ({ chain: { id: 42431 } }) as never,
    })

    await expect(
      method.request!({
        request: {
          amount: '1',
          chainId: 42431,
          currency: '0x20c000000000000000000000f37de3740ADec032',
          decimals: 6,
        },
      }),
    ).rejects.toThrow(
      'MACH cannot be advertised as a charge currency. Advertise the settlement currency with `machineTokenEnabled: true`.',
    )
  })
})

describe('composable method hooks', () => {
  test('all server method constructors forward canOffer', () => {
    const canOffer = vi.fn(() => true)
    const methods = [
      tempo.charge({ store: Store.memory(), canOffer }),
      tempo.session({ store: Store.memory(), account: accounts[0], canOffer }),
      tempo.subscription({
        store: Store.memory(),
        account: accounts[0],
        canOffer,
        resolve: async () => null,
      }),
      evm.charge({
        canOffer,
        currency: evm.assets.base.USDC,
        recipient,
        settle: async () => ({ reference: '0x01' }),
      }),
    ]

    for (const method of methods.flat()) expect(method.canOffer).toBe(canOffer)
  })

  test('Tempo common constructor forwards canOffer to every intent', () => {
    const canOffer = vi.fn(() => true)
    const methods = tempo({ store: Store.memory(), account: accounts[0], canOffer })

    expect(tempo.common).toBe(tempo)
    expect(methods).toHaveLength(4)
    for (const method of methods.flat()) expect(method.canOffer).toBe(canOffer)
  })

  test('provider convenience constructors preserve canOffer', async () => {
    const evmCanOffer = vi.fn(() => true)
    const [evmCharge] = evm({
      canOffer: evmCanOffer,
      currencies: [evm.assets.base.USDC],
      recipient,
      settle: async () => ({ reference: '0x01' }),
    })
    expect(evmCharge.canOffer).toBe(evmCanOffer)

    const stripeCanOffer = vi.fn(() => true)
    const stripeCharge = stripe.spt({
      store: Store.memory(),
      canOffer: stripeCanOffer,
      client: {} as never,
      networkId: 'internal',
      paymentMethodTypes: ['card'],
    })
    const request = StripeMethods.charge.schema.request.parse({
      amount: '1',
      currency: 'usd',
      decimals: 2,
      networkId: 'internal',
      paymentMethodTypes: ['card'],
    })

    await expect(
      stripeCharge.canOffer?.({ input: new Request('https://example.com'), request }),
    ).resolves.toBe(true)
    expect(stripeCanOffer).toHaveBeenCalledOnce()
  })
})
