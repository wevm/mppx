import * as child from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { Errors, z } from 'incur'
import { Base64 } from 'ox'
import type { Address } from 'viem'
import { createClient, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Actions } from 'viem/tempo'

import type * as Challenge from '../../Challenge.js'
import { normalizeHeaders } from '../../client/internal/Fetch.js'
import * as Constants from '../../Constants.js'
import * as Credential from '../../Credential.js'
import { tempo as tempoMethods } from '../../tempo/client/index.js'
import * as Charge_internal from '../../tempo/internal/charge.js'
import * as MachineTokenCharge from '../../tempo/internal/machine-token-charge.js'
import { tip20ChannelEscrow } from '../../tempo/session/precompile/Protocol.js'
import type {
  ChannelDescriptor,
  SessionCredentialPayload,
} from '../../tempo/session/precompile/Protocol.js'
import { signCloseAuthorization, signVoucher } from '../../tempo/session/precompile/Voucher.js'
import { createDefaultStore, createKeychain, resolveAccountName } from '../account.js'
import {
  fetchTokenInfo,
  fmtBalance,
  isTempoAccount,
  isTestnet,
  link,
  pc,
  resolveChain,
  resolveRpcUrl,
  type Network,
} from '../utils.js'
import { createPlugin, type Plugin } from './plugin.js'

const packageName = 'mppx'
const booleanOption = z.union([
  z.boolean(),
  z.literal('true').transform(() => true),
  z.literal('false').transform(() => false),
])

async function writeResponseBody(response: Response) {
  process.stdout.write(Buffer.from(await response.arrayBuffer()))
}

const tempoOptionSchema = z.object({
  allowCustomEscrow: z.optional(booleanOption),
  autoSwap: z.optional(booleanOption),
  channel: z.optional(z.coerce.string()),
  deposit: z.optional(z.union([z.string(), z.number()])),
  payWith: z.optional(z.string()),
  slippage: z.optional(z.coerce.number()),
  tokenIn: z.optional(z.string()),
})
const tempoOptionKeys = [
  'allowCustomEscrow',
  'autoSwap',
  'channel',
  'deposit',
  'payWith',
  'slippage',
  'tokenIn',
] as const
const tempoChargeChallengeScoreOrder = [
  'payable',
  'unknownBalance',
  'insufficientBalance',
  'unsupported',
] as const

type TempoChargeChallengeScore = (typeof tempoChargeChallengeScoreOrder)[number]

/**
 * Orders Tempo charge challenges by whether the configured wallet can satisfy them.
 *
 * Direct balances are preferred first. Unsupported or unpayable challenges keep
 * their original relative order.
 */
export async function orderTempoChargeChallengesByBalance(
  challenges: readonly Challenge.Challenge[],
  ctx: {
    options: {
      account?: string | undefined
      network?: Network | undefined
      rpcUrl?: string | undefined
    }
  },
): Promise<Challenge.Challenge[]> {
  const tempoPositions: number[] = []
  const tempoChallenges: Challenge.Challenge[] = []
  for (const [index, challenge] of challenges.entries()) {
    if (!isTempoChargeChallenge(challenge)) continue
    tempoPositions.push(index)
    tempoChallenges.push(challenge)
  }
  if (tempoChallenges.length < 2) return [...challenges]

  const probe = await resolveBalanceProbe(ctx).catch(() => undefined)
  if (!probe) return [...challenges]

  const scored = await Promise.all(
    tempoChallenges.map(async (challenge, index) => ({
      challenge,
      index,
      score: await scoreTempoChargeChallenge(challenge, probe),
    })),
  )
  scored.sort(
    (left, right) =>
      tempoChargeChallengeScoreOrder.indexOf(left.score) -
        tempoChargeChallengeScoreOrder.indexOf(right.score) || left.index - right.index,
  )

  const ordered = [...challenges]
  for (const [index, position] of tempoPositions.entries()) {
    ordered[position] = scored[index]!.challenge
  }
  return ordered
}

