/**
 * Tick index over a flattened, *unsorted* event list (e.g. `Song.allEvents`,
 * where tracks are concatenated and notes are split into noteOn/noteOff).
 *
 * `getEventsInRange(start, end)` returns exactly what
 * `events.filter((e) => start <= e.tick && e.tick < end)` returns — the same
 * event objects in the same (original) order — but finds them with two
 * lower-bound searches over globally sorted tick keys instead of visiting
 * every event: O(log N + K log K) for K matches instead of O(N).
 *
 * Returning the original order (rather than tick order) means the scheduler
 * receives an identical array, so the relative order of simultaneous events,
 * the order tempo changes are applied in and SysEx continuation order are all
 * unchanged.
 *
 * The index is an immutable snapshot of `source`; build a new one when the
 * source changes (`EventSource` keys it on the identity of the MobX-cached
 * `Song.allEvents` array).
 */
export class PlaybackEventIndex<E extends { readonly tick: number }> {
  /** Tick keys in ascending order. */
  private readonly sortedTicks: Float64Array
  /**
   * `sortedOrder[i]` is the position in `source` of the event with the i-th
   * smallest tick; equal ticks are ordered by position.
   */
  private readonly sortedOrder: Uint32Array

  constructor(readonly source: readonly E[]) {
    const n = source.length
    const ticks = new Float64Array(n)
    let integerTicks = true
    let maxTick = 0
    for (let i = 0; i < n; i++) {
      const tick = source[i].tick
      ticks[i] = tick
      if (!(Number.isInteger(tick) && tick >= 0)) {
        integerTicks = false
      } else if (tick > maxTick) {
        maxTick = tick
      }
    }

    const order =
      integerTicks && maxTick <= MAX_RADIX_TICK
        ? sortPositionsByIntegerTick(ticks, maxTick)
        : sortPositionsByTick(ticks)

    this.sortedOrder = order
    this.sortedTicks = new Float64Array(order.length)
    for (let i = 0; i < order.length; i++) {
      this.sortedTicks[i] = ticks[order[i]]
    }
  }

  /** Number of indexed events. */
  get size(): number {
    return this.sortedOrder.length
  }

  /**
   * Events whose tick lies in the half-open range `[startTick, endTick)`,
   * in their original order within `source`.
   */
  getEventsInRange(startTick: number, endTick: number): E[] {
    // Also rejects NaN bounds, matching the plain filter.
    if (!(startTick < endTick)) {
      return []
    }
    const lo = lowerBound(this.sortedTicks, startTick)
    const hi = lowerBound(this.sortedTicks, endTick)
    const count = hi - lo
    if (count <= 0) {
      return []
    }
    // Restore the original order by sorting the K matching positions.
    const positions = this.sortedOrder.slice(lo, hi).sort()
    const result = new Array<E>(count)
    for (let i = 0; i < count; i++) {
      result[i] = this.source[positions[i]]
    }
    return result
  }
}

/** First index `i` such that `!(sorted[i] < value)`, or `sorted.length`. */
export function lowerBound(sorted: Float64Array, value: number): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (sorted[mid] < value) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return lo
}

const RADIX_BITS = 11
const RADIX_MASK = (1 << RADIX_BITS) - 1
const MAX_RADIX_TICK = 0xffffffff

/**
 * Positions `0..n-1` stably sorted by `ticks` (non-negative integers up to
 * 2^32-1) with an LSD radix sort: O(N) with one pass per 11 bits of `maxTick`
 * (two passes for songs shorter than ~4M ticks). Stability keeps equal ticks
 * in position order.
 */
function sortPositionsByIntegerTick(
  ticks: Float64Array,
  maxTick: number,
): Uint32Array {
  const n = ticks.length
  let order = new Uint32Array(n)
  for (let i = 0; i < n; i++) {
    order[i] = i
  }
  let buffer = new Uint32Array(n)
  const counts = new Uint32Array(RADIX_MASK + 1)
  for (
    let shift = 0;
    shift < 32 && maxTick >>> shift > 0;
    shift += RADIX_BITS
  ) {
    counts.fill(0)
    for (let i = 0; i < n; i++) {
      counts[(ticks[i] >>> shift) & RADIX_MASK]++
    }
    let offset = 0
    for (let d = 0; d <= RADIX_MASK; d++) {
      const count = counts[d]
      counts[d] = offset
      offset += count
    }
    for (let i = 0; i < n; i++) {
      const position = order[i]
      buffer[counts[(ticks[position] >>> shift) & RADIX_MASK]++] = position
    }
    const swap = order
    order = buffer
    buffer = swap
  }
  return order
}

/**
 * General fallback for fractional, negative or very large ticks. Events with
 * a NaN tick can never satisfy `start <= tick < end`, so they are left out
 * (which also keeps the comparator a total order).
 */
function sortPositionsByTick(ticks: Float64Array): Uint32Array {
  const positions: number[] = []
  for (let i = 0; i < ticks.length; i++) {
    if (!Number.isNaN(ticks[i])) {
      positions.push(i)
    }
  }
  positions.sort((a, b) => ticks[a] - ticks[b] || a - b)
  return Uint32Array.from(positions)
}
