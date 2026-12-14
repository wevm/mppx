import * as Link from 'mppx/extensions/identity/link'
import { describe, expect, test, vi } from 'vp/test'

const terms = {
  amount: '100',
  currency: 'usd',
  networkId: 'profile_test_123',
  expiresAt: Math.floor(Date.now() / 1000) + 300,
  challenge: { id: 'ch_1' },
}
const context =
  'Contributing one dollar to Stripe Climate through climate.stripe.dev, as the user asked in this session.'

function fakeLink(statuses: string[], token: string | null = 'spt_123') {
  const calls: { create: unknown[]; approvals: string[]; retrieves: unknown[] } = {
    create: [],
    approvals: [],
    retrieves: [],
  }
  const queue = [...statuses]
  const status = () => (queue.length > 1 ? queue.shift()! : queue[0]!)
  const link: Link.Client.spt.Config['link'] = {
    spendRequests: {
      async create(parameters) {
        calls.create.push(parameters)
        return { id: 'lsrq_1', status: status() }
      },
      async requestApproval(id) {
        calls.approvals.push(id)
        return { approval_url: `https://app.link.com/activity/approve/${id}` }
      },
      async retrieve(id, options) {
        calls.retrieves.push(options)
        const current = status()
        return {
          id,
          status: current,
          ...(options?.include?.includes('shared_payment_token') && token
            ? { shared_payment_token: { id: token } }
            : {}),
        }
      },
    },
  }
  return { link, calls }
}

describe('Link.Client.spt', () => {
  test('creates a spend request from the challenge terms and returns the approved token', async () => {
    const { link, calls } = fakeLink(['created', 'pending_approval', 'approved'])
    const onApproval = vi.fn()
    const spt = Link.Client.spt({ link, context, onApproval, pollInterval: 0, test: true })

    await expect(spt(terms)).resolves.toBe('spt_123')
    expect(calls.create).toEqual([
      {
        amount: 100,
        context,
        credential_type: 'shared_payment_token',
        currency: 'usd',
        idempotency_key: 'mppx_ch_1',
        network_id: 'profile_test_123',
        test: true,
      },
    ])
    expect(onApproval).toHaveBeenCalledWith({
      approvalUrl: 'https://app.link.com/activity/approve/lsrq_1',
      spendRequestId: 'lsrq_1',
    })
    expect(calls.retrieves.at(-1)).toEqual({ include: ['shared_payment_token'] })
  })

  test('builds the context from the terms', async () => {
    const { link, calls } = fakeLink(['approved'])
    const spt = Link.Client.spt({
      link,
      context: ({ amount, currency }) => `${context} Amount: ${amount} ${currency}.`,
      onApproval: () => {},
    })
    await spt(terms)
    expect((calls.create[0] as { context: string }).context).toMatch(/Amount: 100 usd\.$/)
  })

  test('skips approval for a request that is already approved', async () => {
    const { link, calls } = fakeLink(['approved'])
    const onApproval = vi.fn()
    await expect(Link.Client.spt({ link, context, onApproval })(terms)).resolves.toBe('spt_123')
    expect(onApproval).not.toHaveBeenCalled()
    expect(calls.approvals).toEqual([])
  })

  test('refuses a denied request', async () => {
    const { link } = fakeLink(['created', 'denied'])
    const spt = Link.Client.spt({ link, context, onApproval: () => {}, pollInterval: 0 })
    await expect(spt(terms)).rejects.toThrow('Link spend request lsrq_1 is denied, not approved.')
  })

  test('gives up when approval takes longer than the timeout', async () => {
    const { link } = fakeLink(['pending_approval'])
    const spt = Link.Client.spt({
      link,
      context,
      onApproval: () => {},
      pollInterval: 1,
      timeout: 5,
    })
    await expect(spt(terms)).rejects.toThrow(
      "Link spend request lsrq_1 wasn't approved before the challenge expired.",
    )
  })

  test('stops waiting when the challenge expires', async () => {
    const { link } = fakeLink(['pending_approval'])
    const spt = Link.Client.spt({ link, context, onApproval: () => {}, pollInterval: 1 })
    await expect(spt({ ...terms, expiresAt: Math.floor(Date.now() / 1000) - 1 })).rejects.toThrow(
      "Link spend request lsrq_1 wasn't approved before the challenge expired.",
    )
  })

  test('shows each action Link waits on once, then returns the token', async () => {
    const action = (url: string) => ({
      id: 'lsrq_1',
      status: 'requires_action',
      status_details: {
        requires_action: {
          next_action: {
            resolution: 'auto_resume',
            action_url: url,
            display_message: 'Verify with your bank.',
          },
        },
      },
    })
    const states = [
      { id: 'lsrq_1', status: 'pending_approval' },
      action('https://bank.example/3ds/1'),
      action('https://bank.example/3ds/1'),
      action('https://bank.example/3ds/2'),
      { id: 'lsrq_1', status: 'approved', shared_payment_token: { id: 'spt_123' } },
    ]
    const link: Link.Client.spt.Config['link'] = {
      spendRequests: {
        create: async () => ({ id: 'lsrq_1', status: 'created' }),
        requestApproval: async () => ({ approval_url: 'https://app.link.com/approve' }),
        retrieve: async () => (states.length > 1 ? states.shift()! : states[0]!),
      },
    }
    const onAction = vi.fn()
    const onApproval = vi.fn()
    await expect(
      Link.Client.spt({ link, context, onAction, onApproval, pollInterval: 0 })(terms),
    ).resolves.toBe('spt_123')
    expect(onApproval).toHaveBeenCalledTimes(1)
    expect(onAction.mock.calls.map(([parameters]) => parameters.actionUrl)).toEqual([
      'https://bank.example/3ds/1',
      'https://bank.example/3ds/2',
    ])
    expect(onAction).toHaveBeenCalledWith({
      actionUrl: 'https://bank.example/3ds/1',
      message: 'Verify with your bank.',
      spendRequestId: 'lsrq_1',
    })
  })

  test('refuses an approved request without a token', async () => {
    const { link } = fakeLink(['approved'], null)
    const spt = Link.Client.spt({ link, context, onApproval: () => {} })
    await expect(spt(terms)).rejects.toThrow(
      'Link spend request lsrq_1 has no Shared Payment Token.',
    )
  })
})