export function tempo() {
  let _session:
    | {
        signVoucher(params: {
          channelId: string
          cumulativeAmount: bigint
          escrowContract: Address
          chainId: number
          action?: 'voucher' | 'close'
        }): Promise<string>
        descriptor?: ChannelDescriptor | undefined
        source: string
      }
    | undefined

  return createPlugin({
    method: 'tempo',
    supports(challenge) {
      return challenge.method === 'tempo' && ['charge', 'session'].includes(challenge.intent)
    },

    // The charge client pays only a TIP-20 currency: prefer a later offer it can pay.
    canPay(challenge) {
      if (challenge.intent !== 'charge') return true
      return Charge_internal.isPayableCurrency(
        challenge.request as { amount: unknown; currency: unknown },
      )
    },

    async setup({ challenge, options, methodOpts }) {
      // Every route below (including `tempo mpp sign`) pays only a TIP-20 currency, as the charge
      // client does, so no Credential for another currency is ever sent and later resent.
      if (
        challenge.intent === 'charge' &&
        !Charge_internal.isPayableCurrency(
          challenge.request as { amount: unknown; currency: unknown },
        )
      )
        throw new Errors.IncurError({
          code: 'UNSUPPORTED_CURRENCY',
          message: 'Tempo charge currency is not a TIP-20 token address.',
          exitCode: 2,
        })
      const accountName = resolveAccountName(options.account)
      const challengeRequest = challenge.request as Record<string, unknown>
      const currency = challengeRequest.currency as string | undefined
      const tempoOpts = parseTempoOptions(methodOpts)
      const autoSwap = resolveAutoSwap({
        autoSwap: tempoOpts.autoSwap ?? options.autoSwap,
        payWith: tempoOpts.payWith ?? options.payWith,
        slippage: tempoOpts.slippage ?? options.slippage,
        tokenIn: tempoOpts.tokenIn,
      })

      let tokenSymbol = currency ?? ''
      let tokenDecimals = (challengeRequest.decimals as number | undefined) ?? 6
      let explorerUrl: string | undefined

      let account: ReturnType<typeof privateKeyToAccount> | undefined
      let client: ReturnType<typeof createClient> | undefined
      let useTempoCliSign = false

      const privateKey =
        process.env.MPPX_PRIVATE_KEY?.trim() ||
        (isTempoAccount(accountName) ? undefined : await createKeychain(accountName).get())

      if (!privateKey && isTempoAccount(accountName) && hasTempoCliSync()) {
        useTempoCliSign = true
        const tempoEntry = resolveTempoAccount(accountName)
        if (tempoEntry) {
          const rpcUrl = resolveRpcUrl(options.rpcUrl, { network: options.network })
          client = createClient({
            chain: await resolveChain({ network: options.network, rpcUrl }),
            transport: http(rpcUrl),
          })
          assertChallengeChain({ challenge, clientChainId: client.chain?.id })
          explorerUrl = client.chain?.blockExplorers?.default?.url
          const tokenInfo = currency
            ? await fetchTokenInfo(
                client,
                currency as Address,
                tempoEntry.wallet_address as Address,
              ).catch(() => undefined)
            : undefined
          tokenSymbol = tokenInfo?.symbol ?? currency ?? ''
          tokenDecimals =
            tokenInfo?.decimals ?? (challengeRequest.decimals as number | undefined) ?? 6
        }
      } else if (!privateKey) {
        const fallback = fallbackFromTempo()
        if (fallback) {
          const fallbackKey = await createKeychain(fallback).get()
          if (fallbackKey) account = privateKeyToAccount(fallbackKey as `0x${string}`)
        }
        if (!account) {
          if (options.account)
            throw new Errors.IncurError({
              code: 'ACCOUNT_NOT_FOUND',
              message: `Account "${accountName}" not found.`,
              exitCode: 69,
            })
          else
            throw new Errors.IncurError({
              code: 'ACCOUNT_NOT_FOUND',
              message: 'No account found.',
              exitCode: 69,
            })
        }
      } else account = privateKeyToAccount(privateKey as `0x${string}`)

      if (!useTempoCliSign && account) {
        const rpcUrl = resolveRpcUrl(options.rpcUrl, { network: options.network })
        client = createClient({
          chain: await resolveChain({ network: options.network, rpcUrl }),
          transport: http(rpcUrl),
        })
        assertChallengeChain({ challenge, clientChainId: client.chain?.id })
        explorerUrl = client.chain?.blockExplorers?.default?.url
        const tokenInfo = currency
          ? await fetchTokenInfo(client, currency as Address, account.address).catch(
              () => undefined,
            )
          : undefined
        tokenSymbol = tokenInfo?.symbol ?? currency ?? ''
        tokenDecimals =
          tokenInfo?.decimals ?? (challengeRequest.decimals as number | undefined) ?? 6
      }

      if (useTempoCliSign)
        return {
          tokenSymbol,
          tokenDecimals,
          explorerUrl,
          methods: [],
          async createCredential(response: Response) {
            const wwwAuth = response.headers.get('www-authenticate')
            if (!wwwAuth) throw new Error('No WWW-Authenticate header in 402 response.')
            return tempoCliSign(wwwAuth)
          },
        }

      if (!account || !client)
        throw new Errors.IncurError({
          code: 'ACCOUNT_NOT_FOUND',
          message: 'Tempo requires a configured account.',
          exitCode: 69,
        })

      const methods = tempoMethods({
        account,
        ...(tempoOpts.allowCustomEscrow !== undefined
          ? { allowCustomEscrow: tempoOpts.allowCustomEscrow }
          : {}),
        getClient: () => client!,
        ...(autoSwap !== undefined ? { autoSwap } : {}),
        maxDeposit: (() => {
          if (challenge.intent !== 'session') return undefined
          const suggestedDeposit = (challenge.request as Record<string, unknown>)
            .suggestedDeposit as string | undefined
          const cliDeposit = tempoOpts.deposit !== undefined ? String(tempoOpts.deposit) : undefined
          const resolved =
            cliDeposit ?? suggestedDeposit ?? (isTestnet(client!.chain!) ? '10' : undefined)
          if (!resolved) {
            throw new Errors.IncurError({
              code: 'MISSING_DEPOSIT',
              message:
                'Session payment requires a deposit. Use -M deposit=<amount> or connect to testnet.',
              exitCode: 2,
            })
          }
          return resolved
        })(),
      })

      const credentialContext = (() => {
        if (!tempoOpts.channel) return undefined
        const channelId = tempoOpts.channel
        const saved = readChannelCumulative(channelId)
        return {
          channelId,
          ...(saved !== undefined && { cumulativeAmountRaw: saved.toString() }),
        }
      })()

      const chainId = client.chain!.id

      // Store session support for use in lifecycle hooks
      _session = {
        descriptor: undefined,
        async signVoucher({
          channelId,
          cumulativeAmount,
          escrowContract,
          chainId,
          action = 'voucher',
        }) {
          const descriptor = _session?.descriptor
          if (!descriptor) throw new Error('session descriptor not available')
          const voucher = { channelId: channelId as `0x${string}`, cumulativeAmount }
          const signature = await signVoucher(client!, account!, voucher, escrowContract, chainId)
          return Credential.serialize({
            challenge,
            payload: {
              action,
              channelId,
              ...(action === 'close'
                ? {
                    closeSignature: await signCloseAuthorization(
                      client!,
                      account!,
                      voucher,
                      escrowContract,
                      chainId,
                    ),
                  }
                : {}),
              descriptor,
              cumulativeAmount: cumulativeAmount.toString(),
              signature,
            },
            source: `did:pkh:eip155:${chainId}:${account!.address}`,
          })
        },
        source: `did:pkh:eip155:${chainId}:${account.address}`,
      }

      return {
        tokenSymbol,
        tokenDecimals,
        explorerUrl,
        methods: [...methods],
        credentialContext,
      }
    },

    prepareCredentialRequest({ challenge, headers }) {
      if (challenge.intent === 'session') headers.Accept = 'text/event-stream'
    },

    async handleResponse(ctx) {
      if (ctx.challenge.intent !== 'session') return false
      if (!_session) return false

      const { challenge, credential, response, fetchUrl, fetchInit, verbose } = ctx
      const { silent, confirmEnabled, tokenSymbol, tokenDecimals, explorerUrl, shownKeys } = ctx
      const info = silent ? (_msg: string) => {} : (msg: string) => process.stderr.write(msg)

      const parsed = Credential.deserializeReceived<SessionCredentialPayload>(credential)
      const challengeRequest = challenge.request as Record<string, unknown>
      const sessionMd = challengeRequest.methodDetails as
        | { escrow?: string; escrowContract?: string; chainId?: number }
        | undefined
      const channelId = parsed.payload.channelId
      const escrowContract = (sessionMd?.escrowContract ??
        sessionMd?.escrow ??
        tip20ChannelEscrow) as Address
      const chainId = sessionMd?.chainId ?? 0
      const tickCost = BigInt(challengeRequest.amount as string)
      let cumulativeAmount =
        'cumulativeAmount' in parsed.payload && parsed.payload.cumulativeAmount
          ? BigInt(parsed.payload.cumulativeAmount)
          : 0n
      if ('descriptor' in parsed.payload) _session.descriptor = parsed.payload.descriptor

      if (verbose >= 1) {
        if (parsed.payload.action === 'open') {
          const depositRaw = challengeRequest.suggestedDeposit as string | undefined
          const depositDisplay = depositRaw
            ? ` ${pc.dim(`(deposit ${depositRaw} ${tokenSymbol})`)}`
            : ''
          const prefix = confirmEnabled ? '' : '\n'
          info(
            `${prefix}${pc.dim(`Channel opened ${parsed.payload.channelId}`)}${depositDisplay}\n`,
          )
        } else {
          const prefix = confirmEnabled ? '' : '\n'
          info(`${prefix}${pc.dim(`Channel reused ${parsed.payload.channelId}`)}\n`)
        }
      }

      // Handle non-SSE session response (server returned non-streaming).
      // The open credential already paid for this unit — no follow-up
      // voucher is needed. Just record the cumulativeAmount so the
      // channel close uses the correct value.
      const credentialResponse = response
      if (
        credentialResponse.ok &&
        !credentialResponse.headers.get('Content-Type')?.includes('text/event-stream')
      ) {
        if (parsed.payload.action === 'open' && 'cumulativeAmount' in parsed.payload) {
          cumulativeAmount = BigInt(parsed.payload.cumulativeAmount)
        }
      }

      // Print receipt from initial response headers
      const receiptHeader = credentialResponse.headers.get(Constants.Headers.paymentReceipt)
      if (receiptHeader) {
        try {
          const receiptJson = JSON.parse(Base64.toString(receiptHeader)) as Record<string, unknown>
          assertReceiptWithinCliState(receiptJson, cumulativeAmount)
          if (
            typeof receiptJson.acceptedCumulative === 'string' &&
            receiptJson.acceptedCumulative
          ) {
            writeChannelCumulative(channelId, cumulativeAmount)
          }
          if (verbose >= 1)
            printReceipt(receiptJson, {
              info,
              shownKeys,
              tokenSymbol,
              tokenDecimals,
              explorerUrl,
              handler: this,
              prefix: '\n',
            })
        } catch {}
      }

      const contentType = credentialResponse.headers.get('Content-Type') ?? ''
      if (contentType.includes('text/event-stream')) {
        await handleSseStream(credentialResponse, {
          challenge,
          channelId,
          escrowContract,
          chainId,
          cumulativeAmount,
          tickCost,
          fetchUrl,
          fetchInit,
          session: _session,
          info,
          verbose,
          shownKeys,
          tokenSymbol,
          tokenDecimals,
          explorerUrl,
          handler: this,
        })
      } else {
        // Non-SSE: print body, then close channel
        await writeResponseBody(credentialResponse)

        if (channelId && escrowContract && chainId) {
          if (confirmEnabled) info('\n')
          if (confirmEnabled && !(await ctx.confirm('Close channel?', true))) {
            if (verbose >= 1) info(`${pc.dim('Kept channel open.')}\n`)
          } else {
            await closeChannel({
              channelId,
              cumulativeAmount,
              escrowContract,
              chainId,
              fetchUrl,
              fetchInit,
              session: _session,
              info,
              verbose,
              tokenSymbol,
              tokenDecimals,
              explorerUrl,
              confirmEnabled,
            })
          }
        }
      }

      return true
    },

    formatReceiptField(key, value) {
      if (
        (key === 'reference' || key === 'txHash') &&
        typeof value === 'string' &&
        value.startsWith('0x')
      )
        return undefined // let default explorer link handling apply
    },
  })
}

