/**
 * Bounded undo/redo history.
 *
 * The history is a linear timeline around the live (current) state:
 *
 *   undo[0] … undo[n-1]  →  live state  →  redo[m-1] … redo[0]
 *   (oldest)    (newest)                     (next redo) (furthest)
 *
 * Every operation returns a new immutable stack, so it can be stored in an
 * atom and compared by reference.
 *
 * ## Retention policy
 *
 * - A single {@link HistoryBudget} (entry count and estimated bytes) covers the
 *   undo AND redo stacks combined.
 * - The budget is enforced after every push, undo and redo. While it is
 *   exceeded, entries are evicted deterministically from the far ends of the
 *   timeline: the oldest undo entries first, then the redo entries furthest in
 *   the future.
 * - The newest undo entry and the next redo entry are never evicted, so one
 *   undo step and one redo step stay available even when a single snapshot is
 *   larger than the whole byte budget.
 * - `push` discards the redo branch (a new edit after undo invalidates redo).
 *
 * ## Byte accounting
 *
 * Each entry is charged with the bytes that would be freed if it (and every
 * entry beyond it on the same side of the timeline) were evicted. The
 * {@link EntrySizer} receives the entry and its neighbour towards the live
 * state, so data shared by reference with that neighbour is not charged
 * twice. The newest undo entry is charged against the previous undo entry
 * until its successor is known (or in full when it is the only entry).
 */
export interface HistoryBudget {
  /** Maximum number of entries kept across the undo and redo stacks. */
  readonly maxEntries: number
  /** Maximum estimated bytes kept across the undo and redo stacks. */
  readonly maxBytes: number
}

export interface HistoryEntry<T> {
  readonly state: T
  /** Estimated retained bytes charged to this entry. */
  readonly bytes: number
}

export interface HistoryStack<T> {
  /** Oldest first; the last element is the next undo target. */
  readonly undo: readonly HistoryEntry<T>[]
  /** Furthest future first; the last element is the next redo target. */
  readonly redo: readonly HistoryEntry<T>[]
  /** Sum of `bytes` over undo and redo. */
  readonly bytes: number
  /** Number of entries evicted by the budget since the stack was created. */
  readonly evicted: number
}

/**
 * Estimates the bytes retained by `state` that are not shared with
 * `neighbour` (the adjacent snapshot towards the live state, if known).
 */
export type EntrySizer<T> = (state: T, neighbour: T | undefined) => number

export interface HistoryOptions<T> {
  readonly budget: HistoryBudget
  readonly sizer: EntrySizer<T>
}

export interface HistoryTransition<T> {
  readonly stack: HistoryStack<T>
  /** The state to restore, or undefined when there was nothing to restore. */
  readonly state: T | undefined
}

export const emptyHistoryStack = <T>(): HistoryStack<T> => ({
  undo: [],
  redo: [],
  bytes: 0,
  evicted: 0,
})

const sumBytes = <T>(entries: readonly HistoryEntry<T>[]) =>
  entries.reduce((total, entry) => total + entry.bytes, 0)

/**
 * Records `state` (a snapshot taken before an edit) as the newest undo entry
 * and discards the redo branch.
 */
export function pushHistoryEntry<T>(
  stack: HistoryStack<T>,
  state: T,
  { budget, sizer }: HistoryOptions<T>,
): HistoryStack<T> {
  const undo = stack.undo.slice()
  const previous = undo[undo.length - 1]
  if (previous !== undefined) {
    // The previous entry's neighbour towards the live state is now `state`.
    undo[undo.length - 1] = {
      state: previous.state,
      bytes: sizer(previous.state, state),
    }
  }
  undo.push({ state, bytes: sizer(state, previous?.state) })
  return enforceHistoryBudget(
    { undo, redo: [], bytes: sumBytes(undo), evicted: stack.evicted },
    budget,
  )
}

/**
 * Moves one step back. `current` is a snapshot of the live state, which
 * becomes the next redo entry.
 */
export function undoHistoryEntry<T>(
  stack: HistoryStack<T>,
  current: T,
  { budget, sizer }: HistoryOptions<T>,
): HistoryTransition<T> {
  const target = stack.undo[stack.undo.length - 1]
  if (target === undefined) {
    return { stack, state: undefined }
  }
  const undo = stack.undo.slice(0, -1)
  const redo = [
    ...stack.redo,
    { state: current, bytes: sizer(current, target.state) },
  ]
  return {
    stack: enforceHistoryBudget(
      {
        undo,
        redo,
        bytes: sumBytes(undo) + sumBytes(redo),
        evicted: stack.evicted,
      },
      budget,
    ),
    state: target.state,
  }
}

/**
 * Moves one step forward. `current` is a snapshot of the live state, which
 * becomes the newest undo entry.
 */
export function redoHistoryEntry<T>(
  stack: HistoryStack<T>,
  current: T,
  { budget, sizer }: HistoryOptions<T>,
): HistoryTransition<T> {
  const target = stack.redo[stack.redo.length - 1]
  if (target === undefined) {
    return { stack, state: undefined }
  }
  const redo = stack.redo.slice(0, -1)
  const undo = [
    ...stack.undo,
    { state: current, bytes: sizer(current, target.state) },
  ]
  return {
    stack: enforceHistoryBudget(
      {
        undo,
        redo,
        bytes: sumBytes(undo) + sumBytes(redo),
        evicted: stack.evicted,
      },
      budget,
    ),
    state: target.state,
  }
}

/**
 * Evicts entries from the far ends of the timeline until the stack fits the
 * budget (or only the protected newest-undo / next-redo entries remain).
 */
export function enforceHistoryBudget<T>(
  stack: HistoryStack<T>,
  budget: HistoryBudget,
): HistoryStack<T> {
  const { undo, redo } = stack
  let bytes = stack.bytes
  let undoStart = 0
  let redoStart = 0
  const count = () => undo.length - undoStart + (redo.length - redoStart)
  const isOverBudget = () =>
    count() > budget.maxEntries || bytes > budget.maxBytes

  while (isOverBudget()) {
    if (undo.length - undoStart > 1) {
      bytes -= undo[undoStart].bytes
      undoStart++
    } else if (redo.length - redoStart > 1) {
      bytes -= redo[redoStart].bytes
      redoStart++
    } else {
      break
    }
  }

  if (undoStart === 0 && redoStart === 0) {
    return stack
  }
  return {
    undo: undo.slice(undoStart),
    redo: redo.slice(redoStart),
    bytes,
    evicted: stack.evicted + undoStart + redoStart,
  }
}
