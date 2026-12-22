import { Hex } from 'ox'
import { createClient, custom, encodeFunctionData, parseEventLogs, zeroAddress } from 'viem'
import { sendTransaction, waitForTransactionReceipt } from 'viem/actions'
import {
  Account as TempoAccount,
  Actions,
  KeyAuthorizationManager,
  Secp256k1,
  Transaction,
} from 'viem/tempo'
import { describe, expect, test } from 'vp/test'
import { tempoNetworkConfig } from '~test/config.js'
import { validateAndBroadcast } from '~test/Method.js'
import { accounts, asset, chain, client } from '~test/tempo/viem.js'

import * as Store from '../../../Store.js'
import {
  createClosePayload,
  createOpenPayload,
  createTopUpPayload,
  createVoucherPayload,
} from '../client/ChannelOps.js'
import { getChannelState } from '../precompile/Chain.js'
import * as Channel from '../precompile/Channel.js'
import { escrowAbi } from '../precompile/escrow.abi.js'
import { tip20ChannelEscrow } from '../precompile/Protocol.js'
import { uint96 } from '../precompile/Protocol.js'
import * as ChannelStore from './ChannelStore.js'
import { session, settle } from './Session.js'

const isPrecompileTestnet = tempoNetworkConfig.enabled
const payer = accounts[2]
const payee = accounts[0]
const feePayer = accounts[1]

async function sendPrecompileCall(data: Hex.Hex, account = payer) {
  const hash = await sendTransaction(client, {
    account,
    chain,
    to: tip20ChannelEscrow,
    data,
    gasPrice: 30_000_000_000n,
  })
  const receipt = await waitForTransactionReceipt(client, { hash })
  expect(receipt.status).toBe('success')
  return receipt
}

function getSingleEvent(receipt: { logs: readonly unknown[] }, name: string) {
  const logs = parseEventLogs({
    abi: escrowAbi,
    eventName: name as never,
    logs: receipt.logs as never,
  })
  expect(logs).toHaveLength(1)
  return logs[0] as unknown as { args: Record<string, unknown> }
}

async function openRealChannel(deposit = 1_000n) {
  const salt = Hex.random(32)
  const receipt = await sendPrecompileCall(
    encodeFunctionData({
      abi: escrowAbi,
      functionName: 'open',
      args: [payee.address, zeroAddress, asset, uint96(deposit), salt, payer.address],
    }),
  )
  const opened = getSingleEvent(receipt, 'ChannelOpened')
  const descriptor = {
    payer: payer.address,
    payee: payee.address,
    operator: zeroAddress,
    token: asset,
    salt,
    authorizedSigner: payer.address,
    expiringNonceHash: opened.args.expiringNonceHash as Hex.Hex,
  } satisfies Channel.ChannelDescriptor
  const channelId = opened.args.channelId as Hex.Hex
  expect(Channel.computeId({ ...descriptor, chainId: chain.id, escrow: tip20ChannelEscrow })).toBe(
    channelId,
  )
  return { channelId, descriptor, deposit: uint96(deposit) }
}

function sessionRequest(channelId: Hex.Hex, amount = '100') {
  return {
    amount,
    currency: asset,
    recipient: payee.address,
    unitType: 'request',
    methodDetails: { chainId: chain.id, escrowContract: tip20ChannelEscrow, channelId },
  }
}

function sourceFor(account = payer): string {
  return `did:pkh:eip155:${chain.id}:${account.address}`
}