// --- Session helpers ---

function printReceipt(
  receiptJson: Record<string, unknown>,
  opts: {
    info: (msg: string) => void
    shownKeys: Set<string>
    tokenSymbol: string
    tokenDecimals: number
    explorerUrl?: string | undefined
    handler: Plugin
    prefix?: string | undefined
  },
) {
  opts.info(`${opts.prefix ?? ''}${pc.bold(pc.green('Payment Receipt'))}\n`)
  const rows: [string, string][] = []
  const skipRef =
    receiptJson.channelId &&
    receiptJson.reference &&
    receiptJson.channelId === receiptJson.reference
  const receiptBalanceKeys = new Set(['acceptedCumulative', 'spent'])
  for (const [key, value] of Object.entries(receiptJson)) {
    if (value === undefined || opts.shownKeys.has(key)) continue
    if (key === 'reference' && skipRef) continue
    const formatted = opts.handler.formatReceiptField?.(key, value)
    if (formatted !== undefined) {
      rows.push([key, formatted])
    } else if (receiptBalanceKeys.has(key) && typeof value === 'string') {
      rows.push([
        key,
        `${value} ${pc.dim(`(${fmtBalance(BigInt(value), opts.tokenSymbol, opts.tokenDecimals)})`)}`,
      ])
    } else if (
      (key === 'reference' || key === 'txHash') &&
      typeof value === 'string' &&
      opts.explorerUrl
    ) {
      rows.push([key, link(`${opts.explorerUrl}/tx/${value}`, value)])
    } else rows.push([key, String(value)])
  }
  rows.sort(([a], [b]) => a.localeCompare(b))
  const pad = Math.max(...rows.map(([k]) => k.length))
  for (const [label, value] of rows) opts.info(`  ${pc.dim(label.padEnd(pad))}  ${value}\n`)
  if (opts.prefix) opts.info('\n')
}

