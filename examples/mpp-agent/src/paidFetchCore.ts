import { Credential, Receipt } from 'mppx'
import { TxEnvelopeTempo } from 'ox/tempo'
import { decodeFunctionData, keccak256, pad, parseAbi, type Address, type Hex } from 'viem'

import { config } from './config.ts'
import { emit, truncate, type Events, type Run, type Status } from './events.ts'
import { blockedHost as defaultBlockedHost, checkPayment, type Kind } from './policy.ts'

export type CallResult = {
  callId?: string
  status: Status
  httpStatus: number
  host: string
  text: string
  reason?: string
  costUsd?: number
  costIsQuote?: boolean // costUsd: charged on chain, or the quote if unknown
  location?: string
  retryAfter?: string
} // response headers async jobs need (HTTP 202 + Location / Retry-After)

/** Optional tags for the polls and result fetch of a wait_for job (see src/jobs.ts). */
export type JobTag = Pick<Events['call.started'], 'jobId' | 'poll' | 'role'>

export type ReceiptLog = {
  address?: string
  transactionHash: Hex
  topics: readonly Hex[]
  data: Hex
}

export type TransactionReceiptLike = {
  status?: 'success' | 'reverted' | 'pending'
  logs: readonly ReceiptLog[]
}

export type ExpectedTransfer = {
  token: string
  to: string
  amount: bigint
  memo?: string
}

export type PaymentBinding = {
  kind: 'push' | 'pull' | 'proof'
  expectedTxHash?: Hex
  expectedTransfers: ExpectedTransfer[]
  minAtomicAmount: bigint
}

export type PreparedPaymentLike = {
  challenge: {
    id: string
    realm?: string
    request: Record<string, unknown>
  }
  createCredential: () => Promise<string>
  pay: () => Promise<Response>
}

export type PreparedRequestLike = {
  payment?: PreparedPaymentLike
  request: { url: string }
  response: Response
}

export type PaidFetchDeps = {
  getMppx: () => {
    prepareRequest: (url: string, init: RequestInit) => Promise<PreparedRequestLike>
  }
  walletAddress: Address
  getTransactionReceipt: (args: { hash: Hex }) => Promise<TransactionReceiptLike>
  ensureActive: () => Promise<void>
  allowance: () => Promise<{ remainingUsd: number } | null>
  walletSnapshot: () => Promise<{
    balanceUsd: number
    allowanceUsd?: number
    allowanceLimitUsd?: number
    allowanceExpiresAt?: string
  }>
  BlockedError: new (message?: string) => Error
  blockedHost?: (hostname: string) => Promise<string | null>
  fetchFn?: typeof fetch
  token?: string
  tokenDecimals?: number
  explorer?: string
  receiptRetryAttempts?: number
  receiptRetryDelayMs?: number
  attributed?: Set<string>
}

const TRANSFER: Hex = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const TIP20_TRANSFER_ABI = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function transferWithMemo(address to, uint256 amount, bytes32 memo)',
])
const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve())

/**
 * Parse a challenge's base-10 non-negative integer atomic amount, or return null if malformed.
 */
export function parseAtomicAmount(raw: unknown): bigint | null {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null
  return BigInt(raw)
}

/**
 * Extract the settlement mode, expected transaction hash (when deterministic), and signed
 * transfer calls from a serialized MPP credential.
 */
