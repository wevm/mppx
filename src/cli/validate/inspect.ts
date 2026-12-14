import { Cli, z } from 'incur'
import { formatUnits } from 'viem'

import * as Challenge from '../../Challenge.js'
import * as Constants from '../../Constants.js'
import * as Credential from '../../Credential.js'
import * as Https from '../../internal/https.js'
import * as PaymentReplay from '../../internal/PaymentReplay.js'
import * as Receipt from '../../Receipt.js'
import { chainId as tempoChains, decimals, tokens } from '../../tempo/internal/defaults.js'
import { malformedCredential, validateChallengeFields } from '../../validation/challenge.js'
import { fetchWithTimeout, isValidAddress, isValidIntegerAmount } from '../../validation/helpers.js'
import { confirm, isAgentEnvironment, pc } from '../utils.js'
import { createTestnetCredential } from './payment.js'

type Step = {
  elapsedMs: number
  probe: string
  status: number | null
  receipt: boolean
  fix?: string
}

const inspect = Cli.create('inspect', {
  mcp: false,
  description:
    'Inspect payment offers without paying by default. Only Moderato test payments are supported.',
  args: z.object({ url: z.string().describe('Full URL of a paid endpoint (GET by default)') }),
  options: z.object({
    body: z.string().optional().describe('Send a JSON POST. Each probe repeats the request.'),
    failures: z
      .boolean()
      .default(false)
      .describe('Send four invalid Credentials without prompting'),
    payTestnet: z
      .boolean()
      .default(false)
      .describe('Pay one Tempo Moderato charge with a new faucet-funded wallet'),
    replay: z
      .boolean()
      .default(false)
      .describe(
        'After --pay-testnet succeeds, resend the same Credential once to test replay protection',
      ),
    offer: z.number().int().positive().default(1).describe('Offer to probe, numbered from 1'),
    outputJson: z
      .boolean()
      .default(false)
      .describe('Print a redacted JSON report without prompting'),
  }),
  alias: { outputJson: 'j' },
  async run(c) {
    const { body, failures, offer, payTestnet, replay } = c.options
    const json =
      c.options.outputJson || isAgentEnvironment() || (c.formatExplicit && c.format === 'json')
    const method = body === undefined ? 'GET' : 'POST'
    const timeline: Step[] = []
    const offers: ReturnType<typeof describeOffer>[] = []
    const url = URL.canParse(c.args.url) ? new URL(c.args.url) : undefined
    const interactive = !json && process.stdin.isTTY && process.stdout.isTTY

    let payment = 'not attempted'
    let outcome = 'inspected'
    let originalReceipt: string | null = null

    function record(result: Omit<Step, 'elapsedMs'>, start = performance.now()) {
      const step = { ...result, elapsedMs: Math.round(performance.now() - start) }
      timeline.push(step)
      if (json) return
      console.log(
        `${timeline.length}. ${step.status ? method + ' · ' : ''}${step.probe} → ${step.status ?? (step.fix ? 'stopped' : 'ready')} · ${step.elapsedMs} ms${step.receipt ? ' · Receipt present' : ''}`,
      )
      if (step.fix) console.log(pc.red(`   Fix: ${step.fix}`))
    }

    async function request(
      probe: string,
      headers: Record<string, string> = {},
      phase: 'probe' | 'pay' | 'replay' = 'probe',
    ) {
      const start = performance.now()
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        record(
          {
            probe,
            status: null,
            receipt: false,
            fix: 'Use a full HTTP(S) URL without embedded credentials.',
          },
          start,
        )
        return []
      }
      let response: Response
      try {
        Https.assertSecureUrl(url)
        if (body !== undefined) headers['Content-Type'] = 'application/json'
        response = await fetchWithTimeout(url, { method, body: body ?? null, headers })
      } catch {
        record(
          {
            probe,
            status: null,
            receipt: false,
            fix: 'Check connectivity and use the final HTTPS URL (HTTP only on loopback). Redirects are not followed.',
          },
          start,
        )
        return []
      }
      // Never buffer, print or follow links from an untrusted response body.
      void response.body?.cancel().catch(() => {})
      const { status } = response
      const receipt = response.headers.has(Constants.Headers.paymentReceipt)
      const step: Omit<Step, 'elapsedMs'> = { probe, status, receipt }
      const initial = timeline.length === 0
      let challenges: Challenge.Challenge[] = []
      if (phase === 'pay') {
        if (!response.ok)
          step.fix =
            'Check the Moderato transaction and server logs before retrying. No second payment was attempted.'
        else if (!hasValidReceipt(response))
          step.fix =
            'Return a successful Tempo Payment-Receipt with a transaction hash and timestamp.'
        else {
          payment = 'testnet Receipt parsed'
          originalReceipt = response.headers.get(Constants.Headers.paymentReceipt)
        }
      } else if (
        phase === 'replay' &&
        response.ok &&
        originalReceipt &&
        response.headers.get(Constants.Headers.paymentReceipt) === originalReceipt &&
        selected &&
        PaymentReplay.applies(new Request(url, { method }), selected)
      ) {
        // One repeat can return the original Receipt without settling again.
        outcome =
          'original Receipt returned (possible payment recovery; replay protection inconclusive)'
      } else if (phase === 'replay' && (receipt || response.ok)) {
        step.fix =
          'Reject a reused Credential before serving the resource. Persist replay protection across requests.'
      } else if (receipt) step.fix = 'Issue a Payment-Receipt only after verifying payment.'
      else if (status !== 402) step.fix = diagnose(status, initial)
      else {
        try {
          challenges = Challenge.fromResponseList(response)
          const decoded = challenges.map((challenge) => describeOffer(challenge, url.hostname))
          if (initial) offers.push(...decoded)
          if (
            decoded.length === 0 ||
            Challenge.countUnsupportedCredentialHeaders(
              response.headers.get(Constants.Headers.wwwAuthenticate),
            )
          )
            step.fix =
              'Use a valid Payment method and omit header or set it to Payment-Authorization.'
          else if (decoded.some((item) => item.errors.length))
            step.fix = initial
              ? 'Correct the invalid offers below.'
              : 'Return a valid, unexpired Challenge so the client can retry.'
        } catch {
          step.fix =
            'Return WWW-Authenticate: Payment with id, realm, method, intent and a base64url JSON request.'
        }
      }
      record(step, start)
      return step.fix ? [] : challenges
    }

    const invalidFlags = (replay && !payTestnet) || (payTestnet && failures)
    if (invalidFlags)
      record({
        probe: 'options',
        status: null,
        receipt: false,
        fix: 'Use --replay with --pay-testnet. Run --failures separately without payment.',
      })
    const challenges = invalidFlags ? [] : await request('no Credential')
    if (!json) offers.forEach(printOffer)
    const selected = challenges[offer - 1]
    if (challenges.length && !selected)
      record({
        probe: 'select offer',
        status: null,
        receipt: false,
        fix: `Choose --offer between 1 and ${offers.length}.`,
      })
    if (selected && payTestnet) {
      const start = performance.now()
      let credential: string | undefined
      try {
        credential = await createTestnetCredential(selected)
        if (!credential)
          record(
            {
              probe: 'testnet only',
              status: null,
              receipt: false,
              fix: 'Select a positive tempo/charge offer on Moderato (chain 42431). No other network or method is allowed.',
            },
            start,
          )
      } catch {
        record(
          {
            probe: 'prepare testnet payment',
            status: null,
            receipt: false,
            fix: 'Check that the offer is unexpired, supports pull payment and uses a faucet-funded Moderato token.',
          },
          start,
        )
      }
      if (credential) {
        record({ probe: 'prepare testnet payment', status: null, receipt: false }, start)
        const header = Challenge.credentialHeader(selected)
        payment = 'testnet outcome unknown'
        await request('submit testnet Credential', { [header]: credential }, 'pay')
        outcome = 'testnet payment accepted'
        if (replay && !timeline.at(-1)?.fix) {
          outcome = 'replay rejected'
          await request('replay same Credential', { [header]: credential }, 'replay')
        }
      }
    } else if (
      selected &&
      (failures ||
        (interactive &&
          (await confirm(`Send four invalid Credentials for offer ${offer} (repeats ${method})?`))))
    ) {
      const header = Challenge.credentialHeader(selected)
      outcome = 'invalid Credentials rejected'
      let cases: ReturnType<typeof failureCases> | undefined
      try {
        cases = failureCases(selected)
      } catch {
        record({
          probe: 'encode Credential',
          status: null,
          receipt: false,
          fix: 'Check the Challenge request for values that cannot be encoded as canonical JSON.',
        })
      }
      for (const [probe, value] of cases ?? []) {
        const retry = await request(probe, { [header]: value })
        // Don't keep hitting an endpoint that accepts an invalid Credential or fails to respond.
        if (!retry.length) break
      }
    }

    const failed = timeline.some((step) => step.fix)
    const testedOffer = selected && timeline.length > 1 ? offer : undefined
    if (failed) outcome = 'failed'
    if (json)
      console.log(
        JSON.stringify(
          {
            method,
            offers,
            timeline,
            outcome,
            payment,
            testedOffer,
          },
          null,
          2,
        ),
      )
    else {
      console.log(
        `Outcome: ${outcome}. ${payment === 'not attempted' ? 'No payment attempted' : payment}.`,
      )
      if (!failed && !testedOffer && !interactive)
        console.log('Use --failures to test how this endpoint rejects invalid Credentials.')
    }
    if (failed) process.exitCode = 1
  },
})

