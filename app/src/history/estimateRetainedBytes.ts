/**
 * Rough per-value costs of the V8 heap on 64-bit without pointer compression
 * (Node.js defaults). In `history.bench.test.ts` the measured retained heap
 * in Node was 1-13% above the estimate. Chrome compresses pointers, which
 * roughly halves the slot cost, so the browser should come in below the
 * estimate (not measured).
 */
export const SLOT_BYTES = 8
export const OBJECT_HEADER_BYTES = 24
export const ARRAY_HEADER_BYTES = 32

type Indexed = Record<string, unknown>

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null

/**
 * Estimates the heap bytes retained by `value` that are NOT shared by
 * reference with `neighbour`.
 *
 * History snapshots are plain data, but the event objects inside them are
 * shared by reference with the live song and with adjacent snapshots (events
 * are immutable; edits replace them). Charging every snapshot for the full
 * song would overstate memory several-fold, so this walks `value`
 * alongside the structurally matching part of `neighbour` and only charges:
 *
 * - containers created for this snapshot (objects, arrays), and
 * - objects not referenced at the matching place in `neighbour`, e.g. event
 *   versions that were later replaced or deleted.
 *
 * Arrays are compared by trimming the common prefix and suffix by identity
 * (cheap for small edits), and the remaining middle is checked against an
 * identity set. Elements with an `id` are paired with the neighbour element
 * of the same id so nested containers (e.g. tracks) can be compared even
 * after reordering. Strings and numbers are charged as slots only.
 *
 * With `neighbour === undefined` the full (deep) size is returned.
 */
export function estimateRetainedBytes(
  value: unknown,
  neighbour: unknown,
): number {
  return walk(value, neighbour, new Set())
}

function walk(value: unknown, neighbour: unknown, seen: Set<object>): number {
  if (!isObject(value) || value === neighbour || seen.has(value)) {
    return 0
  }
  seen.add(value)

  if (Array.isArray(value)) {
    return walkArray(
      value,
      Array.isArray(neighbour) ? neighbour : undefined,
      seen,
    )
  }

  const record = value as Indexed
  const other =
    isObject(neighbour) && !Array.isArray(neighbour)
      ? (neighbour as Indexed)
      : undefined
  const keys = Object.keys(record)
  let bytes = OBJECT_HEADER_BYTES + keys.length * SLOT_BYTES
  for (const key of keys) {
    bytes += walk(record[key], other?.[key], seen)
  }
  return bytes
}

function walkArray(
  array: readonly unknown[],
  other: readonly unknown[] | undefined,
  seen: Set<object>,
): number {
  let bytes = ARRAY_HEADER_BYTES + array.length * SLOT_BYTES

  if (other === undefined) {
    for (const item of array) {
      bytes += walk(item, undefined, seen)
    }
    return bytes
  }

  // Trim the common prefix and suffix (shared by identity).
  let start = 0
  const minLength = Math.min(array.length, other.length)
  while (start < minLength && array[start] === other[start]) {
    start++
  }
  let end = array.length
  let otherEnd = other.length
  while (
    end > start &&
    otherEnd > start &&
    array[end - 1] === other[otherEnd - 1]
  ) {
    end--
    otherEnd--
  }
  if (start === end) {
    return bytes
  }

  const otherMiddle = other.slice(start, otherEnd)
  const shared = new Set(otherMiddle)
  let otherById: Map<unknown, unknown> | undefined

  for (let i = start; i < end; i++) {
    const item = array[i]
    if (!isObject(item) || shared.has(item)) {
      continue
    }
    // Find the structurally matching neighbour element, if any.
    const id = (item as Indexed).id
    let counterpart: unknown
    if (id !== undefined) {
      if (otherById === undefined) {
        otherById = new Map()
        for (const candidate of otherMiddle) {
          if (isObject(candidate)) {
            otherById.set((candidate as Indexed).id, candidate)
          }
        }
      }
      counterpart = otherById.get(id)
    } else {
      counterpart = otherMiddle[i - start]
    }
    bytes += walk(item, counterpart, seen)
  }
  return bytes
}
