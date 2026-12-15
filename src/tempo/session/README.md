# Tempo Sessions design

Tempo Sessions implements TIP-1034 payment channels for repeated HTTP and
streaming payments. A session is a channel, not an application login session.

A payer authorizes a cumulative amount with a signed voucher. The server
accepts that authorization, records delivered spend, and settles on-chain under
server-owned policy.

## Design principles

1. A channel has distinct on-chain, server, and client state. No copy replaces
   another authority.
2. Vouchers authorize value; server accounting records delivered value; chain
   settlement captures value. These are separate operations.
3. The server atomically accepts vouchers and records charges. Multiple server
   instances share one linearizable channel store.
4. Client persistence and server snapshots accelerate recovery. Neither is
   proof of a reusable channel until cryptographic and chain validation pass.
5. Management credentials never invoke application content handlers.
6. Settlement policy belongs to the server. A client authorizes value but does
   not choose when it is settled.

```mermaid
flowchart LR
  client["Client"]
  cache["Client ChannelStore\nrecovery cache"]
  server["Server session method\nverification and accounting"]
  ledger["Server AtomicStore\naccepted vouchers and spend"]
  chain["Tempo escrow precompile\ndeposit, settlement, close state"]

  client <--> cache
  client -->|"transactions and vouchers"| server
  client -->|"channel state reads"| chain
  server <--> ledger
  server -->|"validates, funds, settles"| chain
```

## Authority model

| State                              | Meaning                                                                               | Authority                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Channel descriptor and `channelId` | Immutable payer, payee, token, signer, operator, nonce, and salt identity.            | Derived from descriptor, chain ID, and escrow address. Every boundary validates it. |
| On-chain channel state             | Deposit, settled amount, and close state.                                             | Tempo escrow precompile.                                                            |
| Signed voucher                     | Payer authorization of a cumulative amount for one channel.                           | Client signer; server verifies before accepting.                                    |
| Server channel record              | Highest accepted signed voucher, delivered `spent`, `units`, and settlement progress. | Server `AtomicStore`.                                                               |
| Client channel entry               | Latest locally usable channel descriptor, deposit, and cumulative authorization.      | Client `ChannelStore`; a cache.                                                     |
| `SessionSnapshot`                  | Server-provided recovery hint.                                                        | Untrusted until client validation.                                                  |

## Escrow configuration and trust

The server owns escrow configuration. Its session method uses the canonical
TIP20EscrowChannel address by default. The method-level `escrowContract` applies
to all routes unless a route supplies its own value. The resolved address is
included in each session challenge so clients can construct transactions,
channel IDs, and voucher signatures for the same contract.

```ts
// Canonical escrow: no configuration required.
const canonicalSession = tempo.session({ account, currency, getClient, store })

// Custom deployment: the server advertises this address in its challenges.
const customSession = tempo.session({
  account,
  currency,
  escrowContract: customEscrow,
  getClient,
  store,
})

const customRoute = mppx.session({
  amount: '0.01',
  escrowContract: routeEscrow,
  unitType: 'request',
})
```

Receiving an address in a challenge does not make it trusted. Clients accept
only the canonical escrow by default. A challenge advertising any other address
is rejected before the client signs a transaction or voucher.

Clients that intentionally support a server's custom deployment opt in with
`allowCustomEscrow: true`:

```ts
import { tempo } from 'mppx/client'

// Default: allowCustomEscrow is false.
const canonicalOnly = tempo.session({ account })

// Trust the custom escrow address advertised by the server.
const customCompatible = tempo.session({
  account,
  allowCustomEscrow: true,
})

// The same option is available on the managed client.
const manager = tempo.session.manager({
  account,
  allowCustomEscrow: true,
})
```

`allowCustomEscrow` defaults to `false`; explicitly passing `false` has the same
behavior as omitting it. Setting it to `true` trusts the server-selected escrow
for a new channel. After resolution, persisted channel state remains bound to
that exact address, so a later challenge cannot switch an existing channel to a
different escrow.

The pre-existing client `escrow` option (or legacy `escrowContract`) remains an
exact-address pin for applications that need stronger policy. A pin takes
precedence over `allowCustomEscrow`: the advertised address must match it.