export default inspect

function hasValidReceipt(response: Response) {
  try {
    const receipt = Receipt.fromResponse(response)
    return (
      receipt.method === 'tempo' &&
      /^0x[0-9a-f]{64}$/i.test(receipt.reference) &&
      Number.isFinite(Date.parse(receipt.timestamp))
    )
  } catch {
    return false
  }
}

/** A rejection demonstrates only that the request failed, not which check the server ran. */
function failureCases(challenge: Challenge.Challenge) {
  const emptyProof = (echo: Challenge.Challenge) =>
    Credential.serialize({ challenge: echo, payload: {} })
  return [
    ['malformed Credential', malformedCredential],
    ['empty proof', emptyProof(challenge)],
    ['tampered Challenge id', emptyProof({ ...challenge, id: `${challenge.id}x` })],
    ['expired Challenge echo', emptyProof({ ...challenge, expires: new Date(0).toISOString() })],
  ] as const
}

const symbols = new Map([
  [tokens.pathUsd.toLowerCase(), 'pathUSD'],
  [tokens.usdc.toLowerCase(), 'USDC.e'],
  [tokens.ousd.toLowerCase(), 'OUSD'],
])

// Check details, hints and labels aren't a redaction boundary. Emit only our own text.
const fixes = new Map([
  ['Challenge has expiration', 'Set an ISO 8601 expires timestamp.'],
  ['Challenge expires in the future', 'Issue a new Challenge with a future expiration.'],
  ['Challenge has realm', 'Set the realm to the server hostname.'],
  ['Realm matches server hostname', 'Set the realm to the hostname or its parent domain.'],
  ['Valid recipient address', 'Set a valid recipient address or configure supported splits.'],
  ['Valid currency address', 'Set currency to a token contract address.'],
  ['Valid currency code', 'Set currency to a three-letter currency code.'],
  ['Amount is valid integer string', 'request.amount must be a string of digits in base units.'],
  ['Has networkId', 'Set methodDetails.networkId to your Stripe network profile ID.'],
  ['Has paymentMethodTypes', 'List the supported methodDetails.paymentMethodTypes.'],
  ['Has chainId', 'Set methodDetails.chainId to a positive chain ID.'],
])

