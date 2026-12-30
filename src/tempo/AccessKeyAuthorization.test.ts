import { Challenge, Credential, Receipt } from 'mppx'
import { Mppx as Mppx_client, tempo as tempo_client } from 'mppx/client'
import { Mppx as Mppx_server } from 'mppx/server'
import { KeyAuthorization } from 'ox/tempo'
import { type Address, createClient, custom, type Hex } from 'viem'
import {
  Account as TempoAccount,
  KeyAuthorizationManager,
  Relay,
  Secp256k1,
  Transaction,
} from 'viem/tempo'
import { describe, expect, test } from 'vp/test'
import { tempoNetwork } from '~test/config.js'
import * as Http from '~test/Http.js'
import { accounts, asset as currency, chain, fundAccount, http } from '~test/tempo/viem.js'

import * as Store from '../Store.js'
import { charge } from './client/Charge.js'
import * as Methods from './Methods.js'
import * as tempo_server from './server/index.js'

type ChargeCredentialPayload =
  | { hash: Hex; type: 'hash' }
  | { signature: Hex; type: 'proof' | 'transaction' }

const rootAccount = TempoAccount.fromSecp256k1(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
)
const recipient = '0x2222222222222222222222222222222222222222' as Address
const isLocalnet = tempoNetwork === 'localnet'

type ChargeRequest = ReturnType<typeof Methods.charge.schema.request.parse>

function createChargeChallenge(
  overrides: Partial<Parameters<typeof Methods.charge.schema.request.parse>[0]> = {},
): Challenge.Challenge<ChargeRequest, 'charge', 'tempo'> {
  const request = Methods.charge.schema.request.parse({
    amount: '1000000',
    chainId: chain.id,
    currency,
    decimals: 6,
    recipient,
    ...overrides,
  })
  return Challenge.from({
    id: 'test-challenge-id',
    intent: 'charge',
    method: 'tempo',
    realm: 'api.example.com',
    request,
  }) as Challenge.Challenge<ChargeRequest, 'charge', 'tempo'>
}

async function createAccessKeyClient() {
  const keyAuthorizationManager = KeyAuthorizationManager.memory()
  const accessKey = TempoAccount.fromSecp256k1(Secp256k1.randomPrivateKey(), {
    access: rootAccount,
    keyAuthorizationManager,
  })
  const keyAuthorization = await rootAccount.signKeyAuthorization(
    {
      accessKeyAddress: accessKey.accessKeyAddress,
      keyType: accessKey.keyType,
    },
    {
      chainId: BigInt(chain.id),
    },
  )
  await keyAuthorizationManager.set(
    {
      accessKey: accessKey.accessKeyAddress,
      address: rootAccount.address,
      chainId: chain.id,
    },
    keyAuthorization,
  )

  const signedTransactions: Transaction.TransactionSerializedTempo[] = []
  const rpcClient = createClient({ chain, transport: http() })

  const client = createClient({
    account: accessKey,
    chain,
    transport: custom({
      async request({ method, params }: { method: string; params?: readonly unknown[] }) {
        if (method === 'eth_sendRawTransaction' || method === 'eth_sendRawTransactionSync')
          signedTransactions.push(params?.[0] as Transaction.TransactionSerializedTempo)
        return rpcClient.request({ method, params } as never)
      },
    }),
  })

  return { accessKey, client, keyAuthorization, signedTransactions }
}

function expectTransactionKeyAuthorization(
  serializedTransaction: Hex,
  keyAuthorization: Awaited<ReturnType<typeof rootAccount.signKeyAuthorization>>,
) {
  const transaction = Transaction.deserialize(
    serializedTransaction as Transaction.TransactionSerializedTempo,
  )
  expect(transaction.keyAuthorization).toEqual(keyAuthorization)
}