CLI clients use the same default and opt-in:

```bash
# Canonical escrow only (default)
mppx https://api.example.com/paid

# Accept the custom escrow advertised by this server
mppx https://api.example.com/paid -M allowCustomEscrow=true
```

This is a client trust decision. Servers do not set `allowCustomEscrow`, and
wallets or other clients may choose not to expose the opt-in at all.

The amounts below have intentionally different meanings.

| Amount                                        | Meaning                                      | Rule                                                              |
| --------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------- |
| `acceptedCumulative` / `highestVoucherAmount` | Highest voucher the server accepted.         | Never decreases.                                                  |
| `spent`                                       | Value charged for content.                   | Decreases only by `credit`; never exceeds accepted authorization. |
| `settled` / `settledOnChain`                  | Value captured by escrow.                    | Never decreases; chain-authoritative.                             |
| `requiredCumulative`                          | Authorization required for the next request. | It is a boundary, not a signed voucher.                           |

## Request lifecycle

The session method owns payment control flow. The route handler owns content.

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server session
  participant L as AtomicStore
  participant T as Tempo chain
  participant H as Route handler

  C->>S: protected request
  S-->>C: 402 session challenge
  C->>S: open or voucher credential
  S->>T: validate channel state; broadcast management transaction when needed
  S->>L: atomically accept voucher and record channel state
  S->>L: charge billable HTTP content
  S->>H: invoke only for a content credential
  H-->>C: response with Payment-Receipt
```

`open` and `voucher` credentials may pay for a billable request. `topUp` and
`close` are management credentials: they return `204` and never invoke the
route handler. `open` and `voucher` used on non-billable requests are also
management updates.

When `Fetch.from` creates an automatic `open`, it keeps the channel entry
provisional until the server accepts the response or acknowledges the open with
a matching receipt or session snapshot. Rejected or unacknowledged opens are
discarded so the next request retries `open`; concurrent automatic opens for the
same payment scope are serialized. Direct credential creation and
`SessionManager` retain their existing lifecycle ownership.

The current HTTP contract is deliberately pre-handler: voucher acceptance and
default request charging occur before the handler runs. A handler failure can
therefore follow an accepted voucher and recorded `spent`. Sessions does not
promise an atomic “charge only after a successful handler” transaction.

Applications with irreversible work define their own idempotency and failure
behavior. SDK changes must preserve this boundary or introduce an explicit
prepare/commit contract rather than changing it implicitly.

## Accounting outside the handler

Servers that charge or refund outside the default HTTP accounting use the
session server's helpers instead of editing channel records. Each takes the
session's store, either the `Store.AtomicStore` passed to `tempo.session()` or a
custom channel store.

```ts
import { Session } from 'mppx/tempo'

// One durable job per voucher, retried under its operation ID.
await Session.Server.charge(store, channelId, jobCost, { idempotencyKey: operationId })

