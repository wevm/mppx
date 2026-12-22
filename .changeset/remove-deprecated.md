---
'mppx': minor
---

Removed deprecated APIs. Migrate as follows:

- `Method.toServer`'s `verify` hook and the `Method.VerifyFn` type: implement `broadcast`, with `validate` for non-mutating checks.
- `rebuildChallengeOnFailure`: removed with no replacement; the retry Challenge is always the original one.
- Per-method `onPaymentSuccess` on method factories and `Method.toServer`: use `mppx.on('payment.success', handler)` and filter by `context.method`.
- Server `mppx.onChallengeCreated`, `onPaymentFailed`, `onPaymentSuccess` and client `mppx.onChallengeReceived`, `onCredentialCreated`, `onPaymentFailed`, `onPaymentResponse`: use `mppx.on(name, handler)`.
- Returning a Credential from a `challenge.received` handler: return it from `onChallenge`. Client events only observe; a handler that returns a Credential now makes the request throw before paying.
- Server `mppx.verifyCredential()`: use `mppx.broadcastCredential()`.
- `McpClient.wrap`'s `onPaymentRequired` option and the `OnPaymentRequired` type: use `onChallenge`, returning `false` to decline. Passing `onPaymentRequired` now throws, so it can't be silently skipped.
- `currency` on `tempo()`, `tempo.charge()`, `tempo.session()`, `tempo.subscription()` and `evm()`: use `currencies: [currency]`, with `chainId` when the client targets a network other than Tempo mainnet or Moderato.
- Server `stripe.charge()`: use `stripe.spt()` or `stripe.create({ ... }).spt.charge()`.
- `tempo.session`'s `onSessionSettlement` and `onSessionSettlementFailure`: use `mppx.on('settlement.success')` and `mppx.on('settlement.failed')`.
- `zoneCredentialGraceMs` on `tempo.charge()`: use `credentialGraceMs`.
- `feePayerPolicy.maxInFlightReservations` and `feePayerPolicy.maxInFlightTotalFee`: use `sponsorBudget.maxInFlightReservations` and `sponsorBudget.maxInFlightTotalFee`.
- `settleScheduled` on `tempo.Ws.serve()`: use `onChargeCommitted`.
- `verifyCredentialPayload`, `VerifyCredentialPayloadParameters` and `VerifyCredentialActionParameters`: use `broadcastCredentialPayload`, `BroadcastCredentialPayloadParameters` and `BroadcastCredentialActionParameters`.
- `Tempo.SessionLegacy`: removed; use the TIP-1034 `Tempo.Session`.
- `x402.Assets.ViemToken`: use `Token` from `viem/tokens`.
- The capitalized `Assets` export from `mppx/evm` and `mppx/x402`, and `Chains` from `mppx/evm`, `mppx/evm/client` and `mppx/evm/server`: use `assets` and `chains`.
- `Algorithms`, `Headers`, `SignatureAlgorithm`, `Signer`, `SigningKey`, `KeyResolver` and `SigningContext` from `mppx/extensions/identity`: import them from `mppx/extensions/identity/http-signature`.
- `EmailOtp.Constants.header` and `requiredHeader`: use `Attestation.Constants.header` and `requiredHeader`.
- A function `audience` on attestation, email OTP and World ID verifiers: pass the server's origin as a string.
- `Identity.Rejection`'s `code` option and property, and `code` on `missing` or `invalid` identity outcomes: use `status: 'forbidden'` or `'unavailable'`.
- `stage` and `challenge` on identity verifiers and the `Identity.Stage` type: omit them; use `identity: { payment }` for checks on the paid retry.
