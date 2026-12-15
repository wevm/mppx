# Session settlement callbacks are deprecated

`tempo.session`'s `onSessionSettlement` and `onSessionSettlementFailure` are deprecated. Listen with `mppx.on('settlement.success')` and `mppx.on('settlement.failed')` on the server `Mppx` instead. The payloads are the same, plus `method`. The callbacks still work and will be removed in a later release.

```ts
// Before
const mppx = Mppx.create({
  methods: [tempo.session({ onSessionSettlement: record, onSessionSettlementFailure: alert })],
})

// After
const mppx = Mppx.create({ methods: [tempo.session()] })
mppx.on('settlement.success', record)
mppx.on('settlement.failed', alert)
```

# MCP client: `onPaymentRequired` is deprecated

`McpClient.wrap` now takes `onChallenge`, with the same signature as on `Mppx.create`. `onPaymentRequired` still works and will be removed in a later release.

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

# `verify` is deprecated

`Method.toServer`'s combined `verify` hook is deprecated and will be removed in a later release. Split it into `validate`, a check that doesn't move funds or change payment state, and `broadcast`, which completes the payment and returns its Receipt. `mppx` runs `validate` again right before `broadcast`, and `mppx.validateCredential()` can run it alone as a safe pre-check.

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

These APIs are deprecated and will be removed in a later release. They still work.

**Client: decide how to pay in `onChallenge` only.** Returning a Credential from a `challenge.received` event handler is deprecated; events become observe-only.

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

**Client and server: use `on(name)` to listen.** The `onX` shortcuts are deprecated.

| Deprecated                           | Use                                |
| ------------------------------------ | ---------------------------------- |
| client `mppx.onChallengeReceived(h)` | `mppx.on('challenge.received', h)` |
| client `mppx.onCredentialCreated(h)` | `mppx.on('credential.created', h)` |
| client `mppx.onPaymentFailed(h)`     | `mppx.on('payment.failed', h)`     |
| client `mppx.onPaymentResponse(h)`   | `mppx.on('payment.response', h)`   |
| server `mppx.onChallengeCreated(h)`  | `mppx.on('challenge.created', h)`  |
| server `mppx.onPaymentFailed(h)`     | `mppx.on('payment.failed', h)`     |
| server `mppx.onPaymentSuccess(h)`    | `mppx.on('payment.success', h)`    |

**Server: per-method `onPaymentSuccess` is deprecated.** Listen on the instance and filter by method.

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

**Server: `rebuildChallengeOnFailure` is deprecated** with no replacement. No built-in method uses it; the retry Challenge will always be the original one.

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