function assertReceiptWithinCliState(
  receiptJson: Record<string, unknown>,
  cumulativeAmount: bigint,
) {
  if (typeof receiptJson.acceptedCumulative !== 'string') return
  const acceptedCumulative = BigInt(receiptJson.acceptedCumulative)
  const spent = typeof receiptJson.spent === 'string' ? BigInt(receiptJson.spent) : 0n
  if (spent > acceptedCumulative) {
    throw new Error('receipt spent exceeds accepted cumulative voucher amount')
  }
  if (acceptedCumulative > cumulativeAmount) {
    throw new Error('receipt accepted cumulative exceeds locally signed voucher amount')
  }
  if (spent > cumulativeAmount) {
    throw new Error('receipt spent exceeds locally signed voucher amount')
  }
}

async function handleSseStream(
  response: Response,
  opts: {
    challenge: import('../../Challenge.js').Challenge
    channelId: string
    escrowContract: Address | undefined
    chainId: number
    cumulativeAmount: bigint
    tickCost: bigint
    fetchUrl: string
    fetchInit: RequestInit
    session: {
      signVoucher(params: {
        channelId: string
        cumulativeAmount: bigint
        escrowContract: Address
        chainId: number
      }): Promise<string>
    }
    info: (msg: string) => void
    verbose: number
    shownKeys: Set<string>
    tokenSymbol: string
    tokenDecimals: number
    explorerUrl?: string | undefined
    handler: Plugin
  },
) {
  let cumulativeAmount = opts.cumulativeAmount

  const reader = response.body?.getReader()
  if (!reader) throw new Error('No response body')

  const decoder = new TextDecoder()
  let buffer = ''
  let currentEvent = ''

  const termBg = opts.verbose ? await detectTerminalBg() : undefined
  const chunkBgs = (() => {
    if (!termBg || !pc.isColorSupported) return undefined
    const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)))
    const isDark = 0.299 * termBg.r + 0.587 * termBg.g + 0.114 * termBg.b < 128
    const offset = isDark ? 1 : -1
    const bgRgb = (d: number) => (s: string) => {
      const r = clamp(termBg.r + d * offset)
      const g = clamp(termBg.g + d * offset)
      const b = clamp(termBg.b + d * offset)
      return `\x1b[48;2;${r};${g};${b}m${s}\x1b[49m`
    }
    return [bgRgb(12), bgRgb(24)] as const
  })()
  let chunkIdx = 0

  const writeContent = (chunk: string) => {
    if (chunkBgs) {
      const bgFn = chunkBgs[chunkIdx % chunkBgs.length]!
      process.stdout.write(chunk.replace(/[^\n]+/g, (m) => bgFn(m)))
      chunkIdx++
    } else {
      process.stdout.write(chunk)
    }
  }

  const processLines = async (lines: string[]) => {
    for (const line of lines) {
      if (line.startsWith('event: ')) {
        currentEvent = line.slice(7).trim()
        continue
      }
      if (!line.startsWith('data: ')) {
        if (line === '') currentEvent = ''
        continue
      }
      const data = line.slice(6)
      if (data.trim() === '[DONE]') continue
      if (
        currentEvent === 'payment-need-voucher' &&
        opts.channelId &&
        opts.escrowContract &&
        opts.chainId
      ) {
        try {
          const event = JSON.parse(data) as {
            channelId: string
            requiredCumulative: string
          }
          if (event.channelId !== opts.channelId) {
            throw new Error('payment-need-voucher channelId does not match current session')
          }
          const required = BigInt(event.requiredCumulative)
          if (required > cumulativeAmount + opts.tickCost) {
            throw new Error('payment-need-voucher exceeds next locally billable amount')
          }
          cumulativeAmount = cumulativeAmount > required ? cumulativeAmount : required

          const voucherCred = await opts.session.signVoucher({
            channelId: opts.channelId,
            cumulativeAmount,
            escrowContract: opts.escrowContract,
            chainId: opts.chainId,
          })
          await globalThis.fetch(opts.fetchUrl, {
            method: 'POST',
            headers: { [Constants.Headers.authorization]: voucherCred },
          })
        } catch (e) {
          opts.info(pc.dim(pc.yellow(` [voucher failed: ${e instanceof Error ? e.message : e}]`)))
        }
        currentEvent = ''
        continue
      }
      if (currentEvent === 'payment-receipt') {
        if (opts.verbose >= 1) {
          try {
            const receipt = JSON.parse(data) as Record<string, unknown>
            printReceipt(receipt, {
              info: opts.info,
              shownKeys: opts.shownKeys,
              tokenSymbol: opts.tokenSymbol,
              tokenDecimals: opts.tokenDecimals,
              explorerUrl: opts.explorerUrl,
              handler: opts.handler,
              prefix: '\n\n',
            })
          } catch {}
        }
        currentEvent = ''
        continue
      }
      if (data.length === 0) {
        writeContent('\n')
      } else {
        try {
          const parsed = JSON.parse(data) as {
            token?: string
            choices?: { delta?: { content?: string } }[]
          }
          writeContent(parsed.token ?? parsed.choices?.[0]?.delta?.content ?? data)
        } catch {
          writeContent(data)
        }
      }
      currentEvent = ''
    }
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop()!
    await processLines(lines)
  }
  if (buffer.trim()) await processLines([buffer])

  // Close channel after SSE stream ends
  if (opts.channelId && opts.escrowContract && opts.chainId) {
    await closeChannel({
      channelId: opts.channelId,
      cumulativeAmount,
      escrowContract: opts.escrowContract,
      chainId: opts.chainId,
      fetchUrl: opts.fetchUrl,
      fetchInit: opts.fetchInit,
      session: opts.session,
      info: opts.info,
      verbose: opts.verbose,
      tokenSymbol: opts.tokenSymbol,
      tokenDecimals: opts.tokenDecimals,
      explorerUrl: opts.explorerUrl,
      confirmEnabled: false,
    })
  }
}

