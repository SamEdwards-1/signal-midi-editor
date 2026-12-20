import { Range } from "../entities"

export const isEventInRange =
  <T extends { tick: number }>(range: Range) =>
  (e: T) =>
    Range.contains(range, e.tick)

/**
 * Returns a predicate that tests whether an event is visible in `range`
 * (half-open: `[start, end)`).
 *
 * - Events with a positive `duration` occupy `[tick, tick + duration)` and
 *   match when that interval intersects `range`, so a long note that starts
 *   before `range` but is still sounding inside it matches.
 * - Point events (no `duration`) and zero-duration notes occupy just their
 *   `tick` and match when `start <= tick < end`.
 */
export const isEventOverlapRange =
  <T extends { tick: number; duration?: number }>(range: Range) =>
  (e: T): boolean => {
    if ("duration" in e && typeof e.duration === "number" && e.duration > 0) {
      return Range.intersects(range, Range.fromLength(e.tick, e.duration))
    }
    return Range.contains(range, e.tick)
  }