// Return what the job did not use, once.
const credit = await Session.Server.credit(store, channelId, unused, {
  idempotencyKey: `refund:${jobId}`,
})
if (credit.status === 'declined') await refundAnotherWay()
```

`charge` with an `idempotencyKey` charges at most once per key: a retry with the
same key and amount returns the channel without charging again, and the same key
with another amount throws `IdempotencyKeyConflictError`. A refused charge records
nothing, so it can succeed once the channel can pay. The default HTTP accounting
takes no key: every request it charges carries a voucher that must advance, or is
charged in the update that accepts its voucher, so a retried request cannot be
charged twice.

`credit` returns an amount to `spent` at most once per key, and its first outcome
for a key is final:

| Outcome    | Meaning                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `credited` | `spent` (and `units`, with `units`) went down by the amount.                                                                                                                                                                                                                                                                                                                                   |
| `declined` | The channel is closing or finalized (`reason` `closing`, `finalized`), or the credit would take `spent` below zero (`exceedsSpent`) or below what settled, or may still settle, on-chain (`belowSettled`). A close captures `max(spent, settled)`, so the caller refunds another way. A finalized channel whose `settledOnChain` is below `spent` was withdrawn before its spend was captured. |
| `unknown`  | The store write failed and may have committed. Retry with the same key to learn the recorded outcome.                                                                                                                                                                                                                                                                                          |

Charge and credit outcomes are recorded on the channel record, the only value a
channel store updates atomically, so they work with every store. Each marker is
kept for `retention` milliseconds (24 hours by default) after its operation and
removed by the channel's next keyed charge or credit, so a record holds one
marker per keyed operation of that window. Choose the shortest window that
covers your retries; a retry after it is a new operation.

### Settlement within spend

The escrow's `settle` captures a voucher's whole cumulative amount. Clients sign
every voucher above their last one, so after a credit the highest voucher stays
above `spent`. Settlement therefore uses the largest accepted voucher at or below
`spent` (`resolveSettleableVoucher`): the channel keeps up to 16 earlier vouchers,
spread over the unsettled range, that become settleable as charges accumulate.
`settle` raises a credit floor to the voucher it sends, pinned to the
transaction's expiry, so a concurrent credit cannot lower `spent` below what lands.

### Close supervision

After a payer requests a close on-chain, the escrow lets it withdraw the whole
deposit once the close grace period ends. `superviseCloses` answers those requests
on channels no request is touching. Run it from a scheduled job, for example every
minute, with the channel IDs the application keeps: a channel store cannot list
its channels.

```ts
import { tempo } from 'mppx/server'

const supervision = await tempo.superviseCloses({
  account: settlementAccount,
  channelIds: await db.supervisedChannelIds(),
  client,
  feeToken, // e.g. USDC.e when the channel token cannot pay fees
  previousBlock: (await db.lastSupervision())?.block,
  store,
})
// Alert when the last complete run's block timestamp grows old.
if (supervision.complete) await db.setLastSupervision(supervision.block, supervision.timestamp)
```

Each run reads every channel's escrow state at one pinned block. A close request
is answered with a payee close capturing `max(spent, settled)`, bounded by the
highest voucher and the deposit; a deposit that already left the escrow is
finalized from its `ChannelClosed` event; and a cancelled request reopens the
channel. Drop channels whose outcome is `closed`, `unrecovered`, `finalized` or
`missing`.

A server that charges with `charge()` instead of the session handler, whose
`settlementSchedule` runs on each charge, passes `settlementSchedule` here too
(in raw units; `resolveSettlementSchedule` converts a decimal one). Open
channels whose spend crossed it are settled within spend and reported `settled`,
so spend is collected without waiting for a close.

### Settlement fee tokens

Payee-side settles and closes (`settle`, `superviseCloses` and the close a payer
requests with a `close` credential) pay their fee in the first funded token of
`candidateFeeTokens`, after the account's and the chain's fee-token preference.
Without `candidateFeeTokens`, a channel pays in its own token, except a
machine-token (MACH) channel: MACH cannot pay fees, so its channels pay in the
default fee stablecoins (OUSD, the chain's default currency, then pathUSD), as a
machine-token charge does. Pass `feeToken` or `candidateFeeTokens` to choose
another token.

### Sponsored opens

With a fee payer, `sponsorshipLimit` limits the transactions it sponsors to ten
per payer per UTC day (`perDay`), counted in the session's `store` unless
`sponsorshipLimit.store` names another. Opens, top-ups and closes that capture
nothing beyond what is already settled share one count across all of a payer's
channels, so closing a channel and opening another does not reset it.
`sponsorshipLimit: false` turns it off. The payer is the verified signer of the
transaction, never the credential's `source`. Over the limit, an open or top-up
is broadcast as signed, paying its own fees, and such a close is rejected, so the
payer closes the channel on chain.

## Recovery lifecycle

The application owns durable mapping from its authenticated request identity to
a channel ID. The SDK owns channel lookup, snapshot construction, and recovery
validation.

`resolveChannelId` is the only application-defined recovery boundary. It maps a
verified request identity to an existing channel ID. It does not authorize a
channel, recreate accounting, or trust a client-provided channel ID.

### Bootstrap configuration

Enable `bootstrap` when a client should recover an existing channel before its
first paid request:

```ts
tempo.session({
  bootstrap: true,
  resolveChannelId({ source, paymentRequest }) {
    return db.findChannelId({
      payer: parseSource(source),
      payee: paymentRequest.recipient,
      token: paymentRequest.currency,
      // Include chain and escrow when the application supports more than one.
    })
  },
})
```

The hook resolves application identity and payment scope. The channel store
loads the returned primary key only; MPPx does not scan the store or define a
secondary-index format. If the request supplies a channel ID, MPPx uses it and
does not call the hook.

```mermaid
sequenceDiagram
  participant C as Cold client
  participant S as Server session
  participant R as resolveChannelId
  participant L as AtomicStore
  participant T as Tempo chain

  C->>S: HEAD protected resource
  S-->>C: 402 zero-amount identity challenge
  C->>S: HEAD with signed proof
  S->>S: verify proof and recover source
  S->>R: resolve source and payment scope to channelId
  R-->>S: channelId or no result
  S->>L: load compatible channel record
  S->>S: validate chain, token, escrow, payee, and signed voucher
  S-->>C: 204 with session snapshot when available
  C->>T: read live channel state
  C->>C: validate descriptor, signer, voucher, and state
  C->>C: hydrate Client ChannelStore
