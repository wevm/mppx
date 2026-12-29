<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/logo-light.svg">
  <img alt="mppx" src=".github/logo-light.svg" width="100%" height="100px">
</picture>

<p></p>

<p align="center"><b>TypeScript SDK for the <a href="https://mpp.dev">Machine Payments Protocol</a></b></p>

<p align="center">
  <a href="https://mpp.dev/sdk/typescript">Documentation</a> · <a href="#install">Install</a> · <a href="#quick-start">Quick Start</a> · <a href="#examples">Examples</a> · <a href="#cli">CLI</a> · <a href="#payments-proxy">Payments Proxy</a> · <a href="https://github.com/tempoxyz/mpp-specs">Protocol</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/mppx">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/npm/v/mppx?colorA=21262d&colorB=21262d&style=flat">
      <img src="https://img.shields.io/npm/v/mppx?colorA=f6f8fa&colorB=f6f8fa&style=flat" alt="Version">
    </picture>
  </a>
  <a href="https://github.com/wevm/mppx/blob/main/LICENSE">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/npm/l/mppx?colorA=21262d&colorB=21262d&style=flat">
      <img src="https://img.shields.io/npm/l/mppx?colorA=f6f8fa&colorB=f6f8fa&style=flat" alt="MIT License">
    </picture>
  </a>
</p>

---

## Documentation

