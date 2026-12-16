/** Steps recorded for thrown errors, without changing the errors themselves. */
const stages = new WeakMap<object, string>()

/** How deep a cause chain is searched for a recorded step. */
const maxCauseDepth = 8

/**
 * Runs `fn` and records `stage` as the payment verification step that raised any error it throws.
 * The innermost step wins: an error that already has a step keeps it.
 */
export function run<result>(stage: string, fn: () => result): result {
  try {
    const result = fn()
    if (result instanceof Promise)
      return result.catch((error: unknown) => {
        throw tag(error, stage)
      }) as result
    return result
  } catch (error) {
    throw tag(error, stage)
  }
}

/** Records `stage` as the step that raised `error`, unless it already has one, and returns it. */
export function tag<error>(error: error, stage: string): error {
  if (error && typeof error === 'object' && !stages.has(error)) stages.set(error, stage)
  return error
}

/** Returns the step recorded for `error` or the nearest error in its cause chain. */
export function of(error: unknown): string | undefined {
  let current = error
  for (let depth = 0; current && typeof current === 'object' && depth < maxCauseDepth; depth++) {
    const stage = stages.get(current)
    if (stage) return stage
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}