```

A snapshot is never authorization. Before caching it, the client validates the
descriptor-derived ID, payer, authorized signer, signed voucher when present,
and live on-chain state. A snapshot that lacks a usable signed voucher cannot
create higher client authorization; the client reuses persisted state or opens
a channel instead.

## Streaming lifecycle

SSE and WebSocket are stream-metered. They do not reuse normal HTTP response
accounting. The server emits a voucher boundary as content is consumed; the
client submits the next signed cumulative voucher; the server accepts it and
emits a receipt before content continues.

```mermaid
sequenceDiagram
  participant S as Metered server stream
  participant C as Client transport driver
  participant L as AtomicStore

  S->>C: content
  S->>C: need-voucher(requiredCumulative)
  C->>C: enforce max deposit; top up when required
  C->>S: signed voucher
  S->>L: atomically accept voucher
  S->>C: receipt
  S->>C: continue content
```

The initial SSE POST is excluded from default HTTP charging to prevent double
counting. Stream accounting remains owned by the transport driver.

## Server transport configuration

A session method owns the account, channel store, verification policy, and
settlement schedule. Routes add prices and application content. HTTP and SSE
run through configured route handlers; WebSocket uses a session-bound helper
because its application messages no longer pass through HTTP.

| Server shape           | Session option | Content API                         | Charging                            |
| ---------------------- | -------------- | ----------------------------------- | ----------------------------------- |
| HTTP only              | Omit `sse`     | `result.withReceipt(Response)`      | Once per billable request           |
| SSE only               | `sse: true`    | `result.withReceipt(AsyncIterable)` | Each `stream.charge()`              |
| WebSocket only         | Omit `sse`     | `mppx.session.serveWebSocket(...)`  | Each `stream.charge()`              |
| HTTP + SSE + WebSocket | `sse: true`    | All three APIs                      | Selected by route and response type |

All transports for one session service must share the same configured session
method and store. `serveWebSocket` is bound to both the store and settlement
policy, so callers pass neither dependency again. `tempo.Ws.serve` remains the
low-level adapter for custom integrations.

### Shared method configuration

```ts
const session = tempo.session({
  account,
  currency,
  getClient: () => client,
  settlementSchedule: { units: 100 },
  store,
  // Include when this instance serves any SSE route.
  sse: true,
})

const mppx = Mppx.create({ methods: [session], secretKey })
```

`sse: true` enables async-iterable responses without changing ordinary
`Response` handling, so a mixed server uses one session method.

### HTTP

```ts
const httpRoute = mppx.session({ amount: '0.01', unitType: 'request' })
const result = await httpRoute(request)

if (result.status === 402) return result.challenge
return result.withReceipt(Response.json({ ok: true }))
```

HTTP accounting charges the configured route amount before application content
runs. A plain `Response` selects normal HTTP handling even when `sse: true`.

### SSE

```ts
const sseRoute = mppx.session({ amount: '0.001', unitType: 'token' })
const result = await sseRoute(request)