describe.runIf(isLocalnet)('Tempo access-key authorization attachment', () => {
  test('tempo.charge pull signs a prepared transaction with keyAuthorization', async () => {
    const { accessKey, client, keyAuthorization } = await createAccessKeyClient()
    const method = charge({
      account: accessKey,
      getClient: () => client,
      mode: 'pull',
    })

    const credential = Credential.deserialize<ChargeCredentialPayload>(
      await method.createCredential({
        challenge: createChargeChallenge({ supportedModes: ['pull'] }),
        context: {},
      }),
    )

    expect(credential.payload.type).toBe('transaction')
    if (credential.payload.type !== 'transaction') throw new Error('unexpected credential type')
    expectTransactionKeyAuthorization(credential.payload.signature as Hex, keyAuthorization)
  })

  test('tempo.charge push fallback sends a prepared transaction with keyAuthorization', async () => {
    const { accessKey, client, keyAuthorization, signedTransactions } =
      await createAccessKeyClient()
    const method = charge({
      account: accessKey,
      getClient: () => client,
      mode: 'push',
    })

    const credential = Credential.deserialize<ChargeCredentialPayload>(
      await method.createCredential({
        challenge: createChargeChallenge({ supportedModes: ['push'] }),
        context: {},
      }),
    )

    expect(credential.payload.type).toBe('hash')
    expect(signedTransactions).toHaveLength(1)
    expectTransactionKeyAuthorization(signedTransactions[0]!, keyAuthorization)
  })

  test('tempo.charge settles a first access-key payment through a hosted fee payer', async () => {
    const { accessKey, client, keyAuthorization } = await createAccessKeyClient()
    const rpcClient = createClient({ chain, transport: http() })
    const sponsor = accounts[3]
    await fundAccount({ address: sponsor.address, token: currency })

    // A real fee-payer relay (viem's `Relay.feePayer`) on the localnet, served
    // over HTTP JSON-RPC like a hosted sponsor. viem's relay also accepts ox's
    // decoded key authorization, so the server first reads `keyAuthorization`
    // in RPC shape only, as the hosted fee payer does, and fails with a 500 otherwise.
    const relay = Relay.create({
      client: rpcClient,
      plugins: [Relay.feePayer({ account: sponsor, feeToken: currency })],
    })
    const feePayerMethods: string[] = []
    const feePayerKeyAuthorizations: ReturnType<typeof KeyAuthorization.fromRpc>[] = []
    const feePayerServer = await Http.createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const request = JSON.parse(body)
      feePayerMethods.push(request.method)
      const rpcKeyAuthorization = request.params?.[0]?.keyAuthorization
      if (rpcKeyAuthorization !== undefined) {
        try {
          if (typeof rpcKeyAuthorization.keyId !== 'string') throw new Error('missing keyId')
          feePayerKeyAuthorizations.push(KeyAuthorization.fromRpc(rpcKeyAuthorization))
        } catch {
          res.statusCode = 500
          res.end()
          return
        }
      }
      const response = await relay.fetch(
        new Request(feePayerServer.url, {
          body,
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }),
      )
      res.statusCode = response.status
      res.setHeader('content-type', 'application/json')
      res.end(await response.text())
    })

    const server = Mppx_server.create({
      methods: [
        tempo_server.charge({
          store: Store.memory(),
          currency,
          feePayer: { url: feePayerServer.url },
          getClient: () => rpcClient,
          recipient,
          supportedModes: ['pull'],
        }),
      ],
      realm: 'api.example.com',
      secretKey: 'test-secret-key-test-secret-key-32',
    })
    const httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx_server.toNodeListener(server.charge({ amount: '1' }))(req, res)
      if (result.status === 402) return
      res.end('OK')
    })
    const mppx = Mppx_client.create({
      polyfill: false,
      methods: [tempo_client({ account: accessKey, getClient: () => client, mode: 'pull' })],
    })

    try {
      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)
      const receipt = Receipt.fromResponse(response)
      expect(receipt.status).toBe('success')
      expect(feePayerMethods).toContain('eth_fillTransaction')
      expect(feePayerKeyAuthorizations).toHaveLength(1)
      expect(KeyAuthorization.toRpc(feePayerKeyAuthorizations[0]! as never)).toEqual(
        KeyAuthorization.toRpc(keyAuthorization as never),
      )

      // The settled transaction carried the inline authorization and the relay paid its fee.
      const transaction = await rpcClient.request({
        method: 'eth_getTransactionByHash',
        params: [receipt.reference as Hex],
      })
      expect(transaction).toMatchObject({
        keyAuthorization: { keyId: accessKey.accessKeyAddress.toLowerCase() },
      })
      const transactionReceipt = await rpcClient.request({
        method: 'eth_getTransactionReceipt',
        params: [receipt.reference as Hex],
      })
      expect(transactionReceipt).toMatchObject({
        feePayer: sponsor.address.toLowerCase(),
        status: '0x1',
      })
    } finally {
      httpServer.close()
      feePayerServer.close()
    }
  })
})
