import { Challenge } from 'mppx'
import { describe, expect, test } from 'vp/test'

import { getChallengeBindingMismatch } from './binding.js'

const checksummed = '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00'

function challenge(address: string) {
  return Challenge.from({
    id: 'id',
    intent: 'session',
    method: 'tempo',
    realm: 'api.example.com',
    request: { amount: '1', currency: address, recipient: address, unitType: 'request' },
  })
}

describe('getChallengeBindingMismatch', () => {
  test('binds hex addresses case-insensitively', () => {
    expect(
      getChallengeBindingMismatch(challenge(checksummed.toLowerCase()), challenge(checksummed)),
    ).toBeUndefined()
  })

  test('still rejects another address', () => {
    expect(
      getChallengeBindingMismatch(
        challenge(checksummed),
        challenge('0x0000000000000000000000000000000000000002'),
      ),
    ).toBe('currency')
  })

  test('compares other 0x-prefixed identifiers as given', () => {
    expect(getChallengeBindingMismatch(challenge('0xAbC'), challenge('0xabc'))).toBe('currency')
  })
})
