import { Cli, z } from 'incur'
import { formatUnits } from 'viem'
import { usdc } from 'viem/tokens'

import * as Challenge from '../../Challenge.js'
import * as ProofRealm from '../../client/internal/ProofRealm.js'
import * as Constants from '../../Constants.js'
import * as Credential from '../../Credential.js'
import * as Currency from '../../Currency.js'
import * as Https from '../../internal/https.js'
import * as PaymentReplay from '../../internal/PaymentReplay.js'
import * as Receipt from '../../Receipt.js'
import { chainId as tempoChains, decimals, tokens } from '../../tempo/internal/defaults.js'
import { malformedCredential, validateChallengeFields } from '../../validation/challenge.js'
import { fetchWithTimeout, isValidAddress, isValidIntegerAmount } from '../../validation/helpers.js'
import { confirm, isAgentEnvironment, pc } from '../utils.js'
import { diagnoseRequest } from './diagnostics.js'
import { createTestnetCredential } from './payment.js'

type Step = {
  elapsedMs: number
  probe: string
  status: number | null
  receipt: boolean
  diagnostic?: Awaited<ReturnType<typeof diagnoseRequest>>
  fix?: string
}

const inspect = Cli.create('inspect', {
  mcp: false,
  description:
    'Inspect payment offers without paying by default. Only Moderato test payments are supported.',
  args: z.object({ url: z.string().describe('Full URL of a paid endpoint (GET by default)') }),
  options: z.object({
    code: z.boolean().default(false).describe('Print a redacted JavaScript request template'),
    details: z
      .boolean()
      .default(false)
      .describe('Show each offer separately with exact expiration and Credential header'),
    openapi: z
      .boolean()
      .default(false)
      .describe('Check same-origin /openapi.json for request errors'),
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

    let retried = false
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
      if (step.diagnostic) console.log('   ' + step.diagnostic.message)
      if (step.fix) console.log(pc.red(`   Fix: ${step.fix}`))
    }

    async function request(
      probe: string,
      headers: Record<string, string> = {},
      phase: 'initial' | 'retry' | 'probe' | 'pay' | 'replay' = 'probe',
    ): Promise<Challenge.Challenge[]> {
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
        response = await fetchWithTimeout(
          url,
          {
            method,
            body: body ?? null,
            headers,
          },
          undefined,
          'manual',
        )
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

      const { status } = response
      const receipt = response.headers.has(Constants.Headers.paymentReceipt)
      const step: Omit<Step, 'elapsedMs'> = { probe, status, receipt }
      const initial = phase === 'initial' || phase === 'retry'
      if (initial && !receipt && status !== 402) {
        const diagnostic = await diagnoseRequest(response, url, method, c.options.openapi)
        step.diagnostic = diagnostic
        record(step, start)
        const fields = diagnostic.fields
        if (
          interactive &&
          !retried &&
          !failures &&
          !payTestnet &&
          method === 'GET' &&
          fields?.length === 1
        ) {
          const field = fields[0]!
          const value = diagnostic.example
          if (
            value &&
            !url.searchParams.has(field.name) &&
            (await confirm('Retry this unpaid GET with ' + field.name + '=' + value + '?'))
          ) {
            url.searchParams.set(field.name, value)
            retried = true
            return request('retry with example', {}, 'retry')
          }
        }
        outcome =
          diagnostic.code === 'access_granted'
            ? 'free'
            : fields?.length
              ? 'needs_input'
              : 'not_inspected'
        return []
      }
      void response.body?.cancel().catch(() => {})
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
      else if (status !== 402) step.fix = diagnose(status)
      else {
        try {
          challenges = Challenge.fromResponseList(response)
          const decoded = challenges.map((challenge) => describeOffer(challenge, url, payTestnet))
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
    const challenges = invalidFlags ? [] : await request('no Credential', {}, 'initial')
    if (!json) printOffers(offers, challenges, c.options.details)
    const snippet = c.options.code && challenges.length ? requestCode(method) : undefined
    if (snippet && !json) console.log('\n' + snippet + '\n')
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
    const testedOffer = selected && timeline.length > (retried ? 2 : 1) ? offer : undefined
    if (failed) outcome = 'failed'
    const diagnostic = timeline.at(-1)?.diagnostic
    const unsuccessful =
      failed ||
      (diagnostic !== undefined && (outcome !== 'free' || failures || payTestnet || offer !== 1))
    if (json)
      console.log(
        JSON.stringify(
          {
            method,
            code:
              diagnostic?.code ??
              (failed
                ? 'check_failed'
                : offers.some((o) => o.realmMismatch)
                  ? 'realm_mismatch'
                  : 'ok'),
            parameter: diagnostic?.parameter,
            retryable: diagnostic?.fields?.length ? method === 'GET' : undefined,
            snippet,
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
      if (!failed && !testedOffer && !interactive && selected)
        console.log('Use --code for JavaScript or --failures to test your own endpoint.')
    }
    if (unsuccessful) process.exitCode = 1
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
  [
    'Realm matches server hostname',
    'Realm differs from the host and its parent domains. Set the realm to the hostname for compatibility.',
  ],
  [
    'Untrusted proof realm',
    'The Tempo client requires the exact hostname or an explicit trusted realm for proofs and sessions.',
  ],
  ['Valid recipient address', 'Set a valid recipient address or configure supported splits.'],
  ['Valid currency address', 'Set currency to a token contract address.'],
  ['Valid currency code', 'Set currency to a three-letter currency code.'],
  ['Amount is valid integer string', 'request.amount must be a string of digits in base units.'],
  ['Has networkId', 'Set methodDetails.networkId to your Stripe network profile ID.'],
  ['Has paymentMethodTypes', 'List the supported methodDetails.paymentMethodTypes.'],
  ['Has chainId', 'Set methodDetails.chainId to a positive chain ID.'],
])

/** Only project bounded, typed payment fields. Never include raw check details or upstream text. */
function describeOffer(challenge: Challenge.Challenge, url: URL, strict: boolean) {
  const { amount, currency, recipient, methodDetails } = challenge.request
  const chainId = (methodDetails as { chainId?: unknown } | undefined)?.chainId
  const checks = validateChallengeFields([challenge], url.hostname)
  const mismatch = checks.find(
    (c) => c.label === 'Realm matches server hostname' && c.severity === 'fail',
  )
  const realmMismatch = Boolean(mismatch && challenge.realm)
  if (realmMismatch && mismatch && !strict) mismatch.severity = 'warn'
  try {
    ProofRealm.assert(challenge, url, undefined)
  } catch {
    checks.push({ label: 'Untrusted proof realm', severity: 'fail' })
  }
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
  if (
    atomic &&
    challenge.method === 'evm' &&
    token &&
    typeof chainId === 'number' &&
    Number.isSafeInteger(chainId)
  ) {
    const known = Currency.resolve(usdc, { chainId })
    if (known?.address.toLowerCase() === token && known.decimals !== undefined)
      price = formatUnits(BigInt(atomic), known.decimals) + ' USDC'
  }
  const messages = (severity: 'fail' | 'warn') =>
    checks
      .filter((check) => check.severity === severity)
      .map((check) => fixes.get(check.label) ?? 'Check the required Challenge fields.')
  return {
    method: Object.values(Constants.Methods).find((name) => name === challenge.method) ?? 'custom',
    intent: Object.values(Constants.Intents).find((name) => name === challenge.intent) ?? 'custom',
    realmMismatch: realmMismatch || undefined,
    network: typeof chainId === 'number' ? networks.get(chainId) : undefined,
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

const networks = new Map<number, string>([
  [4217, 'Tempo'],
  [42431, 'Tempo Moderato (testnet)'],
  [8453, 'Base'],
  [1, 'Ethereum'],
  [10, 'Optimism'],
  [137, 'Polygon'],
  [42161, 'Arbitrum One'],
])

/** Keep the target and body out of generated source, even if they contain shell or JS syntax. */
function requestCode(method: string) {
  return [
    '// Run in Node with URL set to the endpoint including query parameters.',
    "import { Challenge } from 'mppx'",
    'const response = await fetch(process.env.URL, {',
    ...(method === 'POST'
      ? [
          '  body: process.env.BODY,',
          "  headers: { 'Content-Type': 'application/json' },",
          "  method: 'POST',",
        ]
      : []),
    "  redirect: 'manual',",
    '})',
    'console.log(response.status)',
    'if (response.status === 402) {',
    '  const offers = Challenge.fromResponseList(response)',
    '  console.log(offers.map(({ method, intent }) => ({ method, intent })))',
    '}',
  ].join('\n')
}

type Offer = ReturnType<typeof describeOffer>

/** Group adjacent Tempo charges only when the full recipient and payment terms match. */
function printOffers(offers: Offer[], challenges: Challenge.Challenge[], details: boolean) {
  const group = (index: number) => {
    const offer = offers[index]!
    const ch = challenges[index]
    if (
      details ||
      !ch ||
      offer.method !== 'tempo' ||
      offer.intent !== 'charge' ||
      !offer.price ||
      !offer.recipient ||
      offer.errors.length ||
      offer.warnings.length
    )
      return
    return JSON.stringify([
      ch.realm,
      ch.description,
      ch.digest,
      ch.header,
      ch.expires,
      { ...ch.request, currency: undefined },
    ])
  }
  for (let index = 0; index < offers.length; index++) {
    const start = index
    const key = group(index)
    if (key) {
      while (index + 1 < offers.length && key === group(index + 1)) index++
    }
    const {
      method,
      intent,
      price,
      amount,
      currency,
      network,
      chainId,
      recipient,
      expires,
      header,
      errors,
      warnings,
    } = offers[start]!
    const label =
      index === start ? 'Offer ' + (index + 1) : 'Offers ' + (start + 1) + '–' + (index + 1)
    console.log(pc.bold('   ' + label + ' · ' + method + '/' + intent))
    const value = price ?? [amount && amount + ' base units', currency].filter(Boolean).join(' ')
    if (index > start) {
      console.log('   Amount     ' + price?.split(' ')[0])
      console.log(
        '   Accepted   ' +
          offers
            .slice(start, index + 1)
            .map((o) => o.price?.split(' ')[1])
            .join(', '),
      )
    } else if (value)
      console.log((intent === 'charge' ? '   Price      ' : '   Amount     ') + value)
    if (chainId)
      console.log(
        '   Network    ' +
          (network ?? 'Chain ' + chainId) +
          (details && network ? ' (' + chainId + ')' : ''),
      )
    if (recipient) console.log('   Recipient  ' + recipient)
    if (expires) {
      const seconds = Math.ceil((Date.parse(expires) - Date.now()) / 1000)
      console.log(
        '   Expires    ' +
          (details
            ? expires
            : seconds <= 0
              ? 'expired'
              : seconds < 60
                ? 'in ' + seconds + 's'
                : 'in ' + Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's'),
      )
    }
    if (details || header !== 'Authorization') console.log('   Header     ' + header)
    for (const fix of errors) console.log(pc.red('   Fix: ' + fix))
    for (const warning of warnings) console.log(pc.yellow('   Warning: ' + warning))
  }
}

function diagnose(status: number) {
  if (status >= 200 && status < 300)
    return 'The endpoint returned success for an invalid Credential. Verify payment before serving the resource.'
  if (status === 401 || status === 403)
    return 'Check whether authentication blocks access to the payment gate.'
  if (status === 429) return 'Wait for the rate limit to reset before probing again.'
  if (status >= 500)
    return 'Check server logs. Catch verification errors and return 402 with a retry Challenge.'
  return 'Check the target route. Expect 402 with a WWW-Authenticate: Payment Challenge.'
}