Full documentation, API reference, and guides are available at **[mpp.dev/sdk/typescript](https://mpp.dev/sdk/typescript)**.

Contributors changing Tempo sessions should read the [session design](./src/tempo/session/README.md) before altering credential, recovery, accounting, or transport behavior.

## Install

```bash
npm i mppx
```

## Quick Start

### Server

```ts
import { Mppx, Store, tempo } from 'mppx/server'

const mppx = Mppx.create({
  methods: [
    tempo.charge({
      currencies: ['0x20c0000000000000000000006a37DA5C996874BE'], // OUSD on Tempo
      recipient: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
      store: Store.memory(), // Replay protection for one instance; use a shared store in production
      testnet: true,
    }),
  ],
  secretKey: process.env.MPP_SECRET_KEY!,
})

export async function handler(request: Request) {
  const response = await mppx.charge({ amount: '0.1' })(request)

  // Payment required: send 402 response with challenge
  if (response.status === 402) return response.challenge

  // Payment verified: attach receipt and return resource
  return response.withReceipt(Response.json({ data: '...' }))
}
```

Generate `MPP_SECRET_KEY` with `openssl rand -hex 32`. This example charges 0.1 OUSD on Tempo testnet; remove `testnet: true` to charge on mainnet.

### Client

```ts
import { Mppx, tempo } from 'mppx/client'
import { privateKeyToAccount } from 'viem/accounts'

const account = privateKeyToAccount('0xabc…123')

Mppx.create({
  methods: [tempo({ account })],
})

// Global fetch now handles 402 automatically
const response = await fetch('https://mpp.dev/api/ping/paid')
```

The paid ping demo charges on Tempo testnet. Fund your account with test stablecoins from the [Tempo faucet](https://tempo.com/developers/docs/quickstart/faucet).

### HTTPS

The specification requires TLS for Payment flows. Set `MPP_REQUIRE_HTTPS=1` (or pass `requireHttps: true` to `Mppx.create`) to enforce it: servers answer plain HTTP requests with `400` instead of a Challenge, and clients throw instead of sending a Credential to an `http:` URL. Loopback hosts (`localhost`, `127.0.0.0/8`, `::1`) stay allowed, and servers behind a TLS-terminating proxy read the first value of its `X-Forwarded-Proto` header. Plain HTTP is allowed by default.

`McpClient.wrap` pays in this mode only over the MCP SDK's stdio, in-memory and WebSocket transports, and its Streamable HTTP and SSE transports with the default `redirectPolicy: 'same-origin'`: it refuses any transport where it can't tell which URL a Challenge arrived from.

## Examples

| Example                                                | Description                                          |
| ------------------------------------------------------ | ---------------------------------------------------- |
| [charge](./examples/charge/)                           | Payment-gated photo generation API                   |
| [charge-wagmi](./examples/charge-wagmi/)               | Payment-gated charge with Wagmi + React              |
| [session/multi-fetch](./examples/session/multi-fetch/) | Multiple paid requests over a single payment channel |
| [session/sse](./examples/session/sse/)                 | Pay-per-token LLM streaming with SSE                 |
| [stripe](./examples/stripe/)                           | Stripe SPT charge with automatic client              |

```bash
npx gitpick wevm/mppx/examples/charge
```

## CLI

`mppx` includes a basic CLI for making HTTP requests with automatic payment handling. Tempo
session channels are retained and reused automatically until you close them.

```bash
# create account - stored in keychain, autofunded on testnet
mppx account create

# fund any address with testnet tokens
mppx account fund --address 0x742d35Cc6634c0532925a3b844bC9e7595F8fE00

# make request - automatic payment handling, curl-like api
mppx example.com

# pay an x402 offer on a server that advertises both protocols
mppx example.com --protocol x402

# open another session instead of reusing the preferred channel
mppx example.com --session new

# inspect and close retained sessions
mppx sessions list
mppx sessions view <channel-id>
mppx sessions close <channel-id>
mppx sessions close --all --yes

# explicitly trust a custom session escrow advertised by the server
mppx example.com -M allowCustomEscrow=true
```

`mppx stripe address` creates a Stripe crypto deposit address for
`stripe.create({ depositAddresses })` and prints only the address:

```bash
mppx stripe address                     # print a new Tempo address
mppx stripe address --env               # write TEMPO_DEPOSIT_ADDRESS to ./.env instead
mppx stripe address -n base --env .env.local
mppx stripe address --json              # id, livemode, network and supported tokens too
```

The key comes from `--secret-key`, then `STRIPE_SECRET_KEY`, then the Stripe CLI's login
(`stripe login`; `--project-name` or `STRIPE_PROJECT_NAME` picks the project, `--live` its live
key). The Stripe CLI logs in with a restricted key (`rk_...`); if Stripe refuses it for deposit
addresses, pass a secret key with `--secret-key`.

`--session auto` is the default. Pass `new` to open another channel or a channel ID to select one
explicitly.

Tempo session clients accept only the canonical escrow contract by default. A server may advertise
its configured custom escrow in the payment challenge, but the client rejects it unless
`-M allowCustomEscrow=true` is supplied. This opt-in trusts the server-selected address; clients
that do not support custom escrows should leave it unset. See the
[session escrow trust documentation](./src/tempo/session/README.md#escrow-configuration-and-trust).

`--protocol auto` is the default: MPP is preferred when available, and x402 is used otherwise.
Pass `mpp` or `x402` to require one protocol. x402 payments use the same EVM account as EVM
charges, so `MPPX_PRIVATE_KEY` or a stored account works for both.

Payment extensions can enforce policy or prepare funds after challenge selection and confirmation,
immediately before credential creation:

```ts
import { defineConfig, Extension } from 'mppx/cli'

export default defineConfig({
  extensions: [
    Extension.from({
      async preparePayment({ challenge }) {
        await prepareFunds(challenge)
      },
    }),
  ],
})
```

Extensions run in configuration order. Throwing rejects the payment before Mppx signs it.

You can also install globally to use the `mppx` CLI from anywhere:

```bash
npm i -g mppx
```

## Payments Proxy

`mppx` exports a `Proxy` server handler so that you can create or define a 402-protected payments proxy for any API.

```ts
import { openai, stripe, Proxy } from 'mppx/proxy'
import { Mppx, Store, tempo } from 'mppx/server'

const mppx = Mppx.create({
  // Store.memory() protects against replays in one instance only; use a shared store in production
  methods: [tempo({ store: Store.memory() })],
  secretKey: process.env.MPP_SECRET_KEY!,
})

const proxy = Proxy.create({
  services: [
    openai({
      apiKey: 'sk-...',
      routes: {
        'POST /v1/chat/completions': mppx.charge({ amount: '0.05' }),
        'POST /v1/completions': mppx.tempo.session({
          amount: '0.0001',
          unitType: 'token',
        }),
        'GET /v1/models': true,
      },
    }),
    stripe({
      apiKey: 'sk-...',
      routes: {
        'POST /v1/charges': mppx.charge({ amount: '0.01' }),
        'GET /v1/customers/:id': true,
      },
    }),
  ],
})

createServer(proxy.listener) // Node.js
Bun.serve(proxy) // Bun
Deno.serve(proxy.fetch) // Deno
app.use(proxy.listener) // Express
app.all('*', (c) => proxy.fetch(c.req.raw)) // Hono
app.all('*', (c) => proxy.fetch(c.request)) // Elysia
export const GET = proxy.fetch // Next.js
export const POST = proxy.fetch // Next.js
```

This exposes the following routes:

| Route                              | Pricing                       |
| ---------------------------------- | ----------------------------- |
| `POST /openai/v1/chat/completions` | charge **$0.005**             |
| `POST /openai/v1/completions`      | session **$0.0001 per token** |
| `GET /openai/v1/models`            | free                          |
| `POST /stripe/v1/charges`          | charge **$0.01**              |
| `GET /stripe/v1/customers/:id`     | free                          |

## Protocol

Built on the ["Payment" HTTP Authentication Scheme](https://datatracker.ietf.org/doc/draft-ryan-httpauth-payment/). See [mpp-specs](https://github.com/tempoxyz/mpp-specs) for the full specification.

## License

MIT

### Accepted Tempo currencies

`tempo()`, `tempo.charge()`, `tempo.session()`, and `tempo.subscription()` offer OUSD first, followed by USDC.e on mainnet or pathUSD on Moderato (`testnet: true`). Each factory returns a group accepted directly by `Mppx.create`. Clients choose one offer; ordering does not trigger an automatic swap.

```ts
import { Mppx, Store, tempo } from 'mppx/server'
import { ousd, usdce } from 'viem/tokens'

const mppx = Mppx.create({
  methods: [
    tempo.charge({
      currencies: [ousd, usdce],
      recipient: '0x742d35Cc6634c0532925a3b844bC9e7595F8fE00',
      store: Store.memory(), // Replay protection for one instance; use a shared store in production
    }),
  ],
})
```

Omit `currencies` for the network defaults, or use `currencies: [ousd]` to accept only OUSD on mainnet. Explicit lists replace the defaults. Wire requests and handler overrides continue to use singular `currency`.

Use configured handlers such as `mppx.tempo.charge` when composing payments. Code that directly inspects a Method can destructure the group: `const [charge] = tempo.charge({ currencies: [ousd] })`. Existing sessions and subscriptions continue using their originally authorized currency.
