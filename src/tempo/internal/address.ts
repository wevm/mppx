import { TempoAddress } from 'ox/tempo'

import * as Address from '../../Address.js'

/**
 * Parses a hex or Tempo-formatted address into a normalized hex `Address`. Throws a `TypeError`
 * when the value is neither.
 */
export function from(value: string): Address.Address {
  return Address.from(TempoAddress.resolve(value as TempoAddress.Address))
}

/** Returns whether two hex or Tempo-formatted addresses resolve to the same address. */
export function isEqual(a: TempoAddress.Address, b: TempoAddress.Address) {
  return TempoAddress.resolve(a).toLowerCase() === TempoAddress.resolve(b).toLowerCase()
}