/**
 * Amount to report when a session channel closes. The close voucher signs the client's
 * cumulative total, but the server settles only what it charged, which its receipt reports
 * as `spent`. Falls back to the signed total, labelled as authorized, when no receipt
 * `spent` is available.
 */
export function closeSummary(
  receipt: Record<string, unknown> | undefined,
  signedCumulative: bigint,
): { label: 'Spent' | 'Authorized'; amount: bigint } {
  const spent = receipt?.spent
  if (typeof spent === 'string' && /^\d+$/.test(spent)) {
    const amount = BigInt(spent)
    if (amount <= signedCumulative) return { label: 'Spent', amount }
  }
  return { label: 'Authorized', amount: signedCumulative }
}

async function closeChannel(opts: {
  channelId: string
  cumulativeAmount: bigint
  escrowContract: Address
  chainId: number
  fetchUrl: string
  fetchInit: RequestInit
  session: {
    signVoucher(params: {
      channelId: string
      cumulativeAmount: bigint
      escrowContract: Address
      chainId: number
      action?: 'voucher' | 'close'
    }): Promise<string>
  }
  info: (msg: string) => void
  verbose: number
  tokenSymbol: string
  tokenDecimals: number
  explorerUrl?: string | undefined
  confirmEnabled: boolean
}) {
  const closeCred = await opts.session.signVoucher({
    channelId: opts.channelId,
    cumulativeAmount: opts.cumulativeAmount,
    escrowContract: opts.escrowContract,
    chainId: opts.chainId,
    action: 'close',
  })
  const closeRes = await globalThis.fetch(opts.fetchUrl, {
    ...opts.fetchInit,
    headers: {
      ...normalizeHeaders(opts.fetchInit.headers),
      Authorization: closeCred,
    },
  })
  if (closeRes.ok) {
    deleteChannelState(opts.channelId)
    if (opts.verbose >= 1) {
      const closeReceiptHeader = closeRes.headers.get(Constants.Headers.paymentReceipt)
      let closeTxHash: string | undefined
      let closeReceipt: Record<string, unknown> | undefined
      if (closeReceiptHeader) {
        try {
          closeReceipt = JSON.parse(Base64.toString(closeReceiptHeader)) as Record<string, unknown>
          if (typeof closeReceipt.txHash === 'string') closeTxHash = closeReceipt.txHash
        } catch {}
      }
      const summary = closeSummary(closeReceipt, opts.cumulativeAmount)
      const txInfo =
        closeTxHash && opts.explorerUrl
          ? ` ${pc.dim(link(`${opts.explorerUrl}/tx/${closeTxHash}`, closeTxHash))}`
          : ''
      opts.info(
        `${pc.dim('Channel closed.')} ${pc.dim(`${summary.label} ${fmtBalance(summary.amount, opts.tokenSymbol, opts.tokenDecimals)}.`)}${txInfo}\n`,
      )
    }
  } else {
    const closeBody = await closeRes.text().catch(() => '')
    opts.info(`\n${pc.dim(pc.yellow('Channel close failed'))} ${pc.dim(`(${closeRes.status})`)}\n`)
    opts.info(
      `${pc.dim(`  channelId:          ${opts.channelId}`)}\n` +
        `${pc.dim(`  cumulativeAmount:   ${opts.cumulativeAmount}`)}\n` +
        `${pc.dim(`  escrowContract:     ${opts.escrowContract}`)}\n` +
        `${pc.dim(`  chainId:            ${opts.chainId}`)}\n` +
        `${pc.dim(`  response:           ${closeBody || '(empty)'}`)}\n`,
    )
  }
}

