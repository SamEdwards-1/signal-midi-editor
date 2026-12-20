import { isEventInRange, isEventOverlapRange, Range } from "@signal-app/core"
import { describe, expect, it } from "vitest"

describe("filterEvents", () => {
  const events = [
    { tick: 0 },
    { tick: 5, duration: 5 },
    { tick: 5, duration: 6 },
    { tick: 5, duration: 100 },
    { tick: 10 },
    { tick: 20 },
    { tick: 50 },
  ]

  describe("isEventInRange", () => {
    it("should contain the event placed at the start tick but the end tick", () => {
      expect(events.filter(isEventInRange(Range.create(10, 50)))).toStrictEqual(
        [{ tick: 10 }, { tick: 20 }],
      )
    })
  })

  describe("isEventOverlapRange", () => {
    it("should contain events with duration", () => {
      expect(
        events.filter(isEventOverlapRange(Range.create(10, 50))),
      ).toStrictEqual([
        { tick: 5, duration: 6 },
        { tick: 5, duration: 100 },
        { tick: 10 },
        { tick: 20 },
      ])
    })

    const overlaps = (e: { tick: number; duration?: number }) =>
      isEventOverlapRange(Range.create(1500, 1600))(e)

    it("should use [tick, tick + duration) as the note interval", () => {
      expect(overlaps({ tick: 1000, duration: 100 })).toBe(false)
      expect(overlaps({ tick: 1000, duration: 501 })).toBe(true)
    })

    it("should exclude notes that are entirely outside the range", () => {
      expect(overlaps({ tick: 0, duration: 10 })).toBe(false)
      expect(overlaps({ tick: 1700, duration: 10 })).toBe(false)
    })

    it("should include notes overlapping either edge", () => {
      expect(overlaps({ tick: 1450, duration: 100 })).toBe(true)
      expect(overlaps({ tick: 1550, duration: 100 })).toBe(true)
    })

    it("should include long notes that start before the range", () => {
      expect(overlaps({ tick: 0, duration: 10_000 })).toBe(true)
    })

    it("should treat both ends as half-open", () => {
      expect(overlaps({ tick: 1400, duration: 100 })).toBe(false)
      expect(overlaps({ tick: 1400, duration: 101 })).toBe(true)
      expect(overlaps({ tick: 1599, duration: 10 })).toBe(true)
      expect(overlaps({ tick: 1600, duration: 10 })).toBe(false)
    })

    it("should treat point events as [start, end)", () => {
      expect(overlaps({ tick: 1499 })).toBe(false)
      expect(overlaps({ tick: 1500 })).toBe(true)
      expect(overlaps({ tick: 1599 })).toBe(true)
      expect(overlaps({ tick: 1600 })).toBe(false)
    })

    it("should treat zero-duration notes like point events", () => {
      expect(overlaps({ tick: 1499, duration: 0 })).toBe(false)
      expect(overlaps({ tick: 1500, duration: 0 })).toBe(true)
      expect(overlaps({ tick: 1599, duration: 0 })).toBe(true)
      expect(overlaps({ tick: 1600, duration: 0 })).toBe(false)
    })
  })
})