if (result.status === 402) return result.challenge
return result.withReceipt(async function* (stream) {
  for await (const token of generateTokens()) {
    await stream.charge()
    yield token
  }
})
```

SSE requires `sse: true` on the shared session method. The async iterable
selects SSE framing and transport-owned metering.

### WebSocket

```ts
const wsRoute = mppx.session({ amount: '0.001', unitType: 'token' })

webSocketServer.on('connection', (socket, request) => {
  void mppx.session.serveWebSocket({
    generate: async function* (stream) {
      for await (const token of generateTokens()) {
        await stream.charge()
        yield token
      }
    },
    route: wsRoute,
    // Whether the client connected over TLS: to this server, or to a TLS-terminating proxy.
    secure: 'encrypted' in request.socket || request.headers['x-forwarded-proto'] === 'https',
    socket,
    url: new URL(request.url!, `ws://${request.headers.host}`),
  })
})
```

The application still exposes `wsRoute` over HTTP for the initial challenge
probe. With `requireHttps`, `secure` (or a `wss:` `url`) tells the route
that in-band Credentials arrived over TLS: otherwise a socket to a host other
than loopback is refused. The bound helper reuses the session store and automatic settlement
schedule for in-band WebSocket vouchers and charges.

### Mixed server

```ts
const httpRoute = mppx.session({ amount: '0.01', unitType: 'request' })
const sseRoute = mppx.session({ amount: '0.001', unitType: 'token' })
const wsRoute = mppx.session({ amount: '0.001', unitType: 'token' })

async function handler(request: Request) {
  const pathname = new URL(request.url).pathname
  if (pathname === '/api/data') return serveHttp(httpRoute, request)
  if (pathname === '/api/events') return serveSse(sseRoute, request)
  if (pathname === '/ws') return serveWebSocketProbe(wsRoute, request)
  return new Response('Not found', { status: 404 })
}
```

Each route can choose its own price and unit type. Verification, channel state,
and settlement policy remain shared through the single session method.

## Extension boundaries

| Change                         | Preserve                                                                                        |
| ------------------------------ | ----------------------------------------------------------------------------------------------- |
| Credential action or payload   | Descriptor validation, source binding, action gate, receipt semantics, and atomic store update. |
| Voucher or accounting rule     | Monotonic accepted/spent/settled values and linearizable updates.                               |
| Client planning or persistence | Channel scope key, recovery validation, max-deposit enforcement, and manual context behavior.   |
| Bootstrap or snapshot          | `resolveChannelId` ownership and client-side validation before cache hydration.                 |
| SSE or WebSocket transport     | Transport-owned metering and receipt coordination; no HTTP double charge.                       |

The module boundaries implement these contracts:

| Module                                                          | Responsibility                                                                |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `precompile/`                                                   | Channel identity, chain calls, vouchers, and wire primitives.                 |
| `client/CredentialState.ts` and `client/ChannelOps.ts`          | Credential planning, recovery validation, and client cache updates.           |
| `server/CredentialVerification.ts` and `server/ChannelStore.ts` | Credential verification and authoritative atomic channel state.               |
| `server/Settlement.ts`                                          | Content accounting and server-owned settlement cadence.                       |
| `server/CloseSupervisor.ts`                                     | Scheduled answers to payer close requests.                                    |
| `server/SponsorshipLimit.ts`                                    | Daily limit on fee-payer-sponsored transactions per payer.                    |
| `server/RequestState.ts`                                        | Challenge context, bootstrap identity lookup, snapshots, and response gating. |
| `client/Transports.ts` and `server/Transports.ts`               | SSE and WebSocket payment control messages.                                   |

### Live escrow checks while streaming

Managed SSE responses and `mppx.tempo.session.serveWebSocket` recheck on-chain
escrow before charges and delivery, caching successful reads for at most five
seconds (`channelStateTtl` can shorten this). Pending closes, withdrawn deposits,
and failed RPC reads stop delivery. This bounds stale-state exposure; it does
not settle earlier charges or replace a settlement schedule.

Applications using low-level `Sse.serve` or `Ws.serve` must provide their own
`beforeCharge` hook to check live escrow. The hook is also called before delivery,
including prepaid items and manual generators that yield after a delay.