describe.runIf(isPrecompileTestnet)('precompile server session chain integration', () => {
  test('broadcasts and verifies a real precompile open credential', async () => {
    const rawStore = Store.memory()
    const store = ChannelStore.fromStore(rawStore as never)
    const method = session({
      amount: '100',
      chainId: chain.id,
      currency: asset,
      decimals: 0,
      recipient: payee.address,
      store: rawStore,
      unitType: 'request',
      getClient: () => client,
    })
    const payload = await createOpenPayload(client, payer, {
      chainId: chain.id,
      deposit: uint96(1_000n),
      initialAmount: uint96(100n),
      payee: payee.address,
      token: asset,
    })
    if (payload.action !== 'open') throw new Error('expected open payload')

    const receipt = await validateAndBroadcast(method, {
      credential: {
        challenge: {
          id: 'chain-open-challenge',
          realm: 'api.example.com',
          method: 'tempo',
          intent: 'session',
          request: sessionRequest(payload.channelId),
        } as never,
        payload,
      },
      request: sessionRequest(payload.channelId) as never,
    })

    expect(receipt.reference).toBe(payload.channelId)
    if (!('txHash' in receipt)) throw new Error('expected open txHash')
    const txReceipt = await waitForTransactionReceipt(client, { hash: receipt.txHash as Hex.Hex })
    const opened = getSingleEvent(txReceipt, 'ChannelOpened')
    expect(opened.args.channelId).toBe(payload.channelId)
    expect(opened.args.expiringNonceHash).toBe(payload.descriptor.expiringNonceHash)
    const state = await getChannelState(client, payload.channelId, tip20ChannelEscrow)
    expect(state.deposit).toBe(1_000n)
    const stored = await store.getChannel(payload.channelId)
    expect(stored?.backend).toBe('precompile')
    expect(stored?.highestVoucherAmount).toBe(100n)
  })

  test('broadcasts top-up credentials and stores event-backed deposit', async () => {
    const rawStore = Store.memory()
    const store = ChannelStore.fromStore(rawStore as never)
    const method = session({
      amount: '100',
      chainId: chain.id,
      currency: asset,
      decimals: 0,
      recipient: payee.address,
      store: rawStore,
      unitType: 'request',
      getClient: () => client,
    })
    const openPayload = await createOpenPayload(client, payer, {
      chainId: chain.id,
      deposit: uint96(500n),
      initialAmount: uint96(100n),
      payee: payee.address,
      token: asset,
    })
    if (openPayload.action !== 'open') throw new Error('expected open payload')
    await validateAndBroadcast(method, {
      credential: {
        challenge: {
          id: 'chain-topup-open',
          request: sessionRequest(openPayload.channelId),
        } as never,
        payload: openPayload,
      },
      request: sessionRequest(openPayload.channelId) as never,
    })

    const topUpPayload = await createTopUpPayload(
      client,
      payer,
      openPayload.descriptor,
      uint96(700n),
      chain.id,
    )
    const receipt = await validateAndBroadcast(method, {
      credential: {
        challenge: {
          id: 'chain-topup',
          request: sessionRequest(topUpPayload.channelId),
        } as never,
        payload: topUpPayload,
      },
      request: sessionRequest(topUpPayload.channelId) as never,
    })

    if (!('txHash' in receipt)) throw new Error('expected topUp txHash')
    const txReceipt = await waitForTransactionReceipt(client, { hash: receipt.txHash as Hex.Hex })
    const toppedUp = getSingleEvent(txReceipt, 'TopUp')
    expect(toppedUp.args.channelId).toBe(openPayload.channelId)
    expect(toppedUp.args.newDeposit).toBe(1_200n)
    const state = await getChannelState(client, openPayload.channelId, tip20ChannelEscrow)
    expect(state.deposit).toBe(1_200n)
    const stored = await store.getChannel(openPayload.channelId)
    expect(stored?.deposit).toBe(1_200n)
    expect(stored?.closeRequestedAt).toBe(0n)
  })

  test('verifies vouchers and settles against a real precompile channel', async () => {
    const rawStore = Store.memory()
    const store = ChannelStore.fromStore(rawStore as never)
    const { channelId, descriptor, deposit } = await openRealChannel(1_000n)

    await store.updateChannel(channelId, () => ({
      backend: 'precompile',
      channelId,
      chainId: chain.id,
      escrowContract: tip20ChannelEscrow,
      closeRequestedAt: 0n,
      payer: descriptor.payer,
      payee: descriptor.payee,
      token: descriptor.token,
      authorizedSigner: descriptor.authorizedSigner,
      deposit,
      settledOnChain: 0n,
      highestVoucherAmount: 0n,
      highestVoucher: null,
      spent: 0n,
      units: 0,
      finalized: false,
      createdAt: new Date().toISOString(),
      descriptor,
      operator: descriptor.operator,
      salt: descriptor.salt,
      expiringNonceHash: descriptor.expiringNonceHash,
    }))

    const method = session({
      amount: '100',
      chainId: chain.id,
      currency: asset,
      decimals: 0,
      recipient: payee.address,
      store: rawStore,
      unitType: 'request',
      getClient: () => client,
    })
    const payload = await createVoucherPayload(client, payer, descriptor, uint96(300n), chain.id)

    const receipt = await validateAndBroadcast(method, {
      credential: {
        challenge: {
          id: 'chain-challenge',
          realm: 'api.example.com',
          method: 'tempo',
          intent: 'session',
          request: sessionRequest(channelId),
        } as never,
        payload,
        source: sourceFor(),
      },
      request: sessionRequest(channelId) as never,
    })
    expect(receipt.reference).toBe(channelId)
    // A settlement captures a voucher whole, so it settles only what was spent.
    await store.updateChannel(channelId, (current) => current && { ...current, spent: 300n })

    const txHash = await settle(store, client, channelId)
    const settleReceipt = await waitForTransactionReceipt(client, { hash: txHash })
    expect(settleReceipt.status).toBe('success')
    const settled = getSingleEvent(settleReceipt, 'Settled')
    expect(settled.args.channelId).toBe(channelId)
    expect(settled.args.newSettled).toBe(300n)

    const state = await getChannelState(client, channelId, tip20ChannelEscrow)
    expect(state.settled).toBe(300n)
    const settledStore = await store.getChannel(channelId)
    expect(settledStore?.settledOnChain).toBe(300n)
  })

  test('settles a real precompile channel with fee-payer sponsorship', async () => {
    const rawStore = Store.memory()
    const store = ChannelStore.fromStore(rawStore as never)
    const { channelId, descriptor, deposit } = await openRealChannel(1_000n)

    const voucher = await createVoucherPayload(client, payer, descriptor, uint96(250n), chain.id)
    if (voucher.action !== 'voucher') throw new Error('expected voucher payload')
    await store.updateChannel(channelId, () => ({
      backend: 'precompile',
      channelId,
      chainId: chain.id,
      escrowContract: tip20ChannelEscrow,
      closeRequestedAt: 0n,
      payer: descriptor.payer,
      payee: descriptor.payee,
      token: descriptor.token,
      authorizedSigner: descriptor.authorizedSigner,
      deposit,
      settledOnChain: 0n,
      highestVoucherAmount: 250n,
      highestVoucher: {
        channelId,
        cumulativeAmount: 250n,
        signature: voucher.signature,
      },
      spent: 250n,
      units: 1,
      finalized: false,
      createdAt: new Date().toISOString(),
      descriptor,
      operator: descriptor.operator,
      salt: descriptor.salt,
      expiringNonceHash: descriptor.expiringNonceHash,
    }))

    const txHash = await settle(store, client, channelId, {
      account: payee,
      feePayer,
      feeToken: asset,
    })
    const receipt = await waitForTransactionReceipt(client, { hash: txHash })
    expect(receipt.status).toBe('success')
    const settled = getSingleEvent(receipt, 'Settled')
    expect(settled.args.channelId).toBe(channelId)
    expect(settled.args.newSettled).toBe(250n)
  })

  test('accepts vouchers again after a server close expired without closing the channel', async () => {
    const rawStore = Store.memory()
    const store = ChannelStore.fromStore(rawStore as never)
    const { channelId, descriptor, deposit } = await openRealChannel(1_000n)
    // A close marked two minutes ago whose transaction never landed.
    const staleCloseRequestedAt = BigInt(Math.floor(Date.now() / 1000) - 120)
    await store.updateChannel(channelId, () => ({
      backend: 'precompile',
      channelId,
      chainId: chain.id,
      escrowContract: tip20ChannelEscrow,
      closeRequestedAt: staleCloseRequestedAt,
      payer: descriptor.payer,
      payee: descriptor.payee,
      token: descriptor.token,
      authorizedSigner: descriptor.authorizedSigner,
      deposit,
      settledOnChain: 0n,
      highestVoucherAmount: 0n,
      highestVoucher: null,
      spent: 0n,
      units: 0,
      finalized: false,
      createdAt: new Date().toISOString(),
      descriptor,
      operator: descriptor.operator,
      salt: descriptor.salt,
      expiringNonceHash: descriptor.expiringNonceHash,
    }))
    const method = session({
      amount: '100',
      chainId: chain.id,
      currency: asset,
      decimals: 0,
      recipient: payee.address,
      store: rawStore,
      unitType: 'request',
      getClient: () => client,
    })
    const challenge = {
      id: 'chain-expired-close',
      realm: 'api.example.com',
      method: 'tempo',
      intent: 'session',
      request: sessionRequest(channelId),
    } as never

    const voucher = await createVoucherPayload(client, payer, descriptor, uint96(300n), chain.id)
    await validateAndBroadcast(method, {
      credential: { challenge, payload: voucher, source: sourceFor() },
      request: sessionRequest(channelId) as never,
    })
    expect(await store.getChannel(channelId)).toMatchObject({
      closeRequestedAt: 0n,
      highestVoucherAmount: 300n,
    })

    const close = await createClosePayload(client, payer, descriptor, uint96(300n), chain.id)
    const receipt = await validateAndBroadcast(method, {
      credential: { challenge, payload: close },
      request: sessionRequest(channelId) as never,
    })
    if (!('txHash' in receipt)) throw new Error('expected close txHash')
    // A landed close pays out the deposit, which keeps reconciliation from reopening the channel.
    expect((await getChannelState(client, channelId, tip20ChannelEscrow)).deposit).toBe(0n)
  })

  test('leaves charges accepted during a real settlement due for the next one', async () => {
    const rawStore = Store.memory()
    const store = ChannelStore.fromStore(rawStore as never)
    const { channelId, descriptor, deposit } = await openRealChannel(1_000n)

    const voucher = await createVoucherPayload(client, payer, descriptor, uint96(250n), chain.id)
    if (voucher.action !== 'voucher') throw new Error('expected voucher payload')
    await store.updateChannel(channelId, () => ({
      backend: 'precompile',
      channelId,
      chainId: chain.id,
      escrowContract: tip20ChannelEscrow,
      closeRequestedAt: 0n,
      payer: descriptor.payer,
      payee: descriptor.payee,
      token: descriptor.token,
      authorizedSigner: descriptor.authorizedSigner,
      deposit,
      settledOnChain: 0n,
      highestVoucherAmount: 250n,
      highestVoucher: {
        channelId,
        cumulativeAmount: 250n,
        signature: voucher.signature,
      },
      spent: 250n,
      units: 1,
      finalized: false,
      createdAt: new Date().toISOString(),
      descriptor,
      operator: descriptor.operator,
      salt: descriptor.salt,
      expiringNonceHash: descriptor.expiringNonceHash,
    }))

    // Hold the receipt read so another request is charged while settle() waits for confirmation.
    const receiptRequested = Promise.withResolvers<void>()
    const releaseReceipt = Promise.withResolvers<void>()
    const gatedClient = createClient({
      account: client.account,
      chain,
      transport: custom({
        async request(parameters) {
          if (parameters.method === 'eth_getTransactionReceipt') {
            receiptRequested.resolve()
            await releaseReceipt.promise
          }
          return client.request(parameters as never)
        },
      }),
    })
    const settlement = settle(store, gatedClient, channelId)
    await receiptRequested.promise
    await store.updateChannel(channelId, (current) =>
      current ? { ...current, spent: 350n, units: 2 } : current,
    )
    releaseReceipt.resolve()
    await settlement

    const settled = await store.getChannel(channelId)
    expect(settled).toMatchObject({
      lastSettlementSpent: 250n,
      lastSettlementUnits: 1,
      settledOnChain: 250n,
      spent: 350n,
      units: 2,
    })
  })

  test('closes a real precompile channel with fee-payer sponsorship', async () => {
    const rawStore = Store.memory()
    const store = ChannelStore.fromStore(rawStore as never)
    const { channelId, descriptor, deposit } = await openRealChannel(1_000n)
    await store.updateChannel(channelId, () => ({
      backend: 'precompile',
      channelId,
      chainId: chain.id,
      escrowContract: tip20ChannelEscrow,
      closeRequestedAt: 0n,
      payer: descriptor.payer,
      payee: descriptor.payee,
      token: descriptor.token,
      authorizedSigner: descriptor.authorizedSigner,
      deposit,
      settledOnChain: 0n,
      highestVoucherAmount: 300n,
      highestVoucher: null,
      spent: 300n,
      units: 3,
      finalized: false,
      createdAt: new Date().toISOString(),
      descriptor,
      operator: descriptor.operator,
      salt: descriptor.salt,
      expiringNonceHash: descriptor.expiringNonceHash,
    }))
    const method = session({
      account: payee,
      amount: '100',
      chainId: chain.id,
      currency: asset,
      decimals: 0,
      feePayer,
      feeToken: asset,
      recipient: payee.address,
      store: rawStore,
      unitType: 'request',
      getClient: () => client,
    })
    const payload = await createClosePayload(client, payer, descriptor, uint96(300n), chain.id)

    const receipt = await validateAndBroadcast(method, {
      credential: {
        challenge: {
          id: 'chain-sponsored-close',
          request: sessionRequest(channelId),
        } as never,
        payload,
      },
      request: sessionRequest(channelId) as never,
    })
    if (!('txHash' in receipt)) throw new Error('expected sponsored close txHash')
    const closeReceipt = await waitForTransactionReceipt(client, {
      hash: receipt.txHash as Hex.Hex,
    })
    expect(closeReceipt.status).toBe('success')
    const closed = getSingleEvent(closeReceipt, 'ChannelClosed')
    expect(closed.args.channelId).toBe(channelId)
    expect(closed.args.settledToPayee).toBe(300n)
  })

  test('closes a real precompile channel only after a successful close receipt', async () => {
    const rawStore = Store.memory()
    const store = ChannelStore.fromStore(rawStore as never)
    const { channelId, descriptor, deposit } = await openRealChannel(1_000n)

    await store.updateChannel(channelId, () => ({
      backend: 'precompile',
      channelId,
      chainId: chain.id,
      escrowContract: tip20ChannelEscrow,
      closeRequestedAt: 0n,
      payer: descriptor.payer,
      payee: descriptor.payee,
      token: descriptor.token,
      authorizedSigner: descriptor.authorizedSigner,
      deposit,
      settledOnChain: 0n,
      highestVoucherAmount: 300n,
      highestVoucher: null,
      spent: 300n,
      units: 3,
      finalized: false,
      createdAt: new Date().toISOString(),
      descriptor,
      operator: descriptor.operator,
      salt: descriptor.salt,
      expiringNonceHash: descriptor.expiringNonceHash,
    }))

    const method = session({
      amount: '100',
      chainId: chain.id,
      currency: asset,
      decimals: 0,
      recipient: payee.address,
      store: rawStore,
      unitType: 'request',
      getClient: () => client,
    })
    const payload = await createClosePayload(client, payer, descriptor, uint96(300n), chain.id)

    const receipt = await validateAndBroadcast(method, {
      credential: {
        challenge: {
          id: 'chain-close',
          realm: 'api.example.com',
          method: 'tempo',
          intent: 'session',
          request: sessionRequest(channelId),
        } as never,
        payload,
      },
      request: sessionRequest(channelId) as never,
    })

    if (!('txHash' in receipt)) throw new Error('expected close txHash')
    const closeReceipt = await waitForTransactionReceipt(client, {
      hash: receipt.txHash as Hex.Hex,
    })
    expect(closeReceipt.status).toBe('success')
    const closed = getSingleEvent(closeReceipt, 'ChannelClosed')
    expect(closed.args.channelId).toBe(channelId)
    expect(closed.args.settledToPayee).toBe(300n)
    const stored = await store.getChannel(channelId)
    expect(stored?.finalized).toBe(true)
    expect(stored?.settledOnChain).toBe(300n)
  })
})