function detectTerminalBg(
  timeoutMs = 100,
): Promise<{ r: number; g: number; b: number } | undefined> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const wasRaw = process.stdin.isRaw
    let buf = ''
    const cleanup = () => {
      clearTimeout(timer)
      process.stdin.removeListener('data', onData)
      if (process.stdin.isTTY) process.stdin.setRawMode(wasRaw ?? false)
      process.stdin.pause()
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve(undefined)
    }, timeoutMs)
    const onData = (data: Buffer) => {
      buf += data.toString()
      // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequence for terminal background detection
      const match = buf.match(/\x1b\]11;rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)/i)
      if (!match) return
      cleanup()
      const parse = (hex: string) => Number.parseInt(hex.slice(0, 2), 16)
      resolve({ r: parse(match[1]!), g: parse(match[2]!), b: parse(match[3]!) })
    }
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.on('data', onData)
    process.stdout.write('\x1b]11;?\x07')
  })
}

// --- Account helpers ---

type BalanceProbe = {
  account: Address
  client: ReturnType<typeof createClient>
}

function parseTempoOptions(rawOptions: Record<string, string>) {
  return parseOptions(tempoOptionSchema, rawOptions, tempoOptionKeys)
}

function isTempoChargeChallenge(challenge: Challenge.Challenge): boolean {
  return challenge.method === 'tempo' && challenge.intent === 'charge'
}

