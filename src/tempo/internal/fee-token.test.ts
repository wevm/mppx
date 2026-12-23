import type { Account, Address } from 'viem'
import { createClient, custom, encodeAbiParameters } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { tempo } from 'viem/chains'
import { Actions, Addresses } from 'viem/tempo'
import { describe, expect, test } from 'vp/test'
import { tempoNetwork } from '~test/config.js'
import {
  accounts,
  asset,
  chain,
  client as baseClient,
  fundAccount,
  http,
} from '~test/tempo/viem.js'

import * as defaults from './defaults.js'
import {
  accessKeyFeeTokens,
  defaultFeeBudget,
  defaultFeeTokens,
  feeBudget,
  payerFeeToken,
  paysWithAccessKey,
  resolveFeeToken,
} from './fee-token.js'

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

  test('skips a dust balance for a token that covers the gas budget', async () => {
    const account = testAccount()
    const client = clientFor(account)
    await fundAccount({ address: account.address, token: Addresses.pathUsd })
    await Actions.token.transferSync(baseClient, {
      account: accounts[0],
      chain,
      token: defaults.tokens.ousd,
      to: account.address,
      amount: 1n,
    })
    const candidates: Address[] = [defaults.tokens.ousd, Addresses.pathUsd]

    const feeToken = await resolveFeeToken({
      account: account.address,
      allowedTokens: candidates,
      candidateTokens: candidates,
      client,
      minBalance: 2_000n,
      prioritizeCandidates: true,
    })

    expectAddress(feeToken, Addresses.pathUsd)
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

const balanceOfSelector = '0x70a08231'

/** A mainnet client whose `balanceOf` reads return `balances` and whose other reads return zero. */
function balancesClient(balances: Record<Address, bigint | 'error'> | 'error') {
  return createClient({
    chain: tempo,
    transport: custom(
      {
        async request({ method, params }: { method: string; params?: unknown }) {
          if (method === 'eth_chainId') return '0x1079'
          if (method !== 'eth_call') throw new Error(`unexpected ${method}`)
          const [{ data, to }] = params as [{ data: string; to: Address }]
          if (!data.startsWith(balanceOfSelector))
            return encodeAbiParameters([{ type: 'uint256' }], [0n])
          if (balances === 'error') throw new Error('balance unavailable')
          const balance =
            Object.entries(balances).find(
              ([token]) => token.toLowerCase() === to.toLowerCase(),
            )?.[1] ?? 0n
          if (balance === 'error') throw new Error('balance unavailable')
          return encodeAbiParameters([{ type: 'uint256' }], [balance])
        },
      },
      { retryCount: 0 },
    ),
  })
}

const payer = '0x0000000000000000000000000000000000000abc' as const
const mainnetFeeTokens = defaultFeeTokens(defaults.chainId.mainnet)

describe('feeBudget', () => {
  test('converts gas times max fee per gas to stablecoin base units, rounding up', () => {
    expect(feeBudget({ gas: 100_000n, maxFeePerGas: 20_000_000_000n })).toBe(2_000n)
    expect(feeBudget({ gas: 1n, maxFeePerGas: 1n })).toBe(1n)
    expect(feeBudget({ gas: undefined, maxFeePerGas: 1n })).toBeUndefined()
  })
})

describe('resolveFeeToken: gas budget', () => {
  const resolve = (client: ReturnType<typeof balancesClient>, minBalance?: bigint) =>
    resolveFeeToken({
      account: payer,
      allowedTokens: mainnetFeeTokens,
      candidateTokens: mainnetFeeTokens,
      client,
      minBalance,
      prioritizeCandidates: true,
    })

  test('skips a dust OUSD balance for a token that covers the gas budget', async () => {
    const client = balancesClient({
      [defaults.tokens.ousd]: 1n,
      [defaults.tokens.pathUsd]: 1_000_000n,
    })
    expect(await resolve(client, 2_000n)).toBe(defaults.tokens.pathUsd)
  })

  test('picks OUSD first when it covers the gas budget', async () => {
    const client = balancesClient({
      [defaults.tokens.ousd]: 2_000n,
      [defaults.tokens.pathUsd]: 1_000_000n,
    })
    expect(await resolve(client, 2_000n)).toBe(defaults.tokens.ousd)
  })

  test('falls back to the first funded token when none covers the gas budget', async () => {
    const client = balancesClient({
      [defaults.tokens.ousd]: 1n,
      [defaults.tokens.pathUsd]: 5n,
    })
    expect(await resolve(client, 2_000n)).toBe(defaults.tokens.ousd)
  })

  test('falls back to pathUSD rather than OUSD when balances cannot be read', async () => {
    expect(await resolve(balancesClient('error'), 2_000n)).toBe(defaults.tokens.pathUsd)
  })

  test('prefers an unread pathUSD fallback over OUSD dust below the gas budget', async () => {
    const client = balancesClient({
      [defaults.tokens.ousd]: 1n,
      [defaults.tokens.pathUsd]: 'error',
    })
    expect(await resolve(client, 2_000n)).toBe(defaults.tokens.pathUsd)
  })

  test('prefers an unread token over OUSD dust when pathUSD is read as empty', async () => {
    const client = balancesClient({
      [defaults.tokens.ousd]: 1n,
      [defaults.tokens.usdc]: 'error',
      [defaults.tokens.pathUsd]: 0n,
    })
    expect(await resolve(client, 2_000n)).toBe(defaults.tokens.usdc)
  })

  test('prefers an unread token over OUSD and pathUSD dust', async () => {
    const client = balancesClient({
      [defaults.tokens.ousd]: 1n,
      [defaults.tokens.usdc]: 'error',
      [defaults.tokens.pathUsd]: 1n,
    })
    expect(await resolve(client, 2_000n)).toBe(defaults.tokens.usdc)
  })

  test('prefers an unread OUSD over pathUSD dust', async () => {
    const client = balancesClient({
      [defaults.tokens.ousd]: 'error',
      [defaults.tokens.pathUsd]: 1n,
    })
    expect(await resolve(client, 2_000n)).toBe(defaults.tokens.ousd)
  })

  test('keeps funded OUSD below an estimated budget over an unread token', async () => {
    const client = balancesClient({
      [defaults.tokens.ousd]: 10_000n,
      [defaults.tokens.usdc]: 'error',
      [defaults.tokens.pathUsd]: 0n,
    })
    expect(
      await resolveFeeToken({
        account: payer,
        allowedTokens: mainnetFeeTokens,
        candidateTokens: mainnetFeeTokens,
        client,
        minBalance: 50_000n,
        minBalanceIsEstimate: true,
        prioritizeCandidates: true,
      }),
    ).toBe(defaults.tokens.ousd)
  })

  test('keeps the largest funded balance below an estimated budget', async () => {
    const client = balancesClient({
      [defaults.tokens.ousd]: 1n,
      [defaults.tokens.usdc]: 'error',
      [defaults.tokens.pathUsd]: 10_000n,
    })
    expect(
      await resolveFeeToken({
        account: payer,
        allowedTokens: mainnetFeeTokens,
        candidateTokens: mainnetFeeTokens,
        client,
        minBalance: 50_000n,
        minBalanceIsEstimate: true,
        prioritizeCandidates: true,
      }),
    ).toBe(defaults.tokens.pathUsd)
  })

  test('prefers an unread pathUSD fallback over dust below an estimated budget', async () => {
    const client = balancesClient({
      [defaults.tokens.ousd]: 1n,
      [defaults.tokens.usdc]: 0n,
      [defaults.tokens.pathUsd]: 'error',
    })
    expect(
      await resolveFeeToken({
        account: payer,
        allowedTokens: mainnetFeeTokens,
        candidateTokens: mainnetFeeTokens,
        client,
        minBalance: 50_000n,
        minBalanceIsEstimate: true,
        prioritizeCandidates: true,
      }),
    ).toBe(defaults.tokens.pathUsd)
  })

  test('falls back to an unread OUSD rather than a pathUSD read as empty', async () => {
    const client = balancesClient({
      [defaults.tokens.ousd]: 'error',
      [defaults.tokens.pathUsd]: 0n,
    })
    expect(await resolve(client, 2_000n)).toBe(defaults.tokens.ousd)
  })

  test('falls back to pathUSD rather than OUSD when no token is funded', async () => {
    expect(await resolve(balancesClient({}), 2_000n)).toBe(defaults.tokens.pathUsd)
  })

  test('with requireMinBalance, names only a token whose balance covers the budget', async () => {
    const resolveCovering = (client: ReturnType<typeof balancesClient>) =>
      resolveFeeToken({
        account: payer,
        candidateTokens: mainnetFeeTokens,
        client,
        minBalance: 2_000n,
        minBalanceIsEstimate: true,
        requireMinBalance: true,
      })
    expect(await resolveCovering(balancesClient({}))).toBeUndefined()
    expect(await resolveCovering(balancesClient({ [defaults.tokens.ousd]: 1n }))).toBeUndefined()
    expect(
      await resolveCovering(balancesClient({ [defaults.tokens.pathUsd]: 'error' })),
    ).toBeUndefined()
    expect(
      await resolveCovering(
        balancesClient({ [defaults.tokens.ousd]: 1n, [defaults.tokens.pathUsd]: 2_000n }),
      ),
    ).toBe(defaults.tokens.pathUsd)
  })
})

describe('payerFeeToken: gas in the payment currency', () => {
  const pay = (client: ReturnType<typeof balancesClient>, amount: bigint) =>
    payerFeeToken({
      account: payer,
      amount,
      chainId: defaults.chainId.mainnet,
      client,
      currency: defaults.tokens.ousd,
    })

  test('pays gas in the payment currency when it covers the amount and gas', async () => {
    const client = balancesClient({ [defaults.tokens.ousd]: 1_000_000n + defaultFeeBudget })
    expect(await pay(client, 1_000_000n)).toBe(defaults.tokens.ousd)
  })

  test('pays gas in the first supported fee token that covers it otherwise', async () => {
    const client = balancesClient({
      [defaults.tokens.ousd]: 1_000_000n,
      [defaults.tokens.usdc]: 1n,
      [defaults.tokens.pathUsd]: defaultFeeBudget,
    })
    expect(await pay(client, 1_000_000n)).toBe(defaults.tokens.pathUsd)
  })

  test('keeps the payment currency when no other token covers gas', async () => {
    const client = balancesClient({ [defaults.tokens.ousd]: 1_000_000n })
    expect(await pay(client, 1_000_000n)).toBe(defaults.tokens.ousd)
  })
})

describe('paysWithAccessKey', () => {
  const root = privateKeyToAccount(generatePrivateKey())
  const accessKey = {
    accessKeyAddress: privateKeyToAccount(generatePrivateKey()).address,
    address: root.address,
  }

  test('reads the sending account without a fee payer', () => {
    expect(paysWithAccessKey(accessKey, undefined)).toBe(true)
    expect(paysWithAccessKey(root, undefined)).toBe(false)
  })

  test('reads a fee payer at another address', () => {
    const sponsor = testAccount()
    expect(paysWithAccessKey(accessKey, sponsor)).toBe(false)
    expect(paysWithAccessKey(root, { ...accessKey, address: sponsor.address })).toBe(true)
  })

  test('reads the sending account when the fee payer has its address', () => {
    expect(paysWithAccessKey(accessKey, root)).toBe(true)
    expect(paysWithAccessKey(root, accessKey)).toBe(false)
  })

  test('a hosted fee payer pays its own fees', () => {
    expect(paysWithAccessKey(accessKey, true)).toBe(false)
  })
})

describe('accessKeyFeeTokens', () => {
  test('leaves OUSD out and keeps pathUSD first', () => {
    expect(accessKeyFeeTokens(defaults.chainId.mainnet)).toEqual([
      defaults.tokens.pathUsd,
      defaults.currency[defaults.chainId.mainnet],
    ])
  })
})
