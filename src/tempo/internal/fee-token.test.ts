import type { Account } from 'viem'
import { createClient, http as viem_http } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Actions, Addresses } from 'viem/tempo'
import { describe, expect, test } from 'vp/test'
import { tempoNetwork } from '~test/config.js'
import {
  asset,
  chain,
  createTokenWithoutFeeLiquidity,
  fundAccount,
  http,
} from '~test/tempo/viem.js'

import { resolveFeeToken, resolvePayerFeeToken } from './fee-token.js'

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