async function resolveBalanceProbe(ctx: {
  options: {
    account?: string | undefined
    network?: Network | undefined
    rpcUrl?: string | undefined
  }
}): Promise<BalanceProbe | undefined> {
  const accountName = resolveAccountName(ctx.options.account)
  const privateKey =
    process.env.MPPX_PRIVATE_KEY?.trim() ||
    (isTempoAccount(accountName) ? undefined : await createKeychain(accountName).get())

  let account: Address | undefined
  if (privateKey) {
    account = privateKeyToAccount(privateKey as `0x${string}`).address
  } else if (isTempoAccount(accountName) && hasTempoCliSync()) {
    account = resolveTempoAccount(accountName)?.wallet_address as Address | undefined
  } else {
    const fallback = fallbackFromTempo()
    if (fallback) {
      const fallbackKey = await createKeychain(fallback).get()
      if (fallbackKey) account = privateKeyToAccount(fallbackKey as `0x${string}`).address
    }
  }
  if (!account) return undefined

  const rpcUrl = resolveRpcUrl(ctx.options.rpcUrl, { network: ctx.options.network })
  const client = createClient({
    chain: await resolveChain({ network: ctx.options.network, rpcUrl }),
    transport: http(rpcUrl),
  })

  return {
    account,
    client,
  }
}

async function scoreTempoChargeChallenge(
  challenge: Challenge.Challenge,
  probe: BalanceProbe,
): Promise<TempoChargeChallengeScore> {
  const request = challenge.request as Record<string, unknown>
  const currency = request.currency
  const amount = request.amount
  if (typeof currency !== 'string' || typeof amount !== 'string') return 'unsupported'

  const methodDetails = request.methodDetails as
    | {
        chainId?: number | undefined
        machineTokenEnabled?: boolean | undefined
        splits?: readonly unknown[] | undefined
      }
    | undefined
  const requiredChainId = methodDetails?.chainId
  if (requiredChainId && probe.client.chain?.id && requiredChainId !== probe.client.chain.id) {
    return 'unsupported'
  }

  const amountRaw = BigInt(amount)
  if (amountRaw === 0n) return 'payable'

  const balance = await Actions.token
    .getBalance(probe.client as never, {
      account: probe.account,
      token: currency as Address,
    })
    .then((value) => value.amount)
    .catch(() => undefined)
  if (balance === undefined) return 'unknownBalance'
  if (balance >= amountRaw) return 'payable'
  // A MACH-enabled charge is also payable from a MACH balance, but only without splits:
  // the MACH route takes a single transfer, so a split charge pays in its currency.
  if (methodDetails?.machineTokenEnabled === true && !methodDetails.splits?.length) {
    const machineTokenBalance = await MachineTokenCharge.getBalance(probe.client as never, {
      account: probe.account,
      chainId: requiredChainId ?? probe.client.chain?.id,
    })
    if (machineTokenBalance !== undefined && machineTokenBalance >= amountRaw) return 'payable'
  }
  return 'insufficientBalance'
}

function parseOptions<const schema extends z.ZodType>(
  schema: schema,
  rawOptions: unknown,
  allowedKeys: readonly string[],
): z.output<schema> {
  if (rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions)) {
    const unknownKeys = Object.keys(rawOptions).filter((key) => !allowedKeys.includes(key))
    if (unknownKeys.length)
      throw new Error(`Unsupported CLI method option(s): ${unknownKeys.join(', ')}`)
  }
  const result = schema.safeParse(rawOptions ?? {})
  if (result.success) return result.data
  const summary = result.error.issues
    .map((issue) => {
      const path = issue.path.length ? issue.path.join('.') : 'options'
      return `${path}: ${issue.message}`
    })
    .join(', ')
  throw new Error(`Invalid CLI options (${summary})`)
}

function assertChallengeChain(opts: {
  challenge: { request: Record<string, unknown> }
  clientChainId?: number | undefined
}) {
  const methodDetails = opts.challenge.request.methodDetails as
    | { chainId?: number | undefined }
    | undefined
  const requiredChainId = methodDetails?.chainId
  if (!requiredChainId || !opts.clientChainId || requiredChainId === opts.clientChainId) return
  const hint =
    requiredChainId === 4217
      ? ' Use --network mainnet or --rpc-url https://rpc.tempo.xyz.'
      : requiredChainId === 42431
        ? ' Use --network testnet or --rpc-url https://rpc.moderato.tempo.xyz.'
        : ''
  throw new Errors.IncurError({
    code: 'CHAIN_MISMATCH',
    message: `Challenge requires chainId ${requiredChainId}, but RPC is chainId ${opts.clientChainId}.${hint}`,
    exitCode: 2,
  })
}

function parseTokenList(value: string | undefined): Address[] | undefined {
  if (!value) return undefined
  return value
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean) as Address[]
}

