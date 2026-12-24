import { Challenge, Credential } from 'mppx'
import type { Address, Hex } from 'viem'
import { describe, expect, test, vi } from 'vp/test'

import * as Store from '../../../Store.js'
import { chainId, escrowContract as escrowContractDefaults } from '../../internal/defaults.js'
import { deserializeSessionReceipt } from '../../session/precompile/Protocol.js'
import type { SessionReceipt } from '../../session/precompile/Protocol.js'
import * as ChannelStore from '../../session/server/ChannelStore.js'
import type { SessionController } from '../../session/server/MeteredStream.js'
import { parseEvent } from '../../session/server/Sse.js'
import { defaultServe, markPrepaidSessionTick, sse } from './transport.js'

const channelId = '0x0000000000000000000000000000000000000000000000000000000000000001' as Hex
const challengeId = 'challenge-1'

function memoryStore() {
  return ChannelStore.fromStore(Store.memory())
}

function seedChannel(
  storage: ChannelStore.ChannelStore,
  balance: bigint,
): Promise<ChannelStore.State | null> {
  return storage.updateChannel(channelId, () => ({
    channelId,
    payer: '0x0000000000000000000000000000000000000001' as Address,
    payee: '0x0000000000000000000000000000000000000002' as Address,
    token: '0x0000000000000000000000000000000000000003' as Address,
    authorizedSigner: '0x0000000000000000000000000000000000000004' as Address,
    chainId: 42431,
    escrowContract: escrowContractDefaults[chainId.testnet] as Address,
    deposit: balance,
    settledOnChain: 0n,
    highestVoucherAmount: balance,
    highestVoucher: null,
    spent: 0n,
    units: 0,
    closeRequestedAt: 0n,
    finalized: false,
    createdAt: new Date().toISOString(),
  }))
}

function makeChallenge(
  request: Partial<{
    amount: string
    currency: string
    recipient: string
    unitType: string
  }> = {},
) {
  return Challenge.from({
    id: challengeId,
    realm: 'test.example.com',
    method: 'tempo',
    intent: 'session',
    request: {
      amount: '1000000',
      currency: '0x20c0000000000000000000000000000000000001',
      recipient: '0x0000000000000000000000000000000000000002',
      ...request,
    },
  })
}

function makeCredential(
  request: Partial<{
    amount: string
    currency: string
    recipient: string
    unitType: string
  }> = {},
) {
  const challenge = makeChallenge(request)
  return Credential.from({
    challenge,
    payload: {
      action: 'voucher',
      channelId,
      cumulativeAmount: '1000000',
      signature: '0xdeadbeef',
    },
  })
}

function makeAuthorizedRequest(
  request: Partial<{
    amount: string
    currency: string
    recipient: string
    unitType: string
  }> = {},
): Request {
  const credential = makeCredential(request)
  const header = Credential.serialize(credential)
  return new Request('https://test.example.com/session', {
    headers: { Authorization: header },
  })
}

function makeManagementRequest(action: 'close' | 'topUp' = 'close'): Request {
  const credential = Credential.from({
    challenge: makeChallenge(),
    payload:
      action === 'close'
        ? {
            action: 'close' as const,
            channelId,
            cumulativeAmount: '10000000',
            signature: '0xdeadbeef',
          }
        : {
            action: 'topUp' as const,
            channelId,
            type: 'transaction' as const,
            transaction: '0xdeadbeef',
            additionalDeposit: '1000000',
          },
  })
  const header = Credential.serialize(credential)
  return new Request('https://test.example.com/session', {
    method: 'POST',
    headers: { Authorization: header },
  })
}

type ReceiptOverrides = Partial<{
  acceptedCumulative: string
  spent: string
  units: number
}>

function makeReceipt(overrides: ReceiptOverrides = {}): SessionReceipt {
  return {
    method: 'tempo',
    intent: 'session' as const,
    status: 'success' as const,
    timestamp: new Date().toISOString(),
    reference: channelId,
    challengeId,
    channelId,
    acceptedCumulative: '10000000',
    spent: '0',
    units: 0,
    ...overrides,
  }
}

