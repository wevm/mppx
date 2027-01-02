import type * as Challenge from '../../Challenge.js'
import type * as Method from '../../Method.js'

/** Checks a client method adds to the client's spending options, without changing its shape. */
export type Hooks = {
  /**
   * Throws when the method's own policy refuses `challenge`, so authorization and funders never
   * run for an offer the method would not sign.
   */
  assert?: ((challenge: Challenge.Challenge, context?: unknown) => void) | undefined
  /**
   * Projects `(challenge, context)` to the part that affects `fee` or `resumes`, so an override
   * changing only unrelated fields reuses a finished spending preparation without re-running
   * `authorize` or funders.
   */
  contextKey?: ((challenge: Challenge.Challenge, context?: unknown) => unknown) | undefined
  /**
   * Whether paying `challenge` can add a {@link Hooks.fee}, under any context. Answered without a
   * network read, so an amount shown before the fee is quoted isn't taken for the full debit.
   */
  addsFee?: ((challenge: Challenge.Challenge) => boolean) | undefined
  /**
   * Returns any extra atomic amount the method pays on top of the challenge's `amount` in the
   * same asset (such as a Zone withdrawal fee), so `maxPayment`, `authorize` and `funders`
   * cover the full debit. When `credential` is provided, the quote applies to that replacement
   * credential.
   */
  fee?:
    | ((
        challenge: Challenge.Challenge,
        context?: unknown,
        credential?: string | undefined,
      ) => Promise<bigint | undefined>)
    | undefined
  /**
   * Whether this method knows how to quote and account for `credential` (for example, a Zone
   * credential matching this method's configured Zone ID).
   */
  matchesCredential?: ((credential: string, challenge: Challenge.Challenge) => boolean) | undefined
  /**
   * Whether a credential for `challenge` resumes a payment the method already made, such as an
   * outstanding Zone withdrawal, which the spending options counted when it started.
   */
  resumes?: ((challenge: Challenge.Challenge, context?: unknown) => boolean) | undefined
}

/** How the client's spending options constrain one credential the method creates. */
export type Constraints = Readonly<{
  /** Extra atomic amount (such as a Zone withdrawal fee) included in the spending checks. */
  fee?: bigint | undefined
  /** The limit a refusal names: `maxPayment` when it is set, else `budget`. */
  limit: 'maxPayment' | 'budget'
  /**
   * Whether the credential may only resume the payment {@link Hooks.resumes} found. Its spending
   * checks were skipped, so a new payment must not start.
   */
  resume: boolean
  /**
   * Lowers the reserved fee when signing takes a path with a smaller actual fee (such as falling
   * back to L1 or a lower Zone withdrawal fee), freeing the unused portion before commit.
   */
  setFee?: ((fee: bigint) => void) | undefined
}>

const hooks = new WeakMap<Method.AnyClient, Hooks>()
const constraints = new WeakMap<object, Constraints>()
const owners = new WeakMap<Constraints, Constraints>()

/** Registers a method's spending hooks. */
export function register<const method extends Method.AnyClient>(
  method: method,
  value: Hooks,
): method {
  hooks.set(method, value)
  return method
}

/** Returns a method's spending hooks, when it registered any. */
export function get(method: Method.AnyClient): Hooks | undefined {
  return hooks.get(method)
}

/** Marks credential parameters as created under the client's spending options. */
export function constrain(parameters: object, value: Constraints): void {
  constraints.set(parameters, value)
}

/** Returns the spending constraints of credential parameters, when spending options apply. */
export function of(parameters: object): Constraints | undefined {
  return constraints.get(parameters)
}

/**
 * Records which in-flight signing the latest call checked under `joiner` returns: one another
 * call, checked under `owner`, started, which the client's spending options count once, or, with
 * no `owner`, one it started itself, such as when it resumes a Zone payment, which it counts.
 */
export function join(joiner: Constraints, owner: Constraints | undefined): void {
  if (owner === undefined || owner === joiner) owners.delete(joiner)
  else owners.set(joiner, owner)
}

/** The constraints of the credential whose signing one checked under `joiner` shares, if any. */
export function owner(joiner: Constraints): Constraints | undefined {
  return owners.get(joiner)
}
