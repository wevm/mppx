import type * as Receipt from '../src/Receipt.js'

/** Validates, then broadcasts, a Credential with a server method, as `Mppx` does on a paid request. */
export async function validateAndBroadcast(
  method: {
    broadcast: (parameters: never) => Promise<Receipt.Receipt>
    validate?: ((parameters: never) => Promise<unknown>) | undefined
  },
  parameters: object,
): Promise<Receipt.Receipt> {
  await method.validate?.({ ...parameters, operation: 'broadcast' } as never)
  return method.broadcast(parameters as never)
}
