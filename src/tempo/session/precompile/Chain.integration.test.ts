import { Hex } from 'ox'
import {
  type Address,
  encodeFunctionData,
  isAddressEqual,
  maxUint256,
  parseEventLogs,
  zeroAddress,
} from 'viem'
import { sendTransaction, waitForTransactionReceipt } from 'viem/actions'
import { Transaction } from 'viem/tempo'
import { describe, expect, test } from 'vp/test'
import { tempoNetworkConfig } from '~test/config.js'
import { accounts, asset, chain, client } from '~test/tempo/viem.js'

import * as Store from '../../../Store.js'
import { createOpenPayload, createTopUpPayload } from '../client/ChannelOps.js'
import * as ChannelStore from '../server/ChannelStore.js'
import { superviseCloses } from '../server/CloseSupervisor.js'
import * as Chain from './Chain.js'
import * as Channel from './Channel.js'
import { escrowAbi } from './escrow.abi.js'
import { tip20ChannelEscrow } from './Protocol.js'
import { uint96 } from './Protocol.js'
import * as Voucher from './Voucher.js'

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

function expectExpiringNonce(serializedTransaction: Hex.Hex) {
  const transaction = Transaction.deserialize(
    serializedTransaction as Transaction.TransactionSerializedTempo,
  ) as unknown as { nonce: number; nonceKey: bigint; validBefore?: bigint }
  // Expiring nonces carry a random 48-bit discriminator in `nonce`.
  expect(transaction.nonce).toBeLessThan(2 ** 48)
  expect(transaction.nonceKey).toBe(maxUint256)
  expect(transaction.validBefore).toBeDefined()
}

async function openChannel(parameters: { deposit?: bigint | undefined } = {}) {
  const deposit = uint96(parameters.deposit ?? 1_000n)
  const salt = Hex.random(32)
  const data = encodeFunctionData({
    abi: escrowAbi,
    functionName: 'open',
    args: [payee.address, zeroAddress, asset, deposit, salt, payer.address],
  })
  const receipt = await sendPrecompileCall(data)
  const opened = getSingleEvent(receipt, 'ChannelOpened')
  const expiringNonceHash = opened.args.expiringNonceHash as Hex.Hex
  const channelId = opened.args.channelId as Hex.Hex
  const descriptor = {
    payer: payer.address,
    payee: payee.address,
    operator: zeroAddress,
    token: asset,
    salt,
    authorizedSigner: payer.address,
    expiringNonceHash,
  } satisfies Channel.ChannelDescriptor
  expect(
    Channel.computeId({
      ...descriptor,
      chainId: chain.id,
      escrow: tip20ChannelEscrow,
    }),
  ).toBe(channelId)
  return { channelId, descriptor, deposit }
}

