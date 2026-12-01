import type { Account } from 'viem'
import { createClient, custom, http as viem_http } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { estimateFeesPerGas } from 'viem/actions'
import { Actions, Addresses } from 'viem/tempo'
import { describe, expect, test } from 'vp/test'
import { tempoNetwork } from '~test/config.js'
import {
  accounts,
  asset,
  chain,
  client as testClient,
  createTokenWithoutFeeLiquidity,
  fundAccount,
  http,
} from '~test/tempo/viem.js'

import { maxFee, resolveFeeToken, resolvePayerFeeToken } from './fee-token.js'

const isLocalnet = tempoNetwork === 'localnet'

function clientFor(account: Account) {
  return createClient({
    account,
    chain,
    transport: http(),
  })
}

function expectAddress(actual: string | undefined, expected: string) {
  expect(actual?.toLowerCase()).toBe(expected.toLowerCase())
}

/** Returns a gas limit whose maximum fee is about `fee` token units at the current gas price. */
async function gasForFee(fee: bigint) {
  const { maxFeePerGas } = await estimateFeesPerGas(testClient)
  return (fee * 1_000_000_000_000n) / maxFeePerGas
}

async function transfer(parameters: { amount: bigint; to: Account['address']; token: string }) {
  await Actions.token.transferSync(testClient, {
    account: accounts[0],
    amount: parameters.amount,
    chain,
    to: parameters.to,
    token: parameters.token as never,
  })
}

/** Adds `amount` of pathUSD liquidity to the fee AMM pool that converts `token` into pathUSD. */
async function addFeeLiquidity(parameters: { amount: bigint; token: Account['address'] }) {
  await Actions.amm.mintSync(testClient, {
    account: accounts[0],
    chain,
    to: accounts[0].address,
    userTokenAddress: parameters.token,
    validatorTokenAddress: Addresses.pathUsd,
    validatorTokenAmount: parameters.amount,
  } as never)
}

function testAccount() {
  return privateKeyToAccount(generatePrivateKey())
}

describe.runIf(isLocalnet)('resolveFeeToken', () => {
  test('uses the funded account fee preference first', async () => {
    const account = testAccount()
    const client = clientFor(account)
    await fundAccount({ address: account.address, token: asset })
    await Actions.fee.setUserTokenSync(client, {
      feeToken: asset,
      token: asset,
    } as never)

    const feeToken = await resolveFeeToken({
      account: account.address,
      candidateTokens: [Addresses.pathUsd],
      client,
    })

    expectAddress(feeToken, asset)
  })

  test('falls through to the first funded candidate token', async () => {
    const account = testAccount()
    const client = clientFor(account)
    await fundAccount({ address: account.address, token: asset })

    const feeToken = await resolveFeeToken({
      account: account.address,
      candidateTokens: [Addresses.pathUsd, asset],
      client,
    })

    expectAddress(feeToken, asset)
  })

  test('falls through from an unfunded account fee preference', async () => {
    const account = testAccount()
    const client = clientFor(account)
    await fundAccount({ address: account.address, token: asset })
    await Actions.fee.setUserTokenSync(client, {
      feeToken: asset,
      token: Addresses.pathUsd,
    } as never)

    const feeToken = await resolveFeeToken({
      account: account.address,
      candidateTokens: [asset],
      client,
    })

    expectAddress(feeToken, asset)
  })

  test('prioritizes funded allowed candidates', async () => {
    const account = testAccount()
    const client = clientFor(account)
    await fundAccount({ address: account.address, token: asset })
    await fundAccount({ address: account.address, token: Addresses.pathUsd })
    await Actions.fee.setUserTokenSync(client, {
      feeToken: asset,
      token: asset,
    } as never)

    const feeToken = await resolveFeeToken({
      account: account.address,
      allowedTokens: [Addresses.pathUsd, asset],
      candidateTokens: [Addresses.pathUsd, asset],
      client,
      prioritizeCandidates: true,
    })

    expectAddress(feeToken, Addresses.pathUsd)
  })

  test('falls through prioritized candidates when pathUSD is unfunded', async () => {
    const account = testAccount()
    const client = clientFor(account)
    await fundAccount({ address: account.address, token: asset })

    const feeToken = await resolveFeeToken({
      account: account.address,
      allowedTokens: [Addresses.pathUsd, asset],
      candidateTokens: [Addresses.pathUsd, asset],
      client,
      prioritizeCandidates: true,
    })

    expectAddress(feeToken, asset)
  })

  test('uses a funded chain fee token when configured', async () => {
    const account = testAccount()
    const client = createClient({
      account,
      chain: { ...chain, feeToken: asset },
      transport: http(),
    })
    await fundAccount({ address: account.address, token: asset })

    const feeToken = await resolveFeeToken({
      account: account.address,
      candidateTokens: [Addresses.pathUsd],
      client,
    })

    expectAddress(feeToken, asset)
  })

  test('falls through from an unfunded chain fee token', async () => {
    const account = testAccount()
    const client = createClient({
      account,
      chain: { ...chain, feeToken: Addresses.pathUsd },
      transport: http(),
    })
    await fundAccount({ address: account.address, token: asset })

    const feeToken = await resolveFeeToken({
      account: account.address,
      candidateTokens: [asset],
      client,
    })

    expectAddress(feeToken, asset)
  })

  test('falls back to the first known token when none are funded', async () => {
    const account = testAccount()
    const client = clientFor(account)

    const feeToken = await resolveFeeToken({
      account: account.address,
      candidateTokens: [asset, Addresses.pathUsd],
      client,
    })

    expectAddress(feeToken, asset)
  })
})