function resolveAutoSwap(opts: {
  autoSwap?: boolean | undefined
  payWith?: string | undefined
  slippage?: number | undefined
  tokenIn?: string | undefined
}) {
  const tokenIn = parseTokenList(opts.tokenIn) ?? parseTokenList(opts.payWith)
  if (!opts.autoSwap && !tokenIn && opts.slippage === undefined) return undefined
  if (opts.autoSwap === false && !tokenIn && opts.slippage === undefined) return false
  if (opts.slippage !== undefined && (!Number.isFinite(opts.slippage) || opts.slippage < 0))
    throw new Error('Invalid CLI options (slippage: expected a non-negative number)')
  return {
    ...(tokenIn ? { tokenIn } : {}),
    ...(opts.slippage !== undefined ? { slippage: opts.slippage } : {}),
  }
}

function channelStateDir() {
  return path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
    'mppx',
    'channels',
  )
}

function readChannelCumulative(channelId: string): bigint | undefined {
  try {
    const raw = fs.readFileSync(path.join(channelStateDir(), channelId), 'utf-8').trim()
    return raw ? BigInt(raw) : undefined
  } catch {
    return undefined
  }
}

function writeChannelCumulative(channelId: string, cumulative: bigint): void {
  const dir = channelStateDir()
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, channelId), cumulative.toString(), 'utf-8')
}

function deleteChannelState(channelId: string): void {
  try {
    fs.unlinkSync(path.join(channelStateDir(), channelId))
  } catch {}
}

function tempoKeystorePath(): string {
  const platform = os.platform()
  if (platform === 'darwin')
    return path.join(os.homedir(), 'Library', 'Application Support', 'tempo', 'wallet', 'keys.toml')
  return path.join(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
    'tempo',
    'wallet',
    'keys.toml',
  )
}

interface TempoKeyEntry {
  wallet_type: string
  wallet_address: string
  chain_id: number
}

export function readTempoKeystore(): TempoKeyEntry[] {
  try {
    const raw = fs.readFileSync(tempoKeystorePath(), 'utf-8')
    const entries: TempoKeyEntry[] = []
    let current: Partial<TempoKeyEntry> | undefined
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '[[keys]]') {
        if (current?.wallet_address) entries.push(current as TempoKeyEntry)
        current = { wallet_type: 'local', wallet_address: '', chain_id: 0 }
        continue
      }
      if (!current) continue
      const m = trimmed.match(/^(\w+)\s*=\s*"?([^"]*)"?$/)
      if (!m) continue
      const [, key, value] = m
      if (key === 'wallet_type') current.wallet_type = value!
      else if (key === 'wallet_address') current.wallet_address = value!
      else if (key === 'chain_id') current.chain_id = Number.parseInt(value!, 10)
    }
    if (current?.wallet_address) entries.push(current as TempoKeyEntry)
    return entries
  } catch {
    return []
  }
}

export function resolveTempoAccount(accountName: string): TempoKeyEntry | undefined {
  const entries = readTempoKeystore()
  if (entries.length === 0) return undefined
  const suffix = accountName.slice('tempo:'.length)
  if (suffix === 'default' || suffix === '') return entries[0]
  const idx = Number.parseInt(suffix, 10)
  if (!Number.isNaN(idx) && idx >= 0 && idx < entries.length) return entries[idx]
  return undefined
}

let _tempoCliAvailable: boolean | undefined
function hasTempoCliSync(): boolean {
  if (_tempoCliAvailable !== undefined) return _tempoCliAvailable
  try {
    child.execFileSync('which', ['tempo'], { stdio: 'ignore' })
    _tempoCliAvailable = true
  } catch {
    _tempoCliAvailable = false
  }
  return _tempoCliAvailable
}

async function tempoCliSign(wwwAuth: string): Promise<string> {
  return new Promise((resolve, reject) => {
    child.execFile('tempo', ['mpp', 'sign', '--challenge', wwwAuth], (error, stdout, stderr) => {
      if (error) {
        const msg = stderr?.trim() || error.message
        reject(new Error(`tempo mpp sign failed: ${msg}`))
        return
      }
      const trimmed = stdout.trim()
      if (!trimmed) {
        reject(new Error('tempo mpp sign returned empty output'))
        return
      }
      resolve(trimmed)
    })
  })
}

function fallbackFromTempo(): string | undefined {
  const store = createDefaultStore()
  const currentDefault = store.get()
  if (!isTempoAccount(currentDefault)) return undefined
  if (hasTempoCliSync()) return undefined
  const platform = os.platform()
  if (platform === 'darwin') {
    try {
      const stdout = child.execFileSync('security', ['dump-keychain'], { encoding: 'utf-8' })
      const mppxAccounts: string[] = []
      for (const block of stdout.split('keychain:')) {
        const serviceMatch = block.match(/"svce"<blob>="([^"]*)"/)
        const accountMatch = block.match(/"acct"<blob>="([^"]*)"/)
        if (serviceMatch?.[1] === packageName && accountMatch?.[1])
          mppxAccounts.push(accountMatch[1])
      }
      if (mppxAccounts.length > 0) {
        store.set(mppxAccounts[0]!)
        return mppxAccounts[0]!
      }
    } catch {}
  }
  return undefined
}
