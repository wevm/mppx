import { describe, expect, test } from 'vp/test'

import * as x402_ChallengeBrand from '../../internal/x402/ChallengeBrand.js'
import { isSupportedChallenge } from './x402.js'

function challenge(extra: Record<string, unknown>) {
  return x402_ChallengeBrand.mark({
    request: {
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      extra: { assetTransferMethod: 'eip3009', name: 'USD Coin', version: '2', ...extra },
      network: 'eip155:8453',
      scheme: 'exact',
    },
  })
}

describe('isSupportedChallenge', () => {
  test.each([
    { label: 'an offer without a Tempo binding', extra: {} },
    {
      label: 'a nonce-v1 binding with a Tempo recipient',
      extra: {
        tempoSettlement: '0x2222222222222222222222222222222222222222',
        tempoSettlementBinding: 'nonce-v1',
      },
    },
  ])('supports $label', ({ extra }) => {
    expect(isSupportedChallenge(challenge(extra))).toBe(true)
  })

  test.each([
    {
      label: 'a nonce-v1 binding without a Tempo recipient',
      extra: { tempoSettlementBinding: 'nonce-v1' },
    },
    {
      label: 'a nonce-v1 binding with a malformed Tempo recipient',
      extra: { tempoSettlement: '0x1234', tempoSettlementBinding: 'nonce-v1' },
    },
  ])('does not support $label', ({ extra }) => {
    expect(isSupportedChallenge(challenge(extra))).toBe(false)
  })
})