/** Only project bounded, typed payment fields. Never include raw check details or upstream text. */
function describeOffer(challenge: Challenge.Challenge, host: string) {
  const { amount, currency, recipient, methodDetails } = challenge.request
  const chainId = (methodDetails as { chainId?: unknown } | undefined)?.chainId
  const checks = validateChallengeFields([challenge], host)
  const atomic =
    typeof amount === 'string' && amount.length <= 78 && isValidIntegerAmount(amount)
      ? amount
      : undefined
  const expires = challenge.expires ? new Date(challenge.expires).toISOString() : undefined
  const token = typeof currency === 'string' ? currency.toLowerCase() : undefined
  let price: string | undefined
  if (atomic && challenge.method === 'stripe' && token === 'usd') {
    const cents = atomic.padStart(3, '0')
    price = `$${cents.slice(0, -2)}.${cents.slice(-2)} USD`
  } else if (
    atomic &&
    challenge.method === 'tempo' &&
    (chainId === tempoChains.mainnet || chainId === tempoChains.testnet)
  ) {
    const symbol = token && symbols.get(token)
    if (symbol) price = `${formatUnits(BigInt(atomic), decimals)} ${symbol}`
  }
  const messages = (severity: 'fail' | 'warn') =>
    checks
      .filter((check) => check.severity === severity)
      .map((check) => fixes.get(check.label) ?? 'Check the required Challenge fields.')
  return {
    method: Object.values(Constants.Methods).find((name) => name === challenge.method) ?? 'custom',
    intent: Object.values(Constants.Intents).find((name) => name === challenge.intent) ?? 'custom',
    amount: atomic,
    price,
    currency:
      typeof currency === 'string' && (isValidAddress(currency) || /^[a-z]{3}$/i.test(currency))
        ? currency
        : undefined,
    chainId: typeof chainId === 'number' && Number.isSafeInteger(chainId) ? chainId : undefined,
    recipient:
      typeof recipient === 'string' && isValidAddress(recipient)
        ? `${recipient.slice(0, 6)}…${recipient.slice(-4)}`
        : undefined,
    expires,
    header: Challenge.credentialHeader(challenge),
    errors: messages('fail'),
    warnings: messages('warn'),
  }
}

