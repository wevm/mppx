import { defineToken, ousd, tokens as tokenSets } from 'viem/tokens'
import { afterEach, describe, expect, test, vi } from 'vp/test'

import { resolve } from './currencies.js'
import { tokens } from './defaults.js'

describe('resolve', () => {
  test.each([
    { parameters: {}, expected: [tokens.ousd, tokens.usdc], chain: 4217 },
    { parameters: { testnet: true }, expected: [tokens.ousd, tokens.pathUsd], chain: 42431 },
    { parameters: { chainId: 42431 }, expected: [tokens.ousd, tokens.pathUsd], chain: 42431 },
    {
      parameters: { chainId: 4217, testnet: true },
      expected: [tokens.ousd, tokens.usdc],
      chain: 4217,
    },
    { parameters: { chainId: 31337 }, expected: [tokens.pathUsd], chain: 31337 },
    {
      parameters: { currencies: [tokens.usdc, tokens.ousd] },
      expected: [tokens.usdc, tokens.ousd],
      chain: 4217,
    },
    {
      parameters: { testnet: true, currencies: [tokens.pathUsd] },
      expected: [tokens.pathUsd],
      chain: 42431,
    },
    { parameters: { currencies: [ousd] }, expected: [tokens.ousd], chain: 4217 },
  ])('resolves $parameters', ({ parameters, expected, chain }) => {
    expect(resolve(parameters)).toEqual(
      expected.map((currency) => ({ currency, decimals: 6, chainId: chain })),
    )
  })

  test('resolves viem tokens resolved to the configured chain, and skips other chains', () => {
    expect(resolve({ testnet: true, currencies: [ousd(42431), ousd(4217)] })).toEqual([
      { currency: tokens.ousd, decimals: 6, chainId: 42431 },
    ])
  })

  test('resolves OUSD on Moderato from its chain-indexed definition', () => {
    expect(resolve({ testnet: true, currencies: [ousd] })).toEqual([
      { currency: tokens.ousd, decimals: 6, chainId: 42431 },
    ])
  })

  test('deduplicates addresses across strings and definitions, preserving first occurrence', () => {
    expect(
      resolve({
        currencies: [
          tokens.usdc,
          ousd,
          tokens.ousd.toLowerCase() as `0x${string}`,
          tokens.usdc.toLowerCase() as `0x${string}`,
        ],
      }),
    ).toEqual(resolve({ currencies: [tokens.usdc, tokens.ousd] }))
  })

  test('resolves maintained viem sets by chain and denomination', () => {
    const expected = tokenSets.tempo.filter(
      (token) => token.currency === 'USD' && 4217 in token.addresses,
    )
    expect(resolve({ currencies: tokenSets.tempo })).toEqual(
      expected.map((token) => ({
        currency: (token.addresses as Record<number, string>)[4217],
        decimals: token.decimals,
        chainId: 4217,
      })),
    )
  })

  test('skips unsupported chains and non-USD or missing denominations', () => {
    expect(
      resolve({
        currencies: [
          defineToken({ addresses: { 1: tokens.usdc }, currency: 'USD', decimals: 6 }),
          defineToken({ addresses: { 4217: tokens.usdc }, currency: 'EUR', decimals: 6 }),
          defineToken({ addresses: { 4217: tokens.usdc }, decimals: 6 }),
          ousd,
        ],
      }),
    ).toEqual(resolve({ currencies: [ousd] }))
  })

  test('uses token metadata decimals and explicit address decimals', () => {
    expect(resolve({ currencies: [tokens.ousd], decimals: 8 })[0].decimals).toBe(8)
    expect(
      resolve({
        currencies: [
          defineToken({ addresses: { 4217: tokens.ousd }, currency: 'USD', decimals: 8 }),
        ],
      })[0].decimals,
    ).toBe(8)
    expect(resolve({ currencies: [ousd], decimals: 6 })[0].decimals).toBe(6)
  })

  test('skips tokens on other chains before comparing their decimals', () => {
    expect(
      resolve({
        currencies: [
          ousd,
          defineToken({ addresses: { 1: tokens.usdc }, currency: 'USD', decimals: 18 }),
        ],
        decimals: 6,
      }),
    ).toEqual([{ currency: tokens.ousd, decimals: 6, chainId: 4217 }])
  })

  test.each([
    { parameters: { currencies: [] }, message: 'No accepted USD currencies' },
    {
      parameters: { currencies: [ousd], chainId: 31337 },
      message: 'No accepted USD currencies for chain 31337',
    },
    {
      parameters: { currencies: ['invalid' as `0x${string}`] },
      message: 'Invalid Tempo currency address',
    },
    {
      parameters: { currencies: [ousd], decimals: 18 },
      message: 'must match each token definition',
    },
    ...[-1, 1.5, 256, NaN].map((decimals) => ({
      parameters: { currencies: [tokens.ousd], decimals },
      message: 'Token decimals must be an integer',
    })),
  ])('rejects $parameters', ({ parameters, message }) => {
    expect(() => resolve(parameters)).toThrow(message)
  })
})

describe('OUSD warning', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
  })

  /** Loads a fresh module, since the warning is logged once per process. */
  async function setup() {
    vi.resetModules()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    return { resolve: (await import('./currencies.js')).resolve, warn }
  }

  test('warns once when an explicit mainnet list leaves out OUSD', async () => {
    const { resolve, warn } = await setup()
    expect(resolve({ currencies: [tokens.usdc] }).map((offer) => offer.currency)).toEqual([
      tokens.usdc,
    ])
    resolve({ currencies: [tokens.usdc, tokens.pathUsd] })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('leaves out OUSD')
  })

  test.each([
    { name: 'defaults', parameters: {} },
    { name: 'OUSD listed by token', parameters: { currencies: [tokens.usdc, ousd] } },
    {
      name: 'OUSD listed by lowercase address',
      parameters: { currencies: [tokens.ousd.toLowerCase() as `0x${string}`] },
    },
    { name: 'testnet', parameters: { testnet: true, currencies: [tokens.pathUsd] } },
    { name: 'another chain', parameters: { chainId: 31337, currencies: [tokens.pathUsd] } },
  ])('does not warn for $name', async ({ parameters }) => {
    const { resolve, warn } = await setup()
    resolve(parameters)
    expect(warn).not.toHaveBeenCalled()
  })
})