describe.runIf(isLocalnet)('resolvePayerFeeToken', () => {
  test('uses a payment currency that can pay fees', async () => {
    const account = testAccount()
    const client = clientFor(account)
    await fundAccount({ address: account.address, token: asset })

    const feeToken = await resolvePayerFeeToken({
      account: account.address,
      chainId: chain.id,
      client,
      currency: asset,
    })

    expectAddress(feeToken, asset)
  })

  test('uses a stablecoin that can pay fees when the payment currency cannot', async () => {
    const account = testAccount()
    const client = clientFor(account)
    const currency = await createTokenWithoutFeeLiquidity({ to: account.address })
    await fundAccount({ address: account.address, token: Addresses.pathUsd })

    const feeToken = await resolvePayerFeeToken({
      account: account.address,
      chainId: chain.id,
      client,
      currency,
    })

    expectAddress(feeToken, Addresses.pathUsd)
  })

  test('skips a token whose balance does not cover the fee', async () => {
    const account = testAccount()
    const client = clientFor(account)
    await transfer({ amount: 1n, to: account.address, token: asset })
    await fundAccount({ address: account.address, token: Addresses.pathUsd })

    const feeToken = await resolvePayerFeeToken({
      account: account.address,
      chainId: chain.id,
      client,
      currency: asset,
    })

    expectAddress(feeToken, Addresses.pathUsd)
  })

  test('skips a payment currency whose balance covers the amount but not the fee on top', async () => {
    const account = testAccount()
    const client = clientFor(account)
    const amount = 1_000_000n
    await transfer({ amount, to: account.address, token: asset })
    await fundAccount({ address: account.address, token: Addresses.pathUsd })

    const feeToken = await resolvePayerFeeToken({
      account: account.address,
      chainId: chain.id,
      client,
      currency: asset,
      debits: [{ amount, token: asset }],
    })

    expectAddress(feeToken, Addresses.pathUsd)
  })

  test('skips a token whose balance goes to a swap the transaction makes', async () => {
    const account = testAccount()
    const client = clientFor(account)
    const currency = await createTokenWithoutFeeLiquidity({ to: account.address })
    const balance = 1_000_000n
    await transfer({ amount: balance, to: account.address, token: Addresses.pathUsd })

    const feeToken = await resolvePayerFeeToken({
      account: account.address,
      chainId: chain.id,
      client,
      currency,
      debits: [{ amount: balance, token: Addresses.pathUsd }],
    })

    expect(feeToken).toBeUndefined()
  })

  test('skips a token whose fee pool holds less than the fee', async () => {
    const account = testAccount()
    const client = clientFor(account)
    const currency = await createTokenWithoutFeeLiquidity({ to: account.address })
    const reserve = 100_000n
    await addFeeLiquidity({ amount: reserve, token: currency })
    await fundAccount({ address: account.address, token: Addresses.pathUsd })

    const feeToken = await resolvePayerFeeToken({
      account: account.address,
      chainId: chain.id,
      client,
      currency,
      gas: await gasForFee(reserve * 10n),
    })

    expectAddress(feeToken, Addresses.pathUsd)
  })

  test('uses a token whose fee pool covers the fee', async () => {
    const account = testAccount()
    const client = clientFor(account)
    const currency = await createTokenWithoutFeeLiquidity({ to: account.address })
    const reserve = 100_000n
    await addFeeLiquidity({ amount: reserve, token: currency })
    await fundAccount({ address: account.address, token: Addresses.pathUsd })

    const feeToken = await resolvePayerFeeToken({
      account: account.address,
      chainId: chain.id,
      client,
      currency,
      gas: await gasForFee(reserve / 10n),
    })

    expectAddress(feeToken, currency)
  })

  test('leaves the fee token to the chain when the fee preference cannot be read', async () => {
    const account = testAccount()
    await fundAccount({ address: account.address, token: asset })
    const transport = http()({ chain })
    const client = createClient({
      account,
      chain,
      transport: custom({
        async request(request: { method: string; params?: unknown }) {
          const [call] = (request.params ?? []) as [{ to?: string } | undefined]
          if (
            request.method === 'eth_call' &&
            call?.to?.toLowerCase() === Addresses.feeManager.toLowerCase()
          )
            throw new Error('fee manager unavailable')
          return transport.request(request as never)
        },
      }),
    })

    const feeToken = await resolvePayerFeeToken({
      account: account.address,
      chainId: chain.id,
      client,
      currency: asset,
    })

    expect(feeToken).toBeUndefined()
  })

  test('leaves the fee token to the chain when the preferred token balance cannot be read', async () => {
    const account = testAccount()
    await fundAccount({ address: account.address, token: asset })
    await fundAccount({ address: account.address, token: Addresses.pathUsd })
    await Actions.fee.setUserTokenSync(clientFor(account), {
      feeToken: asset,
      token: asset,
    } as never)
    const transport = http()({ chain })
    const client = createClient({
      account,
      chain,
      transport: custom({
        async request(request: { method: string; params?: unknown }) {
          const [call] = (request.params ?? []) as [{ data?: string; to?: string } | undefined]
          if (
            request.method === 'eth_call' &&
            call?.to?.toLowerCase() === asset.toLowerCase() &&
            call.data?.startsWith('0x70a08231')
          )
            throw new Error('balance unavailable')
          return transport.request(request as never)
        },
      }),
    })

    const feeToken = await resolvePayerFeeToken({
      account: account.address,
      chainId: chain.id,
      client,
      currency: Addresses.pathUsd,
    })

    expect(feeToken).toBeUndefined()
  })

  test('leaves the fee token to the chain when the preferred token pools cannot be read', async () => {
    const account = testAccount()
    const preferred = await createTokenWithoutFeeLiquidity({ to: account.address })
    await fundAccount({ address: account.address, token: Addresses.pathUsd })
    await Actions.fee.setUserTokenSync(clientFor(account), {
      feeToken: Addresses.pathUsd,
      token: preferred,
    } as never)
    const transport = http()({ chain })
    const failPools = { enabled: false }
    const client = createClient({
      account,
      chain,
      transport: custom({
        async request(request: { method: string; params?: unknown }) {
          const [call] = (request.params ?? []) as [{ data?: string; to?: string } | undefined]
          // Pool reads name the preferred token in their calldata; balance reads name the account.
          if (
            failPools.enabled &&
            request.method === 'eth_call' &&
            call?.data?.toLowerCase().includes(preferred.slice(2).toLowerCase())
          )
            throw new Error('pool unavailable')
          return transport.request(request as never)
        },
      }),
    })
    const resolve = () =>
      resolvePayerFeeToken({
        account: account.address,
        chainId: chain.id,
        client,
        currency: Addresses.pathUsd,
      })

    // Read, the preference shows no liquidity and another token pays.
    expectAddress(await resolve(), Addresses.pathUsd)
    failPools.enabled = true
    expect(await resolve()).toBeUndefined()
  })

  test('leaves the fee token to the chain when the payment currency balance cannot be read', async () => {
    const account = testAccount()
    const currency = await createTokenWithoutFeeLiquidity({ to: account.address })
    await fundAccount({ address: account.address, token: Addresses.pathUsd })
    const transport = http()({ chain })
    const failBalance = { enabled: false }
    const client = createClient({
      account,
      chain,
      transport: custom({
        async request(request: { method: string; params?: unknown }) {
          const [call] = (request.params ?? []) as [{ data?: string; to?: string } | undefined]
          if (
            failBalance.enabled &&
            request.method === 'eth_call' &&
            call?.to?.toLowerCase() === currency.toLowerCase() &&
            call.data?.startsWith('0x70a08231')
          )
            throw new Error('balance unavailable')
          return transport.request(request as never)
        },
      }),
    })
    const resolve = () =>
      resolvePayerFeeToken({ account: account.address, chainId: chain.id, client, currency })

    // Read, the payment currency shows no liquidity and another token pays.
    expectAddress(await resolve(), Addresses.pathUsd)
    failBalance.enabled = true
    expect(await resolve()).toBeUndefined()
  })

  test('leaves the fee token to the chain when the payer holds none that can pay fees', async () => {
    const account = testAccount()
    const client = clientFor(account)
    const currency = await createTokenWithoutFeeLiquidity({ to: account.address })

    const feeToken = await resolvePayerFeeToken({
      account: account.address,
      chainId: chain.id,
      client,
      currency,
    })

    expect(feeToken).toBeUndefined()
  })

  test('uses the funded account fee preference first', async () => {
    const account = testAccount()
    const client = clientFor(account)
    await fundAccount({ address: account.address, token: asset })
    await fundAccount({ address: account.address, token: Addresses.pathUsd })
    await Actions.fee.setUserTokenSync(client, {
      feeToken: asset,
      token: asset,
    } as never)

    const feeToken = await resolvePayerFeeToken({
      account: account.address,
      chainId: chain.id,
      client,
      currency: Addresses.pathUsd,
    })

    expectAddress(feeToken, asset)
  })

  test('uses the fee token configured on the chain', async () => {
    const account = testAccount()
    const client = createClient({
      account,
      chain: { ...chain, feeToken: asset },
      transport: http(),
    })

    const feeToken = await resolvePayerFeeToken({
      account: account.address,
      chainId: chain.id,
      client,
      currency: Addresses.pathUsd,
    })

    expectAddress(feeToken, asset)
  })
})

describe('maxFee', () => {
  test('converts attodollars per gas to token units, rounding up', () => {
    expect(maxFee({ gas: 1_000_000n, maxFeePerGas: 20_000_000_000n })).toBe(20_000n)
    expect(maxFee({ gas: 1n, maxFeePerGas: 1n })).toBe(1n)
    expect(maxFee({ gas: 0n, maxFeePerGas: 20_000_000_000n })).toBe(0n)
  })
})

describe('resolvePayerFeeToken without a reachable node', () => {
  test('leaves the fee token to the chain when every read fails', async () => {
    const account = testAccount()
    const client = createClient({
      account,
      chain,
      transport: viem_http('http://127.0.0.1:1', { retryCount: 0 }),
    })

    const feeToken = await resolvePayerFeeToken({
      account: account.address,
      chainId: chain.id,
      client,
      currency: Addresses.pathUsd,
    })

    expect(feeToken).toBeUndefined()
  })
})
