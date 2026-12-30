# Removed deprecated APIs

These deprecated APIs were removed. Passing a removed server option now throws a `TypeError` at setup instead of being ignored. The sections below cover the larger migrations.

| Removed                                                                                                                                | Use                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `currency` on `tempo()`, `tempo.charge()`, `tempo.session()` and `tempo.subscription()`                                                | `currencies: [ousd, usdce]`, the default. See [Accept OUSD](#accept-ousd-when-you-replace-currency)         |
| `currency` on `evm()`                                                                                                                  | `currencies: [currency]`                                                                                    |
| server `stripe.charge()`                                                                                                               | `stripe.spt()` or `stripe.create({ ... }).spt.charge()`                                                     |
| server `mppx.verifyCredential()`                                                                                                       | `mppx.broadcastCredential()`                                                                                |
| `zoneCredentialGraceMs` on `tempo.charge()`                                                                                            | `credentialGraceMs`                                                                                         |
| `feePayerPolicy.maxInFlightReservations`, `feePayerPolicy.maxInFlightTotalFee`                                                         | `sponsorBudget.maxInFlightReservations`, `sponsorBudget.maxInFlightTotalFee`                                |
| `settleScheduled` on `tempo.Ws.serve()`                                                                                                | `onChargeCommitted`                                                                                         |
| `verifyCredentialPayload`, `VerifyCredentialPayloadParameters`, `VerifyCredentialActionParameters`                                     | `broadcastCredentialPayload`, `BroadcastCredentialPayloadParameters`, `BroadcastCredentialActionParameters` |
| `Tempo.SessionLegacy`                                                                                                                  | The TIP-1034 `Tempo.Session`                                                                                |
| `x402.Assets.ViemToken`                                                                                                                | `Token` from `viem/tokens`                                                                                  |
| `Algorithms`, `Headers`, `SignatureAlgorithm`, `Signer`, `SigningKey`, `KeyResolver`, `SigningContext` from `mppx/extensions/identity` | The same names from `mppx/extensions/identity/http-signature`                                               |
| `EmailOtp.Constants.header`, `EmailOtp.Constants.requiredHeader`                                                                       | `Attestation.Constants.header`, `Attestation.Constants.requiredHeader`                                      |
| A function `audience` on attestation, email OTP and World ID verifiers                                                                 | The server's origin as a string                                                                             |
| `Identity.Rejection`'s `code` option and property                                                                                      | `status: 'forbidden'` or `'unavailable'`                                                                    |
| `code` on a `missing` or `invalid` identity outcome                                                                                    | `status: 'forbidden'` or `'unavailable'`                                                                    |
| `stage` and `challenge` on identity verifiers, the `Identity.Stage` type                                                               | Omit them; use `identity: { payment }` for checks on the paid retry                                         |

# Accept OUSD when you replace `currency`

Tempo servers accept OUSD, then USDC.e, on mainnet by default. An explicit `currencies` list replaces that default, so `currencies: [usdce]` keeps a server on USDC.e only. List both tokens, or omit `currencies`:

```ts
import { tempo } from 'mppx/server'
import { ousd, usdce } from 'viem/tokens'

// Before: USDC.e only
tempo({ currency: '0x20C000000000000000000000b9537d11c60E8b50', recipient })

// After: OUSD and USDC.e
tempo({ currencies: [ousd, usdce], recipient })
```

The recipient receives whichever token the client pays with. To accept a single token on purpose, list only that token. A mainnet server whose list leaves out OUSD logs one warning per process.

Off Tempo mainnet, also set `chainId` (or `testnet: true` for Moderato, where the default is OUSD, then pathUSD): currencies resolve on mainnet otherwise.

# x402 is an opt-in client protocol

The client `Transport.http()` no longer recognizes x402 offers (a `402` with a `PAYMENT-REQUIRED` header) by default, so core client modules do not import `mppx/x402`. A client that pays x402 routes, such as one using `evm.charge()`, adds the protocol to its transport. A client that pays MPP offers only needs no change.

```ts
// Before
const mppx = Mppx.create({ methods: [evm.charge({ account })] })

// After
import { Mppx, Transport, evm } from 'mppx/client'
import * as x402 from 'mppx/x402'

const mppx = Mppx.create({
  methods: [evm.charge({ account })],
  transport: Transport.http({ protocols: [x402.protocol()] }),
})
```

`Spend.readReceipt(response)` reads MPP receipts only. Pass the transport to read an x402 `PAYMENT-RESPONSE` too: `Spend.readReceipt(response, transport)`. The `payment.response` event's `receipt` already does this for the client's own transport.

# A replay store is required

`tempo.charge()`, `tempo.session()`, `tempo.subscription()`, `stripe.spt()` and the SPT and Tempo methods of `stripe.create()` no longer fall back to an in-memory store when `store` is omitted: they throw at setup. For a `stripe.create()` without a `store`, that includes `spt.charge()` and `defaultMethods()`, even without a Tempo address. Pass a shared atomic store in production, or `Store.memory()` to accept replay protection scoped to one instance, such as in tests and local development. A relay-backed `tempo.charge()` still needs none. Stored keys and records are unchanged.

```ts
// Before
const mppx = Mppx.create({ methods: [tempo.charge({ recipient })] })

// After
const mppx = Mppx.create({ methods: [tempo.charge({ recipient, store: Store.memory() })] })
```

# Session settlement callbacks were removed

`tempo.session`'s `onSessionSettlement` and `onSessionSettlementFailure` were removed. Listen with `mppx.on('settlement.success')` and `mppx.on('settlement.failed')` on the server `Mppx` instead. The payloads are the same, plus `method`.

```ts
// Before
const mppx = Mppx.create({
  methods: [
    tempo.session({ onSessionSettlement: record, onSessionSettlementFailure: alert, store }),
  ],
})

// After
const mppx = Mppx.create({ methods: [tempo.session({ store })] })
mppx.on('settlement.success', record)
mppx.on('settlement.failed', alert)
```

# MCP client: `onPaymentRequired` was removed

`McpClient.wrap` takes `onChallenge`, with the same signature as on `Mppx.create`. `onPaymentRequired` and the `OnPaymentRequired` type were removed.

```ts
// Before
McpClient.wrap(client, { methods, onPaymentRequired: (challenge) => approve(challenge) })

// After
McpClient.wrap(client, {
  methods,
  async onChallenge(challenge) {
    if (!(await approve(challenge))) return false // decline: nothing is paid and the call throws
    return undefined // pay with the method's default Credential
  },
})
```

The per-call option works the same way: pass `onChallenge` (or `null` to skip the configured hook) in `callTool`'s options.

# `verify` was removed

`Method.toServer`'s combined `verify` hook and the `Method.VerifyFn` type were removed. Split it into `validate`, a check that doesn't move funds or change payment state, and `broadcast`, which completes the payment and returns its Receipt. `mppx` runs `validate` again right before `broadcast`, and `mppx.validateCredential()` can run it alone as a safe pre-check. A server method without a `broadcast` function, such as one that still passes `verify`, now throws a `TypeError` when `Method.toServer` or `Mppx.create` sets it up.

```ts
// Before
Method.toServer(method, {
  async verify({ credential }) {
    await check(credential)
    return settle(credential)
  },
})

// After
Method.toServer(method, {
  async validate({ credential, request }) {
    await check(credential)
    return {
      challenge: credential.challenge,
      credential,
      details: {},
      intent: method.intent,
      method: method.name,
      request,
    }
  },
  async broadcast({ credential }) {
    return settle(credential)
  },
})
```

If `validate` has nothing to check, omit it and implement only `broadcast`.

# Internal server hooks

`preflight`, `respond` and `stableBinding` on `Method.toServer` are internal: mppx's built-in payment methods use them. Don't use them in your own methods; they may change or be removed in any release without notice.

# Lifecycle hooks: one pay decision, one way to listen

These APIs were removed.

**Client: decide how to pay in `onChallenge` only.** Events only observe: a Credential returned from a `challenge.received` handler is not sent. A handler that calls the event's `createCredential()` still pays only once, since mppx sends that same Credential without asking `onChallenge`; one built any other way is dropped and mppx pays with its own.

```ts
// Before
mppx.onChallengeReceived(async ({ challenge, createCredential }) => {
  if (!approve(challenge)) return undefined
  return createCredential(context)
})

// After
Mppx.create({
  methods,
  async onChallenge(challenge, { createCredential }) {
    if (!approve(challenge)) return false // decline: nothing is paid
    return createCredential(context)
  },
})
```

**Client and server: use `on(name)` to listen.** The `onX` shortcuts were removed.

| Removed                              | Use                                |
| ------------------------------------ | ---------------------------------- |
| client `mppx.onChallengeReceived(h)` | `mppx.on('challenge.received', h)` |
| client `mppx.onCredentialCreated(h)` | `mppx.on('credential.created', h)` |
| client `mppx.onPaymentFailed(h)`     | `mppx.on('payment.failed', h)`     |
| client `mppx.onPaymentResponse(h)`   | `mppx.on('payment.response', h)`   |
| server `mppx.onChallengeCreated(h)`  | `mppx.on('challenge.created', h)`  |
| server `mppx.onPaymentFailed(h)`     | `mppx.on('payment.failed', h)`     |
| server `mppx.onPaymentSuccess(h)`    | `mppx.on('payment.success', h)`    |

**Server: per-method `onPaymentSuccess` was removed.** Listen on the instance and filter by method. Offers that share a method, such as one `tempo.charge` per currency, are told apart by `context.method.alias` when registered with an `alias`, or by `context.request` (for example `currency` and `methodDetails.chainId`).

```ts
// Before
Mppx.create({ methods: [tempo.charge({ onPaymentSuccess: record, ...config })], secretKey })

// After
const mppx = Mppx.create({ methods: [tempo.charge(config)], secretKey })
mppx.on('payment.success', async (context) => {
  // Match name and intent: tempo charge, session and subscription all use the name 'tempo'.
  if (context.method.name !== 'tempo' || context.method.intent !== 'charge') return
  await record(context) // awaited, like the per-method hook
})
```

**Server: `rebuildChallengeOnFailure` was removed** with no replacement. The retry Challenge is always the original one.

# Manual charges for billable streams

Per-item session streams now require a generator function that calls `stream.charge()` before billable work starts. Automatic iterables and upstream SSE responses remain supported for request-priced routes and free streams. Billable SSE-enabled proxy session routes require `unitType: 'request'`; zero-priced streams remain automatic. Plain HTTP sessions still prepay each request with their configured unit label. Put per-item and request-priced session offers on separate routes. Composed one-shot charge offers and verified session management remain supported. Pass session handlers directly to proxy routes, or preserve their `_internal` metadata when wrapping them; session content is rejected when canonical pricing metadata is unavailable.

```ts
return result.withReceipt(async function* (stream) {
  while (hasMoreWork()) {
    await stream.charge()
    const value = await generateNext({ signal: stream.signal })
    yield value
  }
})
```

Determine whether more work exists without starting it. For external providers, charge the known request cost before issuing the request, then yield its result. Charges remain committed if work fails or the caller cancels. Do not advance a generator or start a provider request before awaiting the charge.

Session credentials no longer use proxy replay caching: each attempt runs the configured payment verifier and receipt transport. Composed one-shot charge offers retain replay recovery. Use a fresh funded credential when a retry requires another charge.

An automatic billable per-item stream rejected by the server credits any unused prepaid tick, even when automatic refunds are otherwise disabled. If credit cannot safely complete, the existing refund reconciliation path retains the obligation.
