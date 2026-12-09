// `pnpm run setup`: approve this agent in your Tempo Wallet (an access key with a spending limit and expiry).
// Keys are never printed.
// Flags: --limit=<usd> (default 5), --days=<n> (default 7), --reauthorize (approve a new key), --no-browser,
//        --activate-only [--dry-run] (just register an approved key on chain, or estimate its fee).
import { createPublicClient, erc20Abi, http, type Address } from 'viem'

import { activate, estimateActivation, keyState } from '../src/activate.ts'
import { config } from '../src/config.ts'
import {
  describeAccessKey,
  readAccessKey,
  storeAccessKey,
  type AccessKeyRecord,
} from '../src/keystore.ts'

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(`--${name}`)
const opt = (name: string, d: number) => {
  const v = Number(args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1])
  return v > 0 ? v : d
}
const day = (unix: number) =>
  new Date(unix * 1000).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
const usd = (raw: bigint, digits = 2) => `$${(Number(raw) / 1e6).toFixed(digits)}`
const network =
  config.network === 'mainnet'
    ? 'Tempo mainnet (chain 4217), token USDC.e'
    : 'Tempo Moderato testnet'
const client = createPublicClient({
  chain: config.chain,
  transport: http(config.chain.rpcUrls.default.http[0]),
})
const tokenBalance = (address: Address) =>
  client.readContract({
    address: config.token,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [address],
  })

if (flag('activate-only')) await activateOnly()
else await tempoWalletSetup()

async function tempoWalletSetup() {
  let r = readAccessKey()
  const usable = r && r.chainId === config.chain.id && r.expiry > Date.now() / 1000
  if (r && usable && !flag('reauthorize')) {
    console.log(
      `\n✓ This agent is already approved in your Tempo Wallet (key stored in ${describeAccessKey()}).`,
    )
  } else {
    if (r && !usable)
      console.log(
        `\nYour stored access key ${r.chainId !== config.chain.id ? `is for chain ${r.chainId}` : `expired on ${day(r.expiry)}`}; approving a new one.`,
      )
    const limitUsd = opt('limit', 5),
      days = opt('days', 7)
    console.log(
      `\nAsking your Tempo Wallet to let this agent spend up to $${limitUsd.toFixed(2)} ${config.symbol} for ${days} days (${network}).`,
    )
    console.log(
      `It can only make ${config.symbol} transfers, and the chain enforces the limit and expiry.`,
    )
    const { authorizeAccessKey } = await import('../src/tempoWallet.ts') // the wallet SDK is only needed here
    r = await authorizeAccessKey({ limitUsd, days, browser: !flag('no-browser') })
    storeAccessKey(r)
    console.log(`\n✓ Approved (key stored in ${describeAccessKey()}).`)
    const asked = BigInt(Math.round(limitUsd * 1e6))
    if (BigInt(r.limit.raw) !== asked)
      console.log(
        `  Note: the wallet approved a limit of ${usd(BigInt(r.limit.raw))}, not the ${usd(asked)} requested.`,
      )
  }
  const record = r
  if (!record) throw new Error('setup produced no access key')
  console.log(
    `\n  Tempo Wallet:  ${record.wallet}  (pays; balance ${usd(await tokenBalance(record.wallet))})`,
  )
  console.log(`  Access key:    ${record.accessKey}  (this agent)`)
  console.log(
    `  Limit:         ${usd(BigInt(record.limit.raw))} ${config.symbol} · expires ${day(record.expiry)}`,
  )
  console.log(
    `  Revoke:        in the Tempo Wallet app (https://wallet.tempo.xyz), or \`tempo wallet revoke ${record.accessKey}\``,
  )

  await activation(record)
  console.log(`\nNext:  pnpm dev   →  open http://127.0.0.1:${config.port}\n`)
}

/**
 * Fee-sponsored MPP payments refuse a not-yet-registered key, so register it now with one transaction the Tempo Wallet
 * pays for (a 0 transfer to itself, signed by the key, carrying the wallet's authorization). Idempotent.
 */
async function activation(r: AccessKeyRecord, { dryRun = false } = {}): Promise<boolean> {
  const state = await keyState(client, r)
  if (state === 'active') {
    console.log('\n✓ The access key is registered on chain.')
    return true
  }
  if (state === 'revoked') {
    console.log(
      '\n✗ This access key was revoked. Approve a new one: pnpm run setup -- --reauthorize',
    )
    return false
  }
  const est = await estimateActivation(r)
  console.log(
    `\nRegistering the access key on chain: one ${config.symbol} transfer of 0 from your Tempo Wallet to itself, signed by the key.`,
  )
  console.log(`  Fee: at most ${usd(est.maxFee, 4)} ${config.symbol}, paid by your Tempo Wallet.`)
  if (dryRun) {
    console.log('  Dry run: nothing was sent.')
    return false
  }
  if ((await tokenBalance(r.wallet)) < est.maxFee) {
    console.log(
      `  ✗ Your Tempo Wallet needs at least ${usd(est.maxFee, 4)} ${config.symbol} for this. Add funds, then run: pnpm run setup -- --activate-only`,
    )
    console.log(
      '    (Otherwise the first payment registers it, as long as the wallet can pay the fee.)',
    )
    return false
  }
  try {
    const tx = await activate(r)
    console.log(`  ✓ Registered (fee $${tx.feeUsd.toFixed(4)}): ${tx.url}`)
    return true
  } catch (e) {
    console.log(`  ✗ Registration failed: ${e instanceof Error ? e.message.split('\n')[0] : e}`)
    console.log('    Nothing else changed. Retry with: pnpm run setup -- --activate-only')
    return false
  }
}

async function activateOnly() {
  const r = readAccessKey()
  if (!r || r.chainId !== config.chain.id)
    return console.log('\nNo approved access key for this network yet. Run: pnpm run setup\n')
  if (r.expiry <= Date.now() / 1000)
    return console.log(
      `\nThe access key expired on ${day(r.expiry)}. Run: pnpm run setup -- --reauthorize\n`,
    )
  console.log(`\nTempo Wallet ${r.wallet} · access key ${r.accessKey}`)
  const ok = await activation(r, { dryRun: flag('dry-run') })
  if (!ok && !flag('dry-run')) process.exitCode = 1
  console.log('')
}
