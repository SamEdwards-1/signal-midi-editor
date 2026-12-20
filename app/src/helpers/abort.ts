export const createAbortError = (message = "Operation cancelled") =>
  new DOMException(message, "AbortError")

/** True for any AbortError, regardless of which realm created it. */
export const isAbortError = (e: unknown): boolean =>
  typeof e === "object" &&
  e !== null &&
  (e as { name?: unknown }).name === "AbortError"

export const throwIfAborted = (
  signal: AbortSignal | undefined,
  message?: string,
) => {
  if (signal?.aborted) {
    throw createAbortError(message)
  }
}
