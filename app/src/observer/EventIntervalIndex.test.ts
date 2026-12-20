import { isEventOverlapRange, Range } from "@signal-app/core"
import { describe, expect, it } from "vitest"
import {
  createIntervalQueryStats,
  EventIntervalIndex,
} from "./EventIntervalIndex"

type TestEvent = { id: number; tick: number; duration?: number }

// deterministic PRNG (mulberry32)
const createRandom = (seed: number) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const sortByTick = <T extends TestEvent>(events: T[]) =>
  events.sort((a, b) => a.tick - b.tick || a.id - b.id)

const naive = <T extends TestEvent>(events: readonly T[], range: Range) =>
  events.filter(isEventOverlapRange(range))

const expectSameEvents = (
  actual: readonly TestEvent[],
  expected: readonly TestEvent[],
) => {
  expect(actual.map((e) => e.id)).toStrictEqual(expected.map((e) => e.id))
  // same objects, not copies
  expect(actual.every((e, i) => e === expected[i])).toBe(true)
}

const denseNotes = (count: number, spacing = 10, duration = 5) =>
  Array.from({ length: count }, (_, i) => ({
    id: i,
    tick: i * spacing,
    duration,
  }))

describe("EventIntervalIndex", () => {
  it("returns nothing for an empty list", () => {
    const index = new EventIntervalIndex<TestEvent>([])
    expect(index.query(Range.create(0, 1000))).toStrictEqual([])
    expect(index.size).toBe(0)
  })

  it("matches the naive overlap filter on random mixed events", () => {
    const random = createRandom(42)
    for (let round = 0; round < 30; round++) {
      const count = Math.floor(random() * 400)
      const events: TestEvent[] = []
      for (let id = 0; id < count; id++) {
        const tick = Math.floor(random() * 5000)
        const kind = random()
        if (kind < 0.15) {
          events.push({ id, tick }) // point (control) event
        } else if (kind < 0.25) {
          events.push({ id, tick, duration: 0 }) // just-recorded note
        } else if (kind < 0.3) {
          events.push({ id, tick, duration: Math.floor(random() * 5000) }) // long
        } else {
          events.push({ id, tick, duration: 1 + Math.floor(random() * 240) })
        }
      }
      sortByTick(events)
      const index = new EventIntervalIndex(events)

      const boundaries = events.flatMap((e) => [
        e.tick,
        e.tick + (e.duration ?? 0),
      ])
      for (let q = 0; q < 50; q++) {
        let start: number
        let end: number
        if (q % 3 === 0 && boundaries.length > 0) {
          // exact event boundaries
          start = boundaries[Math.floor(random() * boundaries.length)]
          end = boundaries[Math.floor(random() * boundaries.length)]
        } else {
          start = random() * 6000 - 500
          end = start + random() * 1500
        }
        const range = Range.create(start, end)
        expectSameEvents(index.query(range), naive(events, range))
      }
    }
  })

  it("returns exactly the visible notes of a dense song", () => {
    // same fixtures as #630: 10 ticks apart, duration 5
    const small = new EventIntervalIndex(denseNotes(10_000))
    expect(small.query(Range.create(90_000, 91_000))).toHaveLength(100)

    const large = new EventIntervalIndex(denseNotes(100_000))
    const stats = createIntervalQueryStats()
    expect(large.query(Range.create(900_000, 901_000), stats)).toHaveLength(100)
    // work is proportional to the visible slice, not the track
    expect(stats.candidates).toBeLessThanOrEqual(101)
    expect(stats.visited).toBeLessThan(100 * 2 * 18)
  })

  it("keeps long notes that start well before the viewport until their end", () => {
    const events = sortByTick([
      { id: -1, tick: 0, duration: 1_000_000 },
      ...denseNotes(100_000),
    ])
    const index = new EventIntervalIndex(events)
    const stats = createIntervalQueryStats()
    const visible = index.query(Range.create(900_000, 901_000), stats)
    expect(visible[0].id).toBe(-1)
    expect(visible).toHaveLength(101)
    expect(stats.candidates).toBeLessThanOrEqual(102)
    expect(stats.visited).toBeLessThan(2_000)

    // gone exactly at its end (half-open)
    expect(
      index.query(Range.create(1_000_000, 1_000_001)).map((e) => e.id),
    ).not.toContain(-1)
    expect(
      index.query(Range.create(999_999, 1_000_000)).map((e) => e.id),
    ).toContain(-1)
  })

  it("handles exact boundaries consistently with isEventOverlapRange", () => {
    const note = { id: 1, tick: 100, duration: 100 } // [100, 200)
    const point = { id: 2, tick: 200 }
    const zero = { id: 3, tick: 300, duration: 0 }
    const events = [note, point, zero]
    const index = new EventIntervalIndex(events)
    const ids = (start: number, end: number) =>
      index.query(Range.create(start, end)).map((e) => e.id)

    expect(ids(200, 300)).toStrictEqual([2]) // note ended, point included
    expect(ids(0, 100)).toStrictEqual([]) // note starts at the end
    expect(ids(199, 200)).toStrictEqual([1]) // last tick of note, point excluded
    expect(ids(100, 101)).toStrictEqual([1])
    expect(ids(299, 301)).toStrictEqual([3])
    expect(ids(300, 301)).toStrictEqual([3]) // zero duration: a point event
    for (const [start, end] of [
      [200, 300],
      [0, 100],
      [199, 200],
      [100, 101],
      [300, 301],
      [299, 301],
      [150, 150],
    ]) {
      const range = Range.create(start, end)
      expectSameEvents(index.query(range), naive(events, range))
    }
  })

  it("treats zero- and negative-duration notes as point events", () => {
    // like isEventOverlapRange: visible when start <= tick < end
    const events = [
      { id: 1, tick: 100, duration: 0 },
      { id: 2, tick: 200, duration: -50 },
      { id: 3, tick: 300, duration: 10 }, // forces the segment tree path
    ]
    const index = new EventIntervalIndex(events)
    const pointsOnly = new EventIntervalIndex(events.slice(0, 2))
    const ids = (
      i: EventIntervalIndex<TestEvent>,
      start: number,
      end: number,
    ) => i.query(Range.create(start, end)).map((e) => e.id)

    for (const i of [index, pointsOnly]) {
      expect(ids(i, 100, 101)).toStrictEqual([1]) // at the start: in
      expect(ids(i, 99, 100)).toStrictEqual([]) // at the end: out
      expect(ids(i, 200, 201)).toStrictEqual([2])
      expect(ids(i, 150, 200)).toStrictEqual([]) // tick + duration is ignored
    }
    for (const [start, end] of [
      [100, 101],
      [99, 100],
      [150, 200],
      [200, 201],
      [0, 1000],
    ]) {
      const range = Range.create(start, end)
      expectSameEvents(index.query(range), naive(events, range))
      expectSameEvents(
        pointsOnly.query(range),
        naive(events.slice(0, 2), range),
      )
    }
  })

  it("handles drum-like stacks of simultaneous short notes", () => {
    const events: TestEvent[] = []
    let id = 0
    for (let beat = 0; beat < 2000; beat++) {
      for (const _key of [36, 38, 42, 46]) {
        events.push({ id: id++, tick: beat * 120, duration: 15 })
      }
    }
    const index = new EventIntervalIndex(events)
    for (const range of [
      Range.create(0, 120),
      Range.create(120 * 100 + 15, 120 * 101),
      Range.create(120 * 500 - 1, 120 * 500 + 1),
      Range.create(120 * 1999, 120 * 3000),
    ]) {
      expectSameEvents(index.query(range), naive(events, range))
    }
    expect(index.query(Range.create(120 * 100 + 15, 120 * 101))).toHaveLength(0)
  })

  it("uses a binary search for point events (controllers)", () => {
    const events = Array.from({ length: 50_000 }, (_, i) => ({
      id: i,
      tick: i * 4,
    }))
    const index = new EventIntervalIndex(events)
    const stats = createIntervalQueryStats()
    const range = Range.create(100_000, 100_400)
    expectSameEvents(index.query(range, stats), naive(events, range))
    expect(stats.results).toBe(100)
    // candidates include the event exactly at the (exclusive) end
    expect(stats.visited).toBe(101)
  })

  it("sorts unsorted input instead of returning wrong results", () => {
    const events = [
      { id: 1, tick: 500, duration: 10 },
      { id: 2, tick: 0, duration: 1000 },
      { id: 3, tick: 250 },
    ]
    const index = new EventIntervalIndex(events)
    expect(index.query(Range.create(400, 600)).map((e) => e.id)).toStrictEqual([
      2, 1,
    ])
    expect(index.query(Range.create(0, 1000)).map((e) => e.id)).toStrictEqual([
      2, 3, 1,
    ])
  })
})
