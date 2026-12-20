import { Range } from "@signal-app/core"

export interface IntervalEvent {
  readonly tick: number
  readonly duration?: number
}

/** Work counters filled by `EventIntervalIndex.query` (for tests/benchmarks). */
export interface IntervalQueryStats {
  /** Index nodes or array slots inspected while searching. */
  visited: number
  /** Events that reached the exact overlap predicate. */
  candidates: number
  /** Events returned. */
  results: number
}

export const createIntervalQueryStats = (): IntervalQueryStats => ({
  visited: 0,
  candidates: 0,
  results: 0,
})

const isSortedByTick = (events: readonly IntervalEvent[]): boolean => {
  for (let i = 1; i < events.length; i++) {
    if (events[i].tick < events[i - 1].tick) {
      return false
    }
  }
  return true
}

// first index whose value is >= x
const lowerBound = (values: Float64Array, x: number): number => {
  let lo = 0
  let hi = values.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (values[mid] < x) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

// first index whose value is > x
const upperBound = (values: Float64Array, x: number): number => {
  let lo = 0
  let hi = values.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (values[mid] <= x) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

/**
 * Immutable interval index over a list of events.
 *
 * Events are kept in ascending tick order (input order for ties). A max-end
 * segment tree over that order lets `query` find every event that overlaps a
 * tick range in O((k + 1) log n) for k overlapping events, including long
 * notes that start well before the range. A start-tick binary search alone
 * would miss those notes.
 *
 * Overlap semantics are those of `isEventOverlapRange` (half-open): an event
 * with a positive `duration` is visible when `start < tick + duration` and
 * `tick < end`; any other event (no duration, or a zero/negative one such as
 * a note that is still being recorded) when `start <= tick < end`. Results equal
 * `events.filter(isEventOverlapRange(range))`, same objects, same order
 * (EventIntervalIndex.test.ts checks this against the core predicate).
 */
export class EventIntervalIndex<T extends IntervalEvent> {
  /** Indexed events, sorted by tick. */
  readonly events: readonly T[]
  private readonly starts: Float64Array
  /** `tick + duration` for events with a positive duration, else `tick` */
  private readonly ends: Float64Array
  /** 1 for events without a positive duration (point semantics) */
  private readonly isPoint: Uint8Array
  /**
   * Max extent end per segment tree node (root at 1, leaves at
   * `leafOffset + i`). `null` when no event has a positive duration, in which
   * case a binary search over `starts` is enough.
   */
  private readonly maxEnd: Float64Array | null
  private readonly leafOffset: number
  /** DFS stack of (node, first leaf, width) triples, reused across queries */
  private readonly stack: Int32Array

  constructor(events: readonly T[]) {
    const sorted = isSortedByTick(events)
      ? events
      : [...events].sort((a, b) => a.tick - b.tick) // stable
    const n = sorted.length
    const starts = new Float64Array(n)
    const ends = new Float64Array(n)
    const isPoint = new Uint8Array(n)
    let hasExtent = false
    for (let i = 0; i < n; i++) {
      const { tick, duration } = sorted[i]
      starts[i] = tick
      if (typeof duration === "number" && duration > 0) {
        ends[i] = tick + duration
        hasExtent = true
      } else {
        ends[i] = tick
        isPoint[i] = 1
      }
    }

    let leafOffset = 1
    let depth = 0
    while (leafOffset < n) {
      leafOffset *= 2
      depth++
    }

    let maxEnd: Float64Array | null = null
    if (hasExtent) {
      maxEnd = new Float64Array(leafOffset * 2).fill(Number.NEGATIVE_INFINITY)
      for (let i = 0; i < n; i++) {
        // ends[i] > starts[i] for positive durations, === for points
        maxEnd[leafOffset + i] = ends[i]
      }
      for (let node = leafOffset - 1; node >= 1; node--) {
        maxEnd[node] = Math.max(maxEnd[2 * node], maxEnd[2 * node + 1])
      }
    }

    this.events = sorted
    this.starts = starts
    this.ends = ends
    this.isPoint = isPoint
    this.maxEnd = maxEnd
    this.leafOffset = leafOffset
    // at most one pending sibling per level plus the current path
    this.stack = new Int32Array(3 * (depth + 2))
  }

  get size(): number {
    return this.events.length
  }

  /**
   * Returns the events overlapping `range` (see class comment), in tick
   * order. Only the returned slice is copied.
   */
  query(range: Range, stats?: IntervalQueryStats): T[] {
    const result: T[] = []
    const events = this.events
    if (events.length === 0) {
      return result
    }
    const starts = this.starts
    const ends = this.ends
    const isPoint = this.isPoint
    const maxEnd = this.maxEnd
    const [rangeStart, rangeEnd] = range
    // Candidates: events[0, hi) start at or before the end of the range (a
    // superset; the exact test below rejects tick === rangeEnd).
    const hi = upperBound(starts, rangeEnd)
    let visited = 0
    let candidates = 0

    if (maxEnd === null) {
      // No event has an extent: candidates are a contiguous run of ticks.
      const lo = lowerBound(starts, rangeStart)
      for (let i = lo; i < hi; i++) {
        candidates++
        const tick = starts[i]
        const visible =
          isPoint[i] === 1
            ? rangeStart <= tick && tick < rangeEnd
            : rangeStart < ends[i] && tick < rangeEnd
        if (visible) {
          result.push(events[i])
        }
      }
      visited = Math.max(0, hi - lo)
    } else if (hi > 0) {
      // Depth-first, left to right, so results come out in index order. A
      // subtree is skipped when all of its events end before the range
      // (max end < start) or start after it (first leaf >= hi).
      const stack = this.stack
      let sp = 0
      stack[sp++] = 1
      stack[sp++] = 0
      stack[sp++] = this.leafOffset
      while (sp > 0) {
        const width = stack[--sp]
        const first = stack[--sp]
        const node = stack[--sp]
        visited++
        if (first >= hi || maxEnd[node] < rangeStart) {
          continue
        }
        if (width === 1) {
          candidates++
          const tick = starts[first]
          const visible =
            isPoint[first] === 1
              ? rangeStart <= tick && tick < rangeEnd
              : rangeStart < ends[first] && tick < rangeEnd
          if (visible) {
            result.push(events[first])
          }
          continue
        }
        const half = width >> 1
        if (first + half < hi) {
          stack[sp++] = 2 * node + 1
          stack[sp++] = first + half
          stack[sp++] = half
        }
        stack[sp++] = 2 * node
        stack[sp++] = first
        stack[sp++] = half
      }
    }

    if (stats !== undefined) {
      stats.visited += visited
      stats.candidates += candidates
      stats.results += result.length
    }
    return result
  }
}
