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

  test('refuses an approved request without a token after retrying the read', async () => {
    vi.useFakeTimers()
    try {
      const { link, calls } = fakeLink(['approved'], null)
      const spt = Link.Client.spt({ link, context, onApproval: () => {} })
      const result = expect(spt(terms)).rejects.toThrow(
        'Link spend request lsrq_1 has no Shared Payment Token.',
      )
      await vi.runAllTimersAsync()
      await result
      expect(calls.retrieves).toHaveLength(8)
    } finally {
      vi.useRealTimers()
    }
  })

  test('reads the token again until Link attaches it', async () => {
    vi.useFakeTimers()
    try {
      let reads = 0
      const link: Link.Client.spt.Config['link'] = {
        spendRequests: {
          create: async () => ({ id: 'lsrq_1', status: 'approved' }),
          requestApproval: async () => ({ approval_url: 'https://app.link.com/approve' }),
          retrieve: async (id) => ({
            id,
            status: 'approved',
            ...(++reads >= 3 && { shared_payment_token: { id: 'spt_late' } }),
          }),
        },
      }
      const result = Link.Client.spt({ link, context, onApproval: () => {} })(terms)
      await vi.runAllTimersAsync()
      await expect(result).resolves.toBe('spt_late')
      expect(reads).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })

  test('stops reading the token again when the challenge expires', async () => {
    const { link, calls } = fakeLink(['approved'], null)
    const spt = Link.Client.spt({ link, context, onApproval: () => {} })
    await expect(spt({ ...terms, expiresAt: Math.floor(Date.now() / 1000) })).rejects.toThrow(
      'Link spend request lsrq_1 has no Shared Payment Token.',
    )
    expect(calls.retrieves).toHaveLength(1)
  })

  test('forwards extra create fields and uses the approval link Link returns', async () => {
    const calls: unknown[] = []
    const requests = [{ id: 'lsrq_1', status: 'pending_approval' }, approved()]
    const requestApproval = vi.fn(async () => ({ approval_url: 'https://app.link.com/other' }))
    const link: Link.Client.spt.Config['link'] = {
      spendRequests: {
        async create(parameters) {
          calls.push(parameters)
          return {
            approval_url: 'https://app.link.com/activity/approve/lsrq_1',
            id: 'lsrq_1',
            status: 'pending_approval',
          }
        },
        requestApproval,
        retrieve: async () => (requests.length > 1 ? requests.shift()! : requests[0]!),
      },
    }
    const onApproval = vi.fn()
    const spt = Link.Client.spt({
      create: { approve: false, request_approval: true, use_approval_policy: true },
      context,
      link,
      onApproval,
      pollInterval: 0,
    })
    await expect(spt(terms)).resolves.toBe('spt_123')
    expect(calls).toEqual([
      {
        amount: 100,
        approve: false,
        context,
        credential_type: 'shared_payment_token',
        currency: 'usd',
        idempotency_key: 'mppx_ch_1',
        network_id: 'profile_test_123',
        request_approval: true,
        use_approval_policy: true,
      },
    ])
    expect(requestApproval).not.toHaveBeenCalled()
    expect(onApproval).toHaveBeenCalledWith({
      approvalUrl: 'https://app.link.com/activity/approve/lsrq_1',
      spendRequestId: 'lsrq_1',
    })
  })

  test('starts the approval timeout after onApproval returns', async () => {
    const { link } = fakeLink(['created', 'pending_approval', 'approved'])
    const onApproval = vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, 20)))
    const spt = Link.Client.spt({ link, context, onApproval, pollInterval: 0, timeout: 10 })
    await expect(spt(terms)).resolves.toBe('spt_123')
  })

  test('create extras never replace the challenge-bound fields', async () => {
    const { link, calls } = fakeLink(['approved'])
    const create = { amount: 1, approve: true, network_id: 'profile_other' } as never
    await Link.Client.spt({ link, context, create, onApproval: vi.fn() })(terms)
    expect(calls.create[0]).toMatchObject({
      amount: 100,
      approve: true,
      network_id: 'profile_test_123',
    })
  })

  describe('spendRequestId', () => {
    function existingLink(states: Link.Client.spt.SpendRequest[]) {
      const create = vi.fn(async () => ({ id: 'lsrq_new', status: 'created' }))
      const requestApproval = vi.fn(async () => ({ approval_url: 'https://app.link.com/approve' }))
      const retrieves: unknown[] = []
      const link: Link.Client.spt.Config['link'] = {
        spendRequests: {
          create,
          requestApproval,
          async retrieve(_id, options) {
            retrieves.push(options)
            return states.length > 1 ? states.shift()! : states[0]!
          },
        },
      }
      return { create, link, requestApproval, retrieves }
    }

    test('pays with an existing approved spend request', async () => {
      const { create, link, requestApproval, retrieves } = existingLink([approved()])
      const spt = Link.Client.spt({ link, spendRequestId: 'lsrq_agent' })
      await expect(spt({ ...terms, currency: 'USD' })).resolves.toBe('spt_123')
      expect(create).not.toHaveBeenCalled()
      expect(requestApproval).not.toHaveBeenCalled()
      expect(retrieves).toEqual([undefined, { include: ['shared_payment_token'] }])
    })

    test('polls a pending existing spend request without creating or requesting approval', async () => {
      const { create, link, requestApproval } = existingLink([
        { ...approved(), status: 'pending_approval' },
        { ...approved(), status: 'pending_approval' },
        approved(),
      ])
      const onApproval = vi.fn()
      const spt = Link.Client.spt({
        link,
        onApproval,
        pollInterval: 0,
        spendRequestId: 'lsrq_agent',
      })
      await expect(spt(terms)).resolves.toBe('spt_123')
      expect(create).not.toHaveBeenCalled()
      expect(requestApproval).not.toHaveBeenCalled()
      expect(onApproval).not.toHaveBeenCalled()
    })

    test('fails with the step URL when a step needs the user and no callback receives it', async () => {
      const { link } = existingLink([
        {
          ...approved(),
          status: 'requires_action',
          status_details: {
            requires_action: {
              next_action: {
                action_url: 'https://hooks.stripe.com/3ds',
                display_message: 'Verify with your bank',
                resolution: 'auto_resume',
              },
            },
          },
        },
      ])
      await expect(
        Link.Client.spt({ link, pollInterval: 0, spendRequestId: 'lsrq_agent' })(terms),
      ).rejects.toThrow(
        'Link spend request lsrq_agent needs the user to take a step (Verify with your bank) at https://hooks.stripe.com/3ds.',
      )
    })

    test('refuses a spend request that does not exist', async () => {
      const link: Link.Client.spt.Config['link'] = {
        spendRequests: {
          create: async () => ({ id: 'lsrq_new', status: 'created' }),
          requestApproval: async () => ({ approval_url: 'https://app.link.com/approve' }),
          retrieve: async () => null,
        },
      }
      await expect(Link.Client.spt({ link, spendRequestId: 'lsrq_agent' })(terms)).rejects.toThrow(
        "Link spend request lsrq_agent doesn't exist.",
      )
    })

    test.each([
      [{ credential_type: 'card' }, 'credential_type card'],
      [{ amount: 200 }, 'amount 200'],
      [{ currency: 'eur' }, 'currency eur'],
      [{ network_id: 'profile_other' }, 'network_id profile_other'],
    ])('refuses a spend request with other terms (%o)', async (override, field) => {
      const { link } = existingLink([{ ...approved(), ...override }])
      await expect(Link.Client.spt({ link, spendRequestId: 'lsrq_agent' })(terms)).rejects.toThrow(
        `Link spend request lsrq_agent has ${field}, but the challenge asks for`,
      )
    })

    test('checks the terms again on every read', async () => {
      const { link } = existingLink([
        { ...approved(), status: 'pending_approval' },
        { ...approved(), amount: 200 },
      ])
      await expect(
        Link.Client.spt({ link, pollInterval: 0, spendRequestId: 'lsrq_agent' })(terms),
      ).rejects.toThrow('Link spend request lsrq_agent has amount 200, but the challenge asks for')
    })

    test('refuses a token read that is no longer approved', async () => {
      const { link } = existingLink([approved(), { ...approved(), status: 'canceled' }])
      await expect(Link.Client.spt({ link, spendRequestId: 'lsrq_agent' })(terms)).rejects.toThrow(
        'Link spend request lsrq_agent is canceled, not approved.',
      )
    })

    test('refuses a token that arrives after the challenge expires', async () => {
      const expiresAt = Math.floor(Date.now() / 1000) + 1
      const states = [approved()]
      const link: Link.Client.spt.Config['link'] = {
        spendRequests: {
          create: async () => ({ id: 'lsrq_new', status: 'created' }),
          requestApproval: async () => ({ approval_url: 'https://app.link.com/approve' }),
          async retrieve(_id, options) {
            // The token read answers after the challenge expires.
            if (options) await new Promise((resolve) => setTimeout(resolve, 1_100))
            return states[0]!
          },
        },
      }
      await expect(
        Link.Client.spt({ link, spendRequestId: 'lsrq_agent' })({ ...terms, expiresAt }),
      ).rejects.toThrow(
        "Link spend request lsrq_agent wasn't approved before the challenge expired.",
      )
    })

    describe('a challenge that expires in a fractional second', () => {
      // `expiresAt` floors the challenge's expiry to whole seconds; the exact expiry decides.
      function fractional(readAt: (expiresAt: number, expires: number) => number) {
        const expiresAt = Math.floor(Date.now() / 1000) + 2
        const expires = expiresAt * 1_000 + 900
        const link: Link.Client.spt.Config['link'] = {
          spendRequests: {
            create: async () => ({ id: 'lsrq_new', status: 'created' }),
            requestApproval: async () => ({ approval_url: 'https://app.link.com/approve' }),
            async retrieve(_id, options) {
              if (options) {
                const wait = readAt(expiresAt, expires) - Date.now()
                await new Promise((resolve) => setTimeout(resolve, Math.max(wait, 0)))
              }
              return approved()
            },
          },
        }
        return Link.Client.spt({ link, spendRequestId: 'lsrq_agent' })({
          ...terms,
          challenge: { ...terms.challenge, expires: new Date(expires).toISOString() },
          expiresAt,
        })
      }

      test('accepts a token read after the floored second but before the challenge expires', async () => {
        await expect(fractional((expiresAt) => expiresAt * 1_000 + 300)).resolves.toBe('spt_123')
      })

      test('refuses a token read after the challenge expires', async () => {
        await expect(fractional((_, expires) => expires + 100)).rejects.toThrow(
          "Link spend request lsrq_agent wasn't approved before the challenge expired.",
        )
      })
    })
  })
})

/** An approved spend request for the test challenge's terms. */
function approved(): Link.Client.spt.SpendRequest {
  return {
    amount: 100,
    credential_type: 'shared_payment_token',
    currency: 'usd',
    id: 'lsrq_agent',
    network_id: 'profile_test_123',
    shared_payment_token: { id: 'spt_123' },
    status: 'approved',
  }
}