describe.runIf(isPrecompileTestnet)('TIP20EscrowChannel precompile chain operations', () => {
  test('opens a channel, parses ChannelOpened, and reads channel state', async () => {
    const { channelId, descriptor, deposit } = await openChannel()

    const state = await Chain.getChannelState(client, channelId, tip20ChannelEscrow)
    expect(state.deposit).toBe(deposit)
    expect(state.settled).toBe(0n)
    expect(state.closeRequestedAt).toBe(0)

    const channel = await Chain.getChannel(client, descriptor, tip20ChannelEscrow)
    expect(isAddressEqual(channel.descriptor.payer as Address, payer.address)).toBe(true)
    expect(isAddressEqual(channel.descriptor.payee as Address, payee.address)).toBe(true)
    expect(channel.state.deposit).toBe(deposit)
  })

  test('topUp updates precompile channel state and emits TopUp', async () => {
    const { channelId, descriptor, deposit } = await openChannel({
      deposit: 1_000n,
    })
    const additionalDeposit = uint96(750n)

    const receipt = await sendPrecompileCall(
      encodeFunctionData({
        abi: escrowAbi,
        functionName: 'topUp',
        args: [descriptor, additionalDeposit],
      }),
    )
    const topUp = getSingleEvent(receipt, 'TopUp')
    expect(topUp.args.channelId).toBe(channelId)
    expect(topUp.args.additionalDeposit).toBe(additionalDeposit)
    expect(topUp.args.newDeposit).toBe(deposit + additionalDeposit)

    const state = await Chain.getChannelState(client, channelId, tip20ChannelEscrow)
    expect(state.deposit).toBe(deposit + additionalDeposit)
  })

  test('broadcastOpenTransaction broadcasts a real client-signed open transaction', async () => {
    const deposit = uint96(1_250n)
    const payload = await createOpenPayload(client, payer, {
      chainId: chain.id,
      deposit,
      initialAmount: uint96(100n),
      payee: payee.address,
      token: asset,
    })
    if (payload.action !== 'open') throw new Error('expected open payload')
    expectExpiringNonce(payload.transaction)

    const transaction = Transaction.deserialize(
      payload.transaction as Transaction.TransactionSerializedTempo,
    )
    const expiringNonceHash = Channel.computeExpiringNonceHash(
      transaction as Channel.ExpiringNonceTransaction,
      { sender: payer.address },
    )

    const result = await Chain.broadcastOpenTransaction({
      chainId: chain.id,
      client,
      escrowContract: tip20ChannelEscrow,
      expectedAuthorizedSigner: payload.descriptor.authorizedSigner,
      expectedChannelId: payload.channelId,
      expectedCurrency: asset,
      expectedExpiringNonceHash: expiringNonceHash,
      expectedOperator: payload.descriptor.operator,
      expectedPayee: payee.address,
      expectedPayer: payer.address,
      serializedTransaction: payload.transaction,
    })

    expect(result.txHash).toMatch(/^0x[0-9a-f]{64}$/i)
    expect(isAddressEqual(result.descriptor.payer, payload.descriptor.payer)).toBe(true)
    expect(isAddressEqual(result.descriptor.payee, payload.descriptor.payee)).toBe(true)
    expect(isAddressEqual(result.descriptor.operator, payload.descriptor.operator)).toBe(true)
    expect(isAddressEqual(result.descriptor.token, payload.descriptor.token)).toBe(true)
    expect(
      isAddressEqual(result.descriptor.authorizedSigner, payload.descriptor.authorizedSigner),
    ).toBe(true)
    expect(result.descriptor.salt).toBe(payload.descriptor.salt)
    expect(result.descriptor.expiringNonceHash).toBe(payload.descriptor.expiringNonceHash)
    expect(result.expiringNonceHash).toBe(expiringNonceHash)
    expect(result.openDeposit).toBe(deposit)
    expect(result.state.deposit).toBe(deposit)
    expect(result.state.settled).toBe(0n)
    expect(result.state.closeRequestedAt).toBe(0)
  })

  test('broadcastOpenTransaction broadcasts a real fee-sponsored open transaction', async () => {
    const deposit = uint96(1_300n)
    const payload = await createOpenPayload(client, payer, {
      chainId: chain.id,
      deposit,
      feePayer: true,
      initialAmount: uint96(100n),
      payee: payee.address,
      token: asset,
    })
    if (payload.action !== 'open') throw new Error('expected open payload')

    const result = await Chain.broadcastOpenTransaction({
      chainId: chain.id,
      client,
      escrowContract: tip20ChannelEscrow,
      expectedAuthorizedSigner: payload.descriptor.authorizedSigner,
      expectedChannelId: payload.channelId,
      expectedCurrency: asset,
      expectedExpiringNonceHash: payload.descriptor.expiringNonceHash,
      expectedOperator: payload.descriptor.operator,
      expectedPayee: payee.address,
      expectedPayer: payer.address,
      feePayer,
      serializedTransaction: payload.transaction,
    })

    expect(result.txHash).toMatch(/^0x[0-9a-f]{64}$/i)
    expect(result.openDeposit).toBe(deposit)
    expect(result.state.deposit).toBe(deposit)
  })

  test('broadcastTopUpTransaction broadcasts a real client-signed top-up transaction', async () => {
    const opened = await createOpenPayload(client, payer, {
      chainId: chain.id,
      deposit: uint96(1_000n),
      initialAmount: uint96(100n),
      payee: payee.address,
      token: asset,
    })
    if (opened.action !== 'open') throw new Error('expected open payload')
    await Chain.broadcastOpenTransaction({
      chainId: chain.id,
      client,
      escrowContract: tip20ChannelEscrow,
      expectedAuthorizedSigner: opened.descriptor.authorizedSigner,
      expectedChannelId: opened.channelId,
      expectedCurrency: asset,
      expectedExpiringNonceHash: opened.descriptor.expiringNonceHash,
      expectedOperator: opened.descriptor.operator,
      expectedPayee: payee.address,
      expectedPayer: payer.address,
      serializedTransaction: opened.transaction,
    })

    const additionalDeposit = uint96(600n)
    const topUp = await createTopUpPayload(
      client,
      payer,
      opened.descriptor,
      additionalDeposit,
      chain.id,
    )
    if (topUp.action !== 'topUp') throw new Error('expected topUp payload')
    expectExpiringNonce(topUp.transaction)

    const result = await Chain.broadcastTopUpTransaction({
      additionalDeposit,
      chainId: chain.id,
      client,
      descriptor: opened.descriptor,
      escrowContract: tip20ChannelEscrow,
      expectedChannelId: opened.channelId,
      expectedCurrency: asset,
      serializedTransaction: topUp.transaction,
    })

    expect(result.txHash).toMatch(/^0x[0-9a-f]{64}$/i)
    expect(result.newDeposit).toBe(1_600n)
    expect(result.state.deposit).toBe(1_600n)
  })

  test('broadcastTopUpTransaction broadcasts a real fee-sponsored top-up transaction', async () => {
    const opened = await createOpenPayload(client, payer, {
      chainId: chain.id,
      deposit: uint96(1_000n),
      initialAmount: uint96(100n),
      payee: payee.address,
      token: asset,
    })
    if (opened.action !== 'open') throw new Error('expected open payload')
    await Chain.broadcastOpenTransaction({
      chainId: chain.id,
      client,
      escrowContract: tip20ChannelEscrow,
      expectedAuthorizedSigner: opened.descriptor.authorizedSigner,
      expectedChannelId: opened.channelId,
      expectedCurrency: asset,
      expectedExpiringNonceHash: opened.descriptor.expiringNonceHash,
      expectedOperator: opened.descriptor.operator,
      expectedPayee: payee.address,
      expectedPayer: payer.address,
      serializedTransaction: opened.transaction,
    })

    const additionalDeposit = uint96(700n)
    const topUp = await createTopUpPayload(
      client,
      payer,
      opened.descriptor,
      additionalDeposit,
      chain.id,
      true,
    )
    if (topUp.action !== 'topUp') throw new Error('expected topUp payload')

    const result = await Chain.broadcastTopUpTransaction({
      additionalDeposit,
      chainId: chain.id,
      client,
      descriptor: opened.descriptor,
      escrowContract: tip20ChannelEscrow,
      expectedChannelId: opened.channelId,
      expectedCurrency: asset,
      feePayer,
      serializedTransaction: topUp.transaction,
    })

    expect(result.txHash).toMatch(/^0x[0-9a-f]{64}$/i)
    expect(result.newDeposit).toBe(1_700n)
    expect(result.state.deposit).toBe(1_700n)
  })

  test('settles a signed voucher against the descriptor', async () => {
    const { channelId, descriptor } = await openChannel({ deposit: 1_000n })
    const cumulativeAmount = uint96(400n)
    const signature = await Voucher.signVoucher(
      client,
      payer,
      { channelId, cumulativeAmount },
      tip20ChannelEscrow,
      chain.id,
    )

    const receipt = await sendPrecompileCall(
      encodeFunctionData({
        abi: escrowAbi,
        functionName: 'settle',
        args: [descriptor, cumulativeAmount, signature],
      }),
      payee,
    )
    const settled = getSingleEvent(receipt, 'Settled')
    expect(settled.args.channelId).toBe(channelId)
    expect(settled.args.cumulativeAmount).toBe(cumulativeAmount)

    const state = await Chain.getChannelState(client, channelId, tip20ChannelEscrow)
    expect(state.settled).toBe(cumulativeAmount)
  })

  test.each([0n, 400n])(
    'superviseCloses with closeSettled refunds a channel settled at %s without a voucher',
    async (settled) => {
      const { channelId, descriptor, deposit } = await openChannel({ deposit: 1_000n })
      if (settled > 0n) {
        const signature = await Voucher.signVoucher(
          client,
          payer,
          { channelId, cumulativeAmount: uint96(settled) },
          tip20ChannelEscrow,
          chain.id,
        )
        await sendPrecompileCall(
          encodeFunctionData({
            abi: escrowAbi,
            functionName: 'settle',
            args: [descriptor, settled, signature],
          }),
          payee,
        )
      }
      await sendPrecompileCall(
        encodeFunctionData({ abi: escrowAbi, functionName: 'requestClose', args: [descriptor] }),
      )
      const store = ChannelStore.fromStore(Store.memory())
      await store.updateChannel(channelId, () => ({
        authorizedSigner: descriptor.authorizedSigner,
        backend: 'precompile',
        chainId: chain.id,
        channelId,
        closeRequestedAt: 0n,
        createdAt: new Date().toISOString(),
        deposit,
        descriptor,
        escrowContract: tip20ChannelEscrow,
        expiringNonceHash: descriptor.expiringNonceHash,
        finalized: false,
        highestVoucher: null,
        highestVoucherAmount: 0n,
        operator: descriptor.operator,
        payee: descriptor.payee,
        payer: descriptor.payer,
        salt: descriptor.salt,
        settledOnChain: settled,
        spent: settled,
        token: descriptor.token,
        units: 0,
      }))
      const parameters = { account: payee, channelIds: [channelId], client, store }

      const supervision = await superviseCloses({ ...parameters, closeSettled: true })

      expect(supervision.channels).toEqual([
        { channelId, outcome: 'closed', txHash: expect.any(String) },
      ])
      const receipt = await waitForTransactionReceipt(client, {
        hash: supervision.channels[0]!.txHash!,
      })
      expect(getSingleEvent(receipt, 'ChannelClosed').args).toMatchObject({
        refundedToPayer: deposit - settled,
        settledToPayee: settled,
      })
      expect(await store.getChannel(channelId)).toMatchObject({ deposit: 0n, finalized: true })
    },
  )
})
