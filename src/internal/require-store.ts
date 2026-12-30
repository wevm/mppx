/** Shared atomic stores to suggest, each with a reference page on mpp.dev. */
const sharedStores = '`Store.postgres()`, `Store.sql()`, `Store.d1()` or `Store.durableObject()`'

/** Docs section on choosing a store for Tempo server methods. */
const storeDocsUrl = 'https://mpp.dev/sdk/typescript/server/Method.tempo.charge#store-optional'

/**
 * Throws the error for a server method configured without a `store`, which replay protection
 * and payment state need.
 *
 * An in-memory store only covers the current instance, so a credential accepted by one instance
 * could be accepted again by another. The server fails closed at construction instead of
 * choosing one: pass a shared atomic store, or `store: Store.memory()` to accept instance-local
 * state, such as in tests and local development.
 */
export function requireStore(method: string): never {
  throw new Error(
    `${method}() has no \`store\` configured. Replay protection and payment state need a store, and an in-memory store would let a credential accepted by one instance be accepted again by another. Pass a shared atomic store, such as ${sharedStores}, or pass \`store: Store.memory()\` to accept replay protection scoped to this instance, as in tests and local development. See ${storeDocsUrl}`,
  )
}