function printOffer(offer: ReturnType<typeof describeOffer>, index: number) {
  const { method, intent, price, amount, currency, chainId, recipient, expires, header } = offer
  console.log(pc.bold(`   Offer ${index + 1} · ${method}/${intent}`))
  console.log(
    '   ' +
      [
        price ?? (amount && `${amount} base units`),
        !price && currency,
        chainId && `chain ${chainId}`,
        recipient && `to ${recipient}`,
      ]
        .filter(Boolean)
        .join(' · '),
  )
  console.log(`   ${header}${expires ? ` · expires ${expires}` : ''}`)
  for (const fix of offer.errors) console.log(pc.red(`   Fix: ${fix}`))
  for (const warning of offer.warnings) console.log(pc.yellow(`   Tip: ${warning}`))
}

function diagnose(status: number, initial: boolean) {
  if (status >= 200 && status < 300)
    return initial
      ? 'Check the route and enable payment middleware before the handler.'
      : 'The endpoint returned success for an invalid Credential. Verify payment before serving the resource.'
  if (status === 401 || status === 403)
    return 'Check whether authentication blocks access to the payment gate.'
  if (status === 429) return 'Wait for the rate limit to reset before probing again.'
  if (initial && (status === 400 || status === 422))
    return 'Check the query parameters or supply a valid JSON POST with --body.'
  if (status >= 500)
    return 'Check server logs. Catch verification errors and return 402 with a retry Challenge.'
  return 'Check the target route. Expect 402 with a WWW-Authenticate: Payment Challenge.'
}
