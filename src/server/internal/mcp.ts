import type * as Challenge from '../../Challenge.js'
import * as Credential from '../../Credential.js'
import * as Errors from '../../Errors.js'
import * as McpCredential from '../../internal/McpCredential.js'
import * as core_Mcp from '../../Mcp.js'
import type * as Method from '../../Method.js'
import type * as Receipt from '../../Receipt.js'

/**
 * Shared core of the MCP server transports (`Transport.mcp()` and `Transport.mcpSdk()`).
 * Each transport only maps these values onto its own request and response envelopes.
 */

/** Captures an MCP tool invocation as a verification snapshot. */
export function captureRequest(path: string): Method.CapturedRequest {
  return {
    // MCP tool invocations are application content requests even though
    // they do not carry HTTP body headers on the transport boundary.
    hasBody: true,
    headers: new Headers(),
    method: 'POST',
    url: new URL(`mcp://request/${path}`),
  }
}

/** Reads the credential from MCP `_meta`. Returns `null` when absent and throws when malformed. */
export function getCredential(
  meta: Record<string, unknown> | undefined,
): Credential.Credential | null {
  const value = meta?.[core_Mcp.credentialMetaKey]
  if (value === undefined) return null
  const parsed = McpCredential.parse(value)
  if (!parsed) throw new Credential.InvalidCredentialEncodingError()
  return parsed.value
}

/** Builds the JSON-RPC error for a payment challenge. */
export function challengeError(options: {
  challenge: Challenge.Challenge
  error?: Errors.PaymentError | undefined
}): Required<core_Mcp.ErrorObject> {
  const { challenge, error } = options
  return {
    code: core_Mcp.errorCode(error),
    message: error?.message ?? 'Payment Required',
    data: {
      httpStatus: error?.status ?? 402,
      // An unknown payment outcome offers no Challenge: the payment may still settle, so a client
      // may only send the same Credential again.
      challenges: error instanceof Errors.PaymentOutcomeUnknownError ? [] : [challenge],
      ...(error && { problem: error.toProblemDetails(challenge.id) }),
    },
  }
}

/** Returns `meta` with the receipt attached under `_meta["org.paymentauth/receipt"]`. */
export function withReceipt<meta extends Record<string, unknown> | undefined>(
  meta: meta,
  options: { challengeId: string; receipt: Receipt.Receipt },
) {
  const receipt: core_Mcp.Receipt = { ...options.receipt, challengeId: options.challengeId }
  return { ...meta, [core_Mcp.receiptMetaKey]: receipt }
}