export function parseCredential(credential: string, minAtomicAmount: bigint): PaymentBinding {
  try {
    const { payload } = Credential.deserialize<{
      type?: string
      hash?: string
      signature?: string
    }>(credential)
    if (payload.type === 'proof')
      return { kind: 'proof', expectedTransfers: [], minAtomicAmount: 0n }
    if ((payload.type === 'hash' || payload.type === 'zone') && typeof payload.hash === 'string') {
      return {
        kind: 'push',
        expectedTxHash: /^0x[0-9a-fA-F]{64}$/.test(payload.hash)
          ? (payload.hash.toLowerCase() as Hex)
          : undefined,
        expectedTransfers: [],
        minAtomicAmount,
      }
    }
    if (payload.type === 'transaction' && typeof payload.signature === 'string') {
      const serialized = payload.signature as TxEnvelopeTempo.Serialized
      const expectedTransfers: ExpectedTransfer[] = []
      let expectedTxHash: Hex | undefined
      if (serialized.startsWith(TxEnvelopeTempo.serializedType)) {
        try {
          const tx = TxEnvelopeTempo.deserialize(serialized)
          for (const call of tx.calls ?? []) {
            if (!call.to || !call.data) continue
            try {
              const decoded = decodeFunctionData({
                abi: TIP20_TRANSFER_ABI,
                data: call.data,
              })
              if (decoded.functionName === 'transfer') {
                expectedTransfers.push({
                  token: call.to.toLowerCase(),
                  to: decoded.args[0].toLowerCase(),
                  amount: decoded.args[1],
                })
              } else if (decoded.functionName === 'transferWithMemo') {
                expectedTransfers.push({
                  token: call.to.toLowerCase(),
                  to: decoded.args[0].toLowerCase(),
                  amount: decoded.args[1],
                  memo: decoded.args[2].toLowerCase(),
                })
              }
            } catch {
              // ignore non-transfer calls
            }
          }
          if (
            tx.signature &&
            tx.feePayerSignature !== null &&
            TxEnvelopeTempo.serialize(tx) === serialized
          ) {
            expectedTxHash = keccak256(serialized).toLowerCase() as Hex
          }
        } catch {
          // leave expectedTxHash / expectedTransfers empty if envelope cannot be decoded
        }
      }
      return { kind: 'pull', expectedTxHash, expectedTransfers, minAtomicAmount }
    }
  } catch {
    // fall through to conservative pull binding
  }
  return { kind: 'pull', expectedTransfers: [], minAtomicAmount }
}

/** A payment-auth problem (application/problem+json from paymentauth.org) in a response body, if any. */
function paymentProblem(
  text: string,
): { type: string; detail?: string; title?: string } | undefined {
  try {
    const j = JSON.parse(text)
    return typeof j?.type === 'string' && j.type.includes('paymentauth.org/problems/')
      ? j
      : undefined
  } catch {
    return undefined
  }
}

const fundsMayHaveMoved = Symbol.for('mppx.client.fundsMayHaveMoved')
const moved = (err: unknown) =>
  typeof err === 'object' &&
  err !== null &&
  (err as { [fundsMayHaveMoved]?: true })[fundsMayHaveMoved] === true
const REDIRECT = new Set([301, 302, 303, 307, 308])

/**
 * Create a `paidFetch` function bound to the supplied wallet, chain, and mppx dependencies.
 */