describe.runIf(isPrecompileTestnet)('sponsored session open with a fresh access key', () => {
  // An access key used for the first time carries the root account's keyAuthorization, which
  // installs the key in the same transaction as the channel open.
  async function freshAccessKeyOpen() {
    const root = TempoAccount.fromSecp256k1(Hex.random(32))
    await Actions.token.transferSync(client, {
      account: payer,
      amount: 10_000n,
      feeToken: asset,
      to: root.address,
      token: asset,
    })
    const rawStore = Store.memory()
    const keyAuthorizationManager = KeyAuthorizationManager.memory()
    const accessKey = TempoAccount.fromSecp256k1(Secp256k1.randomPrivateKey(), {
      access: root,
      keyAuthorizationManager,
    })
    const keyAuthorization = await root.signKeyAuthorization(
      { accessKeyAddress: accessKey.accessKeyAddress, keyType: accessKey.keyType },
      { chainId: BigInt(chain.id) },
    )
    await keyAuthorizationManager.set(
      { accessKey: accessKey.accessKeyAddress, address: root.address, chainId: chain.id },
      keyAuthorization,
    )
    const method = session({
      account: payee,
      amount: '100',
      chainId: chain.id,
      currency: asset,
      decimals: 0,
      feePayer,
      feeToken: asset,
      recipient: payee.address,
      store: rawStore,
      unitType: 'request',
      getClient: () => client,
    })
    const payload = await createOpenPayload(client, accessKey, {
      chainId: chain.id,
      deposit: uint96(1_000n),
      feePayer: true,
      initialAmount: uint96(100n),
      payee: payee.address,
      token: asset,
    })
    if (payload.action !== 'open') throw new Error('expected open payload')
    const signed = Transaction.deserialize(
      payload.transaction as Transaction.TransactionSerializedTempo,
    )
    expect(signed.keyAuthorization).toBeDefined()
    const base = sessionRequest(payload.channelId)
    const request = { ...base, methodDetails: { ...base.methodDetails, feePayer: true } }
    const verify = () =>
      validateAndBroadcast(method, {
        credential: {
          challenge: {
            id: 'chain-sponsored-access-key-open',
            realm: 'api.example.com',
            method: 'tempo',
            intent: 'session',
            request,
          } as never,
          payload,
        },
        request: request as never,
      })
    return {
      accessKey,
      channelId: payload.channelId,
      descriptor: payload.descriptor,
      method,
      rawStore,
      request,
      verify,
    }
  }

  test('sponsors the open that installs the access key', async () => {
    const { channelId, verify } = await freshAccessKeyOpen()
    const receipt = await verify()
    if (!('txHash' in receipt)) throw new Error('expected open txHash')
    const txReceipt = await waitForTransactionReceipt(client, { hash: receipt.txHash as Hex.Hex })
    expect(txReceipt.status).toBe('success')
    expect(txReceipt.feePayer?.toLowerCase()).toBe(feePayer.address.toLowerCase())
    const state = await getChannelState(client, channelId, tip20ChannelEscrow)
    expect(state.deposit).toBe(1_000n)
  })

  test('pays and closes a session with the access key', async () => {
    const { accessKey, channelId, descriptor, method, rawStore, request, verify } =
      await freshAccessKeyOpen()
    const openReceipt = await verify()
    if (!('txHash' in openReceipt)) throw new Error('expected open txHash')
    await waitForTransactionReceipt(client, { hash: openReceipt.txHash as Hex.Hex })

    const challenge = {
      realm: 'api.example.com',
      method: 'tempo',
      intent: 'session',
      request,
    }
    const voucher = await createVoucherPayload(
      client,
      accessKey,
      descriptor,
      uint96(300n),
      chain.id,
    )
    const voucherReceipt = await validateAndBroadcast(method, {
      credential: {
        challenge: { ...challenge, id: 'chain-access-key-voucher' } as never,
        payload: voucher,
        source: sourceFor(accessKey),
      },
      request: request as never,
    })
    expect(voucherReceipt.reference).toBe(channelId)
    // A charge records spend; the close settles what was spent.
    await ChannelStore.fromStore(rawStore as never).updateChannel(
      channelId,
      (current) => current && { ...current, spent: 300n },
    )

    const close = await createClosePayload(client, accessKey, descriptor, uint96(300n), chain.id)
    const closeReceipt = await validateAndBroadcast(method, {
      credential: {
        challenge: { ...challenge, id: 'chain-access-key-close' } as never,
        payload: close,
        source: sourceFor(accessKey),
      },
      request: request as never,
    })
    if (!('txHash' in closeReceipt)) throw new Error('expected close txHash')
    const txReceipt = await waitForTransactionReceipt(client, {
      hash: closeReceipt.txHash as Hex.Hex,
    })
    expect(txReceipt.status).toBe('success')
    const closed = getSingleEvent(txReceipt, 'ChannelClosed')
    expect(closed.args.channelId).toBe(channelId)
    expect(closed.args.settledToPayee).toBe(300n)
  })
})
