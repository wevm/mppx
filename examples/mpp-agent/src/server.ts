import { createServer } from 'node:http'

import { runAgent } from './agent.ts'
import { config } from './config.ts'
import { createHandler, send } from './http.ts'
import { verifyRun, verifyWallet } from './verify.ts'
import {
  accessKey,
  initialKeyState,
  keyAddress,
  mode,
  walletAddress,
  walletSnapshot,
} from './wallet.ts'

const handle = createHandler({
  walletAddress,
  keyAddress,
  mode,
  walletSnapshot,
  verifyRun,
  verifyWallet,
  runAgent,
})

/** One line on the Tempo Wallet that pays (addresses only). */
async function walletBanner() {
  const days = (iso: string) =>
    new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  const w = await walletSnapshot()
  const left =
    w.allowanceUsd === undefined
      ? ''
      : ` · allowance $${w.allowanceUsd.toFixed(2)} of $${w.allowanceLimitUsd?.toFixed(2)}`
  const lines = [
    `wallet: Tempo Wallet ${walletAddress} via access key ${keyAddress}${left} · expires ${days(new Date(accessKey.expiry * 1000).toISOString())}`,
  ]
  if (initialKeyState !== 'active')
    lines.push(
      initialKeyState === 'pending'
        ? 'The access key is approved but not registered on chain yet: the first payment registers it (one transaction your wallet pays for), or run `pnpm run setup -- --activate-only` now.'
        : "Couldn't read the access key's on-chain state; it will be checked before the first payment.",
    )
  return lines
}

createServer((req, res) =>
  handle(req, res).catch((err) => send(res, 500, { error: String(err?.message ?? err) })),
).listen(config.port, '127.0.0.1', async () => {
  console.log(
    `mpp-agent on http://127.0.0.1:${config.port} · ${config.network}${config.dryRun ? ' · DRY_RUN' : ''}`,
  )
  for (const line of await walletBanner().catch((e) => [`wallet: ${walletAddress} (${e.message})`]))
    console.log(`  ${line}`)
})