export function createPaidFetch(deps: PaidFetchDeps) {
  const attributed = deps.attributed ?? new Set<string>()
  const checkHost = deps.blockedHost ?? defaultBlockedHost
  const fetchFn = deps.fetchFn ?? fetch
  const tokenDecimals = deps.tokenDecimals ?? config.decimals
  const explorer = deps.explorer ?? config.explorer
  const maxAttempts = deps.receiptRetryAttempts ?? 6
  const retryDelayMs = deps.receiptRetryDelayMs ?? 1000

  /**
   * Sum the wallet's outgoing token transfers in the receipt's transaction.
   * The Tempo Wallet is the user's own wallet, so other spending must never be counted as the agent's:
   * without a receipt tx, the charge stays unknown and the caller counts the quote.
   */
  async function findCharges(txHash?: Hex) {
    if (!txHash) return { usd: undefined, hashes: [] as Hex[] }
    const from = pad(deps.walletAddress).toLowerCase() as Hex
    for (let attempt = 0; attempt < maxAttempts; attempt++, await sleep(retryDelayMs)) {
      const logs: readonly ReceiptLog[] = await deps
        .getTransactionReceipt({ hash: txHash })
        .then((r) => r.logs)
        .catch(() => [])
      const mine = logs.filter(
        (l) =>
          l.topics[0] === TRANSFER &&
          l.topics[1]?.toLowerCase() === from &&
          !attributed.has(l.transactionHash),
      )
      if (!mine.length) continue
      const hashes = [...new Set(mine.map((l) => l.transactionHash))]
      hashes.forEach((h) => attributed.add(h)) // includes any fee-manager transfer in the same tx
      return {
        usd: mine.reduce((s, l) => s + Number(BigInt(l.data)) / 10 ** tokenDecimals, 0),
        hashes,
      }
    }
    return { usd: undefined, hashes: txHash ? [txHash] : ([] as Hex[]) }
  }

  /**
   * The paid response may be a redirect to the result. Follow it as a new request with no payment
   * credential, and refuse anything that is not https or that the host policy blocks.
   */
  async function followResult(
    res: Response,
    method: string,
    signal?: AbortSignal,
  ): Promise<Response> {
    let current = res
    for (let hop = 0; hop < 5 && REDIRECT.has(current.status); hop++) {
      const loc = current.headers.get('location')
      if (!loc || !URL.canParse(loc, current.url)) break
      const next = new URL(loc, current.url)
      if (next.protocol !== 'https:') throw new deps.BlockedError('paid redirect left https')
      const why = await checkHost(next.hostname)
      if (why) throw new deps.BlockedError(why)
      const nextMethod = current.status === 307 || current.status === 308 ? method : 'GET'
      current = await fetchFn(next, { method: nextMethod, redirect: 'manual', signal })
    }
    return current
  }

  return async function paidFetch(
    run: Run,
    ctx: { step: number; kind: Kind; reason: string; job?: JobTag },
    url: string,
    init: RequestInit = {},
  ): Promise<CallResult> {
    const callId = String(++(run.parent ?? run).calls), // shared with sub-agents: one call table per run
      t0 = Date.now(),
      method = (init.method ?? 'GET').toUpperCase()
    const host = URL.canParse(url) ? new URL(url).host : url
    const body = typeof init.body === 'string' ? init.body : ''
    emit(run, 'call.started', {
      callId,
      step: ctx.step,
      kind: ctx.kind,
      method,
      url,
      host,
      reason: ctx.reason,
      requestExcerpt: truncate(body, 1500),
      ...ctx.job,
    })
    const headers = new Headers(init.headers)
    if (body && !headers.has('content-type')) headers.set('content-type', 'application/json') // also on the paid retry
    const svc = (run.spent.byService[host] ??= { calls: 0, spentUsd: 0 })
    svc.calls++
    const finish = (
      status: Status,
      httpStatus: number,
      text: string,
      extra: Partial<CallResult> = {},
    ): CallResult => {
      emit(run, 'call.finished', {
        callId,
        status,
        httpStatus,
        latencyMs: Date.now() - t0,
        responseBytes: Buffer.byteLength(text),
        responseExcerpt: truncate(text, 1500),
      })
      return { callId, status, httpStatus, host, text, ...extra }
    }
    const jobHeaders = (h: Headers) => ({
      location: h.get('location') ?? undefined,
      retryAfter: h.get('retry-after') ?? undefined,
    })
    let quotedUsd = 0
    let sent = false
    let counted = false
    const countSpend = (usd: number, hashes: Hex[] = []) => {
      if (counted) return
      counted = true
      Object.assign(run.spent, {
        totalUsd: run.spent.totalUsd + usd,
        payments: run.spent.payments + 1,
      })
      run.spent[ctx.kind] += usd
      svc.spentUsd += usd
      emit(run, 'call.paid', {
        callId,
        chargedUsd: usd,
        txHashes: hashes,
        explorerUrls: hashes.map((h) => `${explorer}/tx/${h}`),
      })
    }
    try {
      // A dead connection must not hang a run: give each call (including its paid retry) a hard deadline.
      const signal = init.signal ?? AbortSignal.timeout(config.callTimeoutMs)
      const prepared = await deps.getMppx().prepareRequest(url, {
        ...init,
        method,
        headers,
        signal,
      })
      const payment = prepared.payment
      if (!payment)
        return finish(
          prepared.response.status >= 400 ? 'failed' : 'free',
          prepared.response.status,
          await prepared.response.text(),
          jobHeaders(prepared.response.headers),
        )

      const req = payment.challenge.request as {
        amount: string
        currency: string
        recipient?: string
        methodDetails?: { chainId?: number; feePayer?: boolean }
      }
      // Always scale atomic units using the locally configured token decimals, never a server-supplied field.
      const atomicAmount = parseAtomicAmount(req.amount)
      quotedUsd = atomicAmount === null ? Number.NaN : Number(atomicAmount) / 10 ** tokenDecimals
      emit(run, 'call.challenge', {
        callId,
        quotedUsd,
        currency: req.currency,
        chainId: req.methodDetails?.chainId,
        recipient: req.recipient,
        feePayer: !!req.methodDetails?.feePayer,
      })
      // prepareRequest follows redirects. Policy has to see the URL that actually asked to be paid.
      const target = new URL(prepared.request.url)
      const blocked = target.protocol === 'https:' ? await checkHost(target.hostname) : 'not https'
      // The chain enforces the access key's limit anyway; checking first turns a failed payment into a clear "blocked".
      const left = (await deps.allowance().catch(() => null))?.remainingUsd
      const policy = blocked
        ? { decision: 'deny' as const, reason: blocked }
        : atomicAmount === null
          ? { decision: 'deny' as const, reason: 'invalid payment quote' }
          : left !== undefined && quotedUsd > left + 1e-9
            ? {
                decision: 'deny' as const,
                reason: `quote $${quotedUsd} exceeds the $${left.toFixed(4)} left on this agent's Tempo Wallet allowance (pnpm run setup -- --reauthorize)`,
              }
            : checkPayment(
                {
                  quotedUsd,
                  chainId: req.methodDetails?.chainId,
                  currency: req.currency,
                  host: target.host,
                  path: target.pathname,
                  kind: ctx.kind,
                },
                run.spent,
                run.budget,
              )
      emit(run, 'call.policy', { callId, ...policy })
      if (policy.decision === 'deny')
        return finish('blocked', 402, `blocked by policy: ${policy.reason}`, {
          reason: policy.reason,
        })

      await deps.ensureActive() // register the access key on chain first (once); fee-sponsored payments need it
      // Create and inspect the credential before dispatching it so any lost response after dispatch still counts.
      const credential = await payment.createCredential()
      const binding = parseCredential(credential, atomicAmount!)
      if (binding.kind === 'push') sent = true
      let paid: Response
      try {
        paid = await payment.pay()
        if (binding.kind !== 'proof') sent = true
      } catch (err) {
        if (binding.kind === 'pull' && !(err instanceof deps.BlockedError)) sent = true
        throw err
      }
      const res = await followResult(paid, method, signal)
      const text = await res.text()
      const receiptHeader = res.headers.get('payment-receipt')
      // Rejected, not settled: the server refused the pull credential (still 402, or a verification-failed problem)
      // and sent no receipt. Nothing was charged, so count $0 and no payment.
      const problem = paymentProblem(text)
      if (
        !receiptHeader &&
        binding.kind !== 'push' &&
        (res.status === 402 || problem?.type.endsWith('/verification-failed'))
      ) {
        const why = (
          problem?.detail ??
          problem?.title ??
          `HTTP ${res.status} with no payment receipt`
        ).split('\n')[0]
        return finish('failed', res.status, text, { reason: `payment not accepted: ${why}` })
      }
      const ref = receiptHeader ? Receipt.deserialize(receiptHeader).reference : undefined
      const charge = await findCharges(
        /^0x[0-9a-fA-F]{64}$/.test(ref ?? '') ? (ref as Hex) : undefined,
      )
      const chargedUsd = charge.usd ?? quotedUsd // accepted but no on-chain evidence yet: count the quote, to be safe
      countSpend(chargedUsd, charge.hashes)
      emit(run, 'wallet.balance', {
        ...(await deps.walletSnapshot()),
        spentUsd: run.spent.totalUsd,
        spentInferenceUsd: run.spent.llm,
        spentToolsUsd: run.spent.http,
        payments: run.spent.payments,
      })
      return finish(res.ok ? 'paid' : 'paid_failed', res.status, text, {
        costUsd: chargedUsd,
        costIsQuote: charge.usd === undefined,
        ...jobHeaders(res.headers),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // A throw after the payment was sent must still count, or a retry can spend past the budget.
      if ((sent || moved(err)) && !counted) {
        countSpend(quotedUsd)
        const snap = await deps.walletSnapshot().catch(() => null)
        if (snap)
          emit(run, 'wallet.balance', {
            ...snap,
            spentUsd: run.spent.totalUsd,
            spentInferenceUsd: run.spent.llm,
            spentToolsUsd: run.spent.http,
            payments: run.spent.payments,
          })
        return finish('paid_failed', 0, msg, {
          costUsd: quotedUsd,
          costIsQuote: true,
          reason: msg,
        })
      }
      return finish(err instanceof deps.BlockedError ? 'blocked' : 'failed', 0, msg, {
        reason: msg,
      })
    }
  }
}