async function readResponseText(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let result = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    result += decoder.decode(value, { stream: true })
  }
  return result
}

function readTerminalReceipt(output: string) {
  const receiptRaw = output.split('event: payment-receipt\ndata: ')[1]?.split('\n\n')[0]
  if (!receiptRaw) throw new Error('expected terminal receipt')
  return JSON.parse(receiptRaw) as {
    challengeId: string
    channelId: string
    spent: string
    units?: number
  }
}

describe('sse transport', () => {
  test('default streams do not exhaust generators before consumption', async () => {
    let produced = 0
    const response = defaultServe({
      challengeId,
      generate: async function* () {
        for (const value of ['first', 'second', 'third']) {
          produced++
          yield value
        }
      },
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(produced).toBeLessThan(3)

    await response.text()
    expect(produced).toBe(3)
  })

  test('default stream cancellation does not wait for a pending iterator', async () => {
    const returnIterator = vi.fn(() => new Promise<IteratorResult<string>>(() => {}))
    const response = defaultServe({
      challengeId,
      generate: {
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise<IteratorResult<string>>(() => {}),
            return: returnIterator,
          }
        },
      },
    })

    await response.body!.cancel()

    expect(returnIterator).toHaveBeenCalledOnce()
  })

  test('default stream cancellation ignores synchronous iterator cleanup errors', async () => {
    const response = defaultServe({
      challengeId,
      generate: {
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise<IteratorResult<string>>(() => {}),
            return() {
              throw new Error('cleanup failed')
            },
          }
        },
      },
    })

    await expect(response.body!.cancel()).resolves.toBeUndefined()
  })

  test('getCredential returns null when no Authorization header', () => {
    const store = memoryStore()
    const transport = sse({ store })
    const request = new Request('https://test.example.com/session')
    expect(transport.getCredential(request)).toBeNull()
  })

  test('getCredential returns credential from Authorization header', () => {
    const store = memoryStore()
    const transport = sse({ store })
    const request = makeAuthorizedRequest()
    const credential = transport.getCredential(request)
    expect(credential).not.toBeNull()
    expect(credential!.challenge.id).toBe(challengeId)
    expect((credential!.payload as any).channelId).toBe(channelId)
  })

  test('respondReceipt derives SSE context from the verified credential', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })

    const credential = makeCredential()

    async function* gen() {
      yield 'test'
    }

    const response = await transport.respondReceipt({
      credential,
      input: new Request('https://test.example.com/session'),
      receipt: makeReceipt(),
      response: gen(),
      challengeId,
    })
    expect(response.headers.get('Content-Type')).toContain('text/event-stream')
  })

  test('respondChallenge delegates to base http transport', async () => {
    const store = memoryStore()
    const transport = sse({ store })
    const challenge = makeChallenge()

    const response = await transport.respondChallenge({
      challenge,
      input: new Request('https://test.example.com/session'),
    })
    expect(response).toBeInstanceOf(Response)
    expect(response.status).toBe(402)
    expect(response.headers.get('WWW-Authenticate')).toContain('Payment')
  })

  test('respondReceipt with AsyncIterable produces SSE response with initial and final receipts', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest()

    async function* gen(stream: SessionController) {
      await stream.charge()
      yield 'hello'
      await stream.charge()
      yield 'world'
    }

    const response = await transport.respondReceipt({
      credential: makeCredential(),
      input: request,
      receipt: makeReceipt(),
      response: gen,
      challengeId,
    })
    expect(response.headers.get('Content-Type')).toContain('text/event-stream')

    // The session spec requires the receipt in the initial headers as well as the final event, so
    // a client gets one even if the stream is cut off.
    const initialReceipt = deserializeSessionReceipt(response.headers.get('Payment-Receipt')!)
    expect(initialReceipt).toMatchObject({ challengeId, reference: channelId, spent: '0' })
    expect(response.headers.get('Cache-Control')).toContain('private')

    const body = await readResponseText(response)
    const terminalReceipt = readTerminalReceipt(body)

    expect(body).toContain('event: message\ndata: hello\n\n')
    expect(body).toContain('event: message\ndata: world\n\n')
    expect(body).toContain('event: payment-receipt\n')
    expect(terminalReceipt.challengeId).toBe(challengeId)
    expect(terminalReceipt.channelId).toBe(channelId)
    expect(terminalReceipt.units).toBe(2)
    expect(terminalReceipt.spent).toBe('2000000')
  })

  test('respondReceipt with AsyncIterable and unitType=request charges once', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest({ unitType: 'request' })

    async function* gen() {
      yield 'hello'
      yield 'world'
      yield 'again'
    }

    const response = await transport.respondReceipt({
      credential: makeCredential({ unitType: 'request' }),
      input: request,
      receipt: makeReceipt(),
      response: gen(),
      challengeId,
    })

    const body = await readResponseText(response)
    const terminalReceipt = readTerminalReceipt(body)
    const channel = await store.getChannel(channelId)

    expect(channel!.spent).toBe(1000000n)
    expect(channel!.units).toBe(1)
    expect(terminalReceipt.spent).toBe('1000000')
    expect(terminalReceipt.units).toBe(1)
  })

  test('respondReceipt uses the verified route unitType instead of the echoed credential unitType', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest({ unitType: 'token' })
    const credential = makeCredential({ unitType: 'request' })

    async function* gen() {
      yield 'hello'
      yield 'world'
      yield 'again'
    }

    const response = await transport.respondReceipt({
      credential,
      envelope: {
        capturedRequest: {
          headers: new Headers(request.headers),
          hasBody: request.body !== null,
          method: request.method,
          url: new URL(request.url),
        },
        challenge: makeChallenge({ unitType: 'token' }),
        credential,
        request: makeChallenge({ unitType: 'token' }).request,
      },
      input: request,
      receipt: makeReceipt(),
      response: gen(),
      challengeId,
    })

    await expect(readResponseText(response)).rejects.toThrow('require a generator')
    expect((await store.getChannel(channelId))!.spent).toBe(0n)
  })

  test('respondReceipt uses the canonical challenge amount instead of the raw verified route amount', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest({ unitType: 'token' })
    const credential = makeCredential({ unitType: 'token' })

    const response = await transport.respondReceipt({
      credential,
      envelope: {
        capturedRequest: {
          headers: new Headers(request.headers),
          hasBody: request.body !== null,
          method: request.method,
          url: new URL(request.url),
        },
        challenge: credential.challenge,
        credential,
        request: {
          ...credential.challenge.request,
          amount: '1',
        },
      },
      input: request,
      receipt: makeReceipt(),
      response: new Response('ok', {
        headers: { 'Content-Type': 'text/plain' },
      }),
      challengeId,
    })

    expect(await response.text()).toBe('ok')

    const receipt = deserializeSessionReceipt(response.headers.get('Payment-Receipt')!)
    const channel = await store.getChannel(channelId)

    expect(channel!.spent).toBe(1000000n)
    expect(channel!.units).toBe(1)
    expect(receipt.spent).toBe('1000000')
    expect(receipt.units).toBe(1)
  })

  test('respondReceipt with AsyncIterable and non-request unitType still charges per chunk', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest({ unitType: 'token' })

    async function* gen(stream: SessionController) {
      await stream.charge()
      yield 'hello'
      await stream.charge()
      yield 'world'
      await stream.charge()
      yield 'again'
    }

    const response = await transport.respondReceipt({
      credential: makeCredential({ unitType: 'token' }),
      input: request,
      receipt: makeReceipt(),
      response: gen,
      challengeId,
    })

    const body = await readResponseText(response)
    const terminalReceipt = readTerminalReceipt(body)
    const channel = await store.getChannel(channelId)

    expect(channel!.spent).toBe(3000000n)
    expect(channel!.units).toBe(3)
    expect(terminalReceipt.spent).toBe('3000000')
    expect(terminalReceipt.units).toBe(3)
  })

  test('respondReceipt with unitType=request prepays an empty AsyncIterable', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest({ unitType: 'request' })

    async function* gen() {}

    const response = await transport.respondReceipt({
      credential: makeCredential({ unitType: 'request' }),
      input: request,
      receipt: makeReceipt(),
      response: gen(),
      challengeId,
    })

    const body = await readResponseText(response)
    const terminalReceipt = readTerminalReceipt(body)
    const channel = await store.getChannel(channelId)

    expect(channel!.spent).toBe(1000000n)
    expect(channel!.units).toBe(1)
    expect(terminalReceipt.spent).toBe('1000000')
    expect(terminalReceipt.units).toBe(1)
  })

  test('respondReceipt with AsyncGeneratorFunction passes stream controller', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest()

    const response = await transport.respondReceipt({
      credential: makeCredential(),
      input: request,
      receipt: makeReceipt(),
      response: async function* (stream) {
        await stream.charge()
        yield 'hello'
      },
      challengeId,
    })
    expect(response.headers.get('Content-Type')).toContain('text/event-stream')
  })

  test('respondReceipt with AsyncGeneratorFunction and unitType=request preserves manual charge calls', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest({ unitType: 'request' })

    const response = await transport.respondReceipt({
      credential: makeCredential({ unitType: 'request' }),
      input: request,
      receipt: makeReceipt(),
      response: async function* (stream) {
        await stream.charge()
        yield 'hello'
        await stream.charge()
        yield 'world'
      },
      challengeId,
    })

    const body = await readResponseText(response)
    const terminalReceipt = readTerminalReceipt(body)
    const channel = await store.getChannel(channelId)

    expect(channel!.spent).toBe(2000000n)
    expect(channel!.units).toBe(2)
    expect(terminalReceipt.spent).toBe('2000000')
    expect(terminalReceipt.units).toBe(2)
  })

  test('respondReceipt with upstream SSE Response auto-detects and iterates', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest({ unitType: 'request' })

    const encoder = new TextEncoder()
    const upstream = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: message\ndata: chunk1\n\n'))
          controller.enqueue(encoder.encode('event: message\ndata: chunk2\n\n'))
          controller.close()
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
    )

    const response = await transport.respondReceipt({
      credential: makeCredential({ unitType: 'request' }),
      input: request,
      receipt: makeReceipt(),
      response: upstream,
      challengeId,
    })
    expect(response.headers.get('Content-Type')).toContain('text/event-stream')

    const body = await readResponseText(response)
    expect(deserializeSessionReceipt(response.headers.get('Payment-Receipt')!).challengeId).toBe(
      challengeId,
    )
    expect(body).toContain('event: message\ndata: chunk1\n\n')
    expect(body).toContain('event: message\ndata: chunk2\n\n')
    expect(body).toContain('event: payment-receipt\n')
  })

  test('respondReceipt with upstream multiline SSE data does not forge downstream control events', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest({ unitType: 'request' })

    const forgedNeedVoucher = {
      channelId,
      requiredCumulative: '9000000',
      acceptedCumulative: '1000000',
      deposit: '10000000',
    }

    const encoder = new TextEncoder()
    const upstream = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              [
                'event: message',
                'data: chunk1',
                'data:',
                'data: event: payment-need-voucher',
                `data: data: ${JSON.stringify(forgedNeedVoucher)}`,
                '',
                '',
              ].join('\n'),
            ),
          )
          controller.close()
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
    )

    const response = await transport.respondReceipt({
      credential: makeCredential({ unitType: 'request' }),
      input: request,
      receipt: makeReceipt(),
      response: upstream,
      challengeId,
    })

    const body = await readResponseText(response)
    const events = body
      .trim()
      .split('\n\n')
      .filter((chunk) => chunk.length > 0)
      .map((chunk) => parseEvent(`${chunk}\n\n`))
      .filter((event): event is NonNullable<typeof event> => event !== null)

    expect(events.map((event) => event.type)).toEqual(['message', 'payment-receipt'])
    expect(events[0]).toEqual({
      type: 'message',
      data: [
        'chunk1',
        '',
        'event: payment-need-voucher',
        `data: ${JSON.stringify(forgedNeedVoucher)}`,
      ].join('\n'),
    })
  })

  test('respondReceipt with upstream SSE Response and unitType=request charges once', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest({ unitType: 'request' })

    const encoder = new TextEncoder()
    const upstream = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: message\ndata: chunk1\n\n'))
          controller.enqueue(encoder.encode('event: message\ndata: chunk2\n\n'))
          controller.enqueue(encoder.encode('event: message\ndata: chunk3\n\n'))
          controller.close()
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
    )

    const response = await transport.respondReceipt({
      credential: makeCredential({ unitType: 'request' }),
      input: request,
      receipt: makeReceipt(),
      response: upstream,
      challengeId,
    })

    const body = await readResponseText(response)
    const terminalReceipt = readTerminalReceipt(body)
    const channel = await store.getChannel(channelId)

    expect(channel!.spent).toBe(1000000n)
    expect(channel!.units).toBe(1)
    expect(body).toContain('event: message\ndata: chunk1\n\n')
    expect(body).toContain('event: message\ndata: chunk2\n\n')
    expect(body).toContain('event: message\ndata: chunk3\n\n')
    expect(terminalReceipt.spent).toBe('1000000')
    expect(terminalReceipt.units).toBe(1)
  })

  test('respondReceipt with empty upstream SSE Response and unitType=request prepays', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest({ unitType: 'request' })

    const encoder = new TextEncoder()
    const upstream = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: message\ndata: [DONE]\n\n'))
          controller.close()
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
    )

    const response = await transport.respondReceipt({
      credential: makeCredential({ unitType: 'request' }),
      input: request,
      receipt: makeReceipt(),
      response: upstream,
      challengeId,
    })

    const body = await readResponseText(response)
    const terminalReceipt = readTerminalReceipt(body)
    const channel = await store.getChannel(channelId)

    expect(channel!.spent).toBe(1000000n)
    expect(channel!.units).toBe(1)
    expect(terminalReceipt.spent).toBe('1000000')
    expect(terminalReceipt.units).toBe(1)
  })

  test('respondReceipt with plain Response debits before returning paid headers', async () => {
    const store = memoryStore()
    await seedChannel(store, 10_000_000n)
    const transport = sse({ store })
    const receipt = makeReceipt()

    const plainResponse = new Response('ok', {
      headers: { 'Content-Type': 'application/json' },
    })

    const response = await transport.respondReceipt({
      credential: makeCredential(),
      input: new Request('https://test.example.com/session'),
      receipt,
      response: plainResponse,
      challengeId,
    })
    expect(response).toBeInstanceOf(Response)
    expect(response.headers.get('Payment-Receipt')).toBeTruthy()
    expect((await store.getChannel(channelId))?.spent).toBe(1_000_000n)
    expect(await response.text()).toBe('ok')
  })

  test('credits automatic request-priced prepaid delivery after its second escrow check fails', async () => {
    const store = memoryStore()
    await seedChannel(store, 10_000_000n)
    await store.updateChannel(channelId, (current) => ({
      ...current!,
      spent: 1_000_000n,
      units: 1,
    }))
    let checks = 0
    const transport = sse({
      autoCreditPrepaid: true,
      store,
      beforeCharge: async () => {
        if (++checks === 2) throw new Error('escrow unavailable')
      },
    })
    const response = await transport.respondReceipt({
      credential: makeCredential({ unitType: 'request' }),
      input: makeAuthorizedRequest(),
      receipt: markPrepaidSessionTick(makeReceipt({ spent: '1000000', units: 1 })),
      response: (async function* () {
        yield 'blocked'
      })(),
      challengeId,
    })
    await expect(response.text()).rejects.toThrow('escrow unavailable')
    expect(await store.getChannel(channelId)).toMatchObject({ spent: 0n, units: 0 })
  })

  test.each([0n, 1_000_000n])(
    'rejects reuse of a refunded prepaid receipt (settled=%s)',
    async (settledOnChain) => {
      const store = memoryStore()
      await seedChannel(store, 10_000_000n)
      await store.updateChannel(channelId, (current) => ({
        ...current!,
        spent: 1_000_000n,
        units: 1,
        settledOnChain,
      }))
      const keys: string[] = []
      let blocked = true
      const transport = sse({
        autoCreditPrepaid: true,
        store,
        beforeCharge: async () => {
          if (blocked) throw new Error('escrow unavailable')
        },
        onRefundRequired(refund) {
          keys.push(refund.idempotencyKey)
        },
      })
      const receipt = markPrepaidSessionTick(makeReceipt({ spent: '1000000', units: 1 }))
      expect(markPrepaidSessionTick(receipt)).toBe(receipt)
      const parameters = {
        credential: makeCredential({ unitType: 'request' }),
        input: makeAuthorizedRequest({ unitType: 'request' }),
        receipt,
        response: (async function* () {
          yield 'blocked'
        })(),
        challengeId,
      }
      const response = await transport.respondReceipt(parameters)
      await expect(response.text()).rejects.toThrow('escrow unavailable')
      blocked = false
      await expect(
        transport.respondReceipt({
          ...parameters,
          response: (async function* () {
            yield 'free retry'
          })(),
        }),
      ).rejects.toThrow('Prepaid receipt already used')
      expect(keys).toHaveLength(settledOnChain === 0n ? 0 : 1)
      expect(await store.getChannel(channelId)).toMatchObject({
        spent: settledOnChain,
        units: settledOnChain === 0n ? 0 : 1,
      })
    },
  )

  test('plain receipt uses one live channel snapshot after a concurrent voucher increase', async () => {
    const store = memoryStore()
    await seedChannel(store, 2_000_000n)
    await store.updateChannel(channelId, (current) => ({
      ...current!,
      spent: 1_000_000n,
      units: 1,
    }))
    const response = await sse({ store }).respondReceipt({
      credential: makeCredential({ unitType: 'token' }),
      input: new Request(makeAuthorizedRequest({ unitType: 'token' }), {
        method: 'POST',
        body: '{}',
      }),
      receipt: makeReceipt({ acceptedCumulative: '1000000', spent: '0' }),
      response: new Response('paid'),
      challengeId,
    })
    expect(deserializeSessionReceipt(response.headers.get('Payment-Receipt')!)).toMatchObject({
      acceptedCumulative: '2000000',
      spent: '2000000',
      units: 2,
    })
    expect(await response.text()).toBe('paid')
  })

  test('respondReceipt with prepaid plain Response does not deduct again', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })

    const response = await transport.respondReceipt({
      credential: makeCredential(),
      input: makeAuthorizedRequest(),
      receipt: markPrepaidSessionTick(makeReceipt({ spent: '1000000', units: 1 })),
      response: new Response('ok', {
        headers: { 'Content-Type': 'application/json' },
      }),
      challengeId,
    })

    expect(await response.text()).toBe('ok')
    const receipt = deserializeSessionReceipt(response.headers.get('Payment-Receipt')!)
    const channel = await store.getChannel(channelId)

    expect(channel!.spent).toBe(0n)
    expect(channel!.units).toBe(0)
    expect(receipt.spent).toBe('1000000')
    expect(receipt.units).toBe(1)
  })

  test('respondReceipt no longer depends on prior getCredential side effects', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest()

    async function* gen() {
      yield 'first'
    }

    const response = await transport.respondReceipt({
      credential: makeCredential(),
      input: request,
      receipt: makeReceipt(),
      response: gen(),
      challengeId,
    })
    expect(response.headers.get('Content-Type')).toContain('text/event-stream')
  })

  test('respondReceipt throws when no SSE context available', async () => {
    const store = memoryStore()
    const transport = sse({ store })

    async function* gen() {
      yield 'hello'
    }

    const credential = Credential.from({
      challenge: makeChallenge(),
      payload: { signature: '0xabc123', type: 'transaction' },
    })

    await expect(
      transport.respondReceipt({
        credential,
        input: new Request('https://test.example.com/session'),
        receipt: makeReceipt(),
        response: gen(),
        challengeId,
      }),
    ).rejects.toThrow('No SSE context available')
  })

  test('respondReceipt with non-SSE upstream Response still deducts from channel', async () => {
    const store = memoryStore()
    const settled: Array<{ spent: bigint; units: number }> = []
    await seedChannel(store, 10000000n)
    const transport = sse({
      store,
      async settleCharged(channel) {
        settled.push({ spent: channel.spent, units: channel.units })
        return undefined
      },
    })
    const request = new Request('https://test.example.com/session', {
      body: JSON.stringify({ prompt: 'hello' }),
      headers: makeAuthorizedRequest().headers,
      method: 'POST',
    })

    expect(request.headers.get('content-length')).toBeNull()

    const plainResponse = new Response(JSON.stringify({ content: 'hello' }), {
      headers: { 'Content-Type': 'application/json' },
    })

    const response = await transport.respondReceipt({
      credential: makeCredential(),
      input: request,
      receipt: makeReceipt(),
      response: plainResponse,
      challengeId,
    })

    const body = await response.text()
    const receipt = deserializeSessionReceipt(response.headers.get('Payment-Receipt')!)

    const channel = await store.getChannel(channelId)
    expect(channel!.spent).toBe(1000000n)
    expect(channel!.units).toBe(1)
    expect(receipt.spent).toBe('1000000')
    expect(receipt.units).toBe(1)
    expect(settled).toEqual([{ spent: 1000000n, units: 1 }])

    expect(JSON.parse(body)).toEqual({ content: 'hello' })
    expect(response.headers.get('Content-Type')).toBe('application/json')
    expect(response.headers.get('Payment-Receipt')).toBeTruthy()
  })

  test('respondReceipt with bodyless POST management request does not deduct from channel', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })

    const response = await transport.respondReceipt({
      credential: Credential.from({
        challenge: makeChallenge(),
        payload: {
          action: 'voucher',
          channelId,
          cumulativeAmount: '1000000',
          signature: '0xdeadbeef',
        },
      }),
      input: new Request('https://test.example.com/session', { method: 'POST' }),
      receipt: makeReceipt(),
      response: new Response(JSON.stringify({ ok: true }), {
        headers: { 'Content-Type': 'application/json' },
      }),
      challengeId,
    })

    expect(await response.text()).toBe('{"ok":true}')

    const channel = await store.getChannel(channelId)
    expect(channel!.spent).toBe(0n)
    expect(channel!.units).toBe(0)
  })

  test('respondReceipt with 204 content response still deducts from channel', async () => {
    const store = memoryStore()
    let releaseSettlement!: () => void
    const settlementGate = new Promise<void>((resolve) => {
      releaseSettlement = resolve
    })
    let settlementStarted!: (channel: ChannelStore.State) => void
    const started = new Promise<ChannelStore.State>((resolve) => {
      settlementStarted = resolve
    })
    await seedChannel(store, 10000000n)
    const transport = sse({
      store,
      async settleCharged(channel) {
        settlementStarted(channel)
        await settlementGate
      },
    })
    const request = new Request('https://test.example.com/session', {
      body: JSON.stringify({ prompt: 'hello' }),
      headers: makeAuthorizedRequest().headers,
      method: 'POST',
    })

    const contentResponse = new Response(null, { status: 204 })
    let responseResolved = false
    const responsePromise = transport
      .respondReceipt({
        credential: makeCredential(),
        input: request,
        receipt: makeReceipt(),
        response: contentResponse,
        challengeId,
      })
      .then((response) => {
        responseResolved = true
        return response
      })

    const settled = await started
    await Promise.resolve()
    expect(responseResolved).toBe(false)
    releaseSettlement()
    const response = await responsePromise

    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
    const receipt = deserializeSessionReceipt(response.headers.get('Payment-Receipt')!)

    const channel = await store.getChannel(channelId)
    expect(channel!.spent).toBe(1000000n)
    expect(channel!.units).toBe(1)
    expect(settled).toMatchObject({ spent: 1000000n, units: 1 })
    expect(receipt.spent).toBe('1000000')
    expect(receipt.units).toBe(1)
  })

  test.each([200, 204])(
    'respondReceipt returns 402 before exposing headers when a concurrent deduction loses (%s)',
    async (status) => {
      const store = memoryStore()
      await seedChannel(store, 1000000n)
      const atomicUpdate = store.updateChannelResult!.bind(store)
      let raced = false
      store.updateChannelResult = async (id, update) => {
        if (!raced) {
          raced = true
          await store.updateChannel(id, (current) =>
            current
              ? {
                  ...current,
                  spent: current.highestVoucherAmount,
                  units: current.units + 1,
                }
              : current,
          )
        }
        return atomicUpdate(id, update)
      }
      const transport = sse({ store })

      const response = await transport.respondReceipt({
        credential: makeCredential({ unitType: 'token' }),
        input: new Request(makeAuthorizedRequest({ unitType: 'token' }), {
          method: 'POST',
          body: '{}',
        }),
        receipt: makeReceipt({ acceptedCumulative: '1000000' }),
        response: new Response(status === 200 ? 'protected' : null, {
          status,
          headers: { 'X-Protected': 'secret' },
        }),
        challengeId,
      })

      expect(response.status).toBe(402)
      expect(response.headers.has('X-Protected')).toBe(false)
      expect(response.headers.get('WWW-Authenticate')).toContain('Payment')
      expect(await response.json()).toMatchObject({ status: 402, title: 'Insufficient Balance' })
    },
  )

  test('respondReceipt with management response keeps null body and does not deduct', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeManagementRequest()

    const managementResponse = new Response(null, { status: 204 })
    const response = await transport.respondReceipt({
      credential: Credential.fromRequest(makeManagementRequest())!,
      input: request,
      receipt: makeReceipt(),
      response: managementResponse,
      challengeId,
    })

    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
    expect(response.headers.get('Payment-Receipt')).toBeTruthy()

    const channel = await store.getChannel(channelId)
    expect(channel!.spent).toBe(0n)
    expect(channel!.units).toBe(0)
  })

  test('respondReceipt rejects replayed plain responses with no remaining balance', async () => {
    const store = memoryStore()
    await seedChannel(store, 10000000n)
    const transport = sse({ store })
    const request = makeAuthorizedRequest()

    const response = await transport.respondReceipt({
      credential: makeCredential(),
      input: request,
      receipt: makeReceipt({ acceptedCumulative: '1000000', spent: '1000000', units: 1 }),
      response: new Response('ok'),
      challengeId,
    })

    expect(response.status).toBe(402)
    expect(response.headers.get('Payment-Receipt')).toBeNull()
  })

  test('poll: true strips waitForUpdate from store', async () => {
    const store = memoryStore()
    ;(store as any).waitForUpdate = async () => {}
    await seedChannel(store, 10000000n)

    const transport = sse({ store, poll: true })
    const request = makeAuthorizedRequest()

    async function* gen() {
      yield 'test'
    }

    const response = await transport.respondReceipt({
      credential: makeCredential(),
      input: request,
      receipt: makeReceipt(),
      response: gen(),
      challengeId,
    })
    expect(response.headers.get('Content-Type')).toContain('text/event-stream')
    expect(transport.name).toBe('sse')
  })
})

test('plain session responses preserve backpressure and propagate cancellation', async () => {
  const store = memoryStore()
  await seedChannel(store, 10000000n)
  let pulls = 0
  const cancel = vi.fn()
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++pulls > 128) controller.close()
      else controller.enqueue(new Uint8Array(16384))
    },
    cancel,
  })
  const response = await sse({ store }).respondReceipt({
    credential: makeCredential({ unitType: 'token' }),
    input: new Request('https://test.example.com/session', { method: 'POST', body: '{}' }),
    receipt: makeReceipt(),
    response: new Response(source),
    challengeId,
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(pulls).toBeLessThanOrEqual(3)
  const reader = response.body!.getReader()
  await reader.read()
  await reader.cancel('downstream closed')
  expect(cancel).toHaveBeenCalledWith('downstream closed')
})
