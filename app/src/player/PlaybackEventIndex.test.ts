import { describe, expect, it } from "vitest"
import { lowerBound, PlaybackEventIndex } from "./PlaybackEventIndex"
import { createRandom } from "./playbackTestFixtures"

interface TestEvent {
  tick: number
  id: number
}

const filterRange = <T extends { tick: number }>(
  events: readonly T[],
  start: number,
  end: number,
) => events.filter((e) => start <= e.tick && e.tick < end)

/** Concatenated per-"track" runs, like Song.allEvents: not globally sorted. */
function createUnsortedEvents(
  seed: number,
  count: number,
  tickOf: (r: ReturnType<typeof createRandom>) => number,
): TestEvent[] {
  const random = createRandom(seed)
  const events: TestEvent[] = []
  for (let i = 0; i < count; i++) {
    events.push({ tick: tickOf(random), id: i })
  }
  return events
}

function expectSameAsFilter<T extends { tick: number }>(
  index: PlaybackEventIndex<T>,
  events: readonly T[],
  start: number,
  end: number,
) {
  const expected = filterRange(events, start, end)
  const actual = index.getEventsInRange(start, end)
  expect(actual.length).toBe(expected.length)
  // same objects, same (original) order
  expect(actual.every((e, i) => e === expected[i])).toBe(true)
}

describe("lowerBound", () => {
  it("returns the first index not less than the value", () => {
    const a = new Float64Array([0, 10, 10, 10, 20])
    expect(lowerBound(a, -1)).toBe(0)
    expect(lowerBound(a, 0)).toBe(0)
    expect(lowerBound(a, 5)).toBe(1)
    expect(lowerBound(a, 10)).toBe(1)
    expect(lowerBound(a, 10.5)).toBe(4)
    expect(lowerBound(a, 20)).toBe(4)
    expect(lowerBound(a, 21)).toBe(5)
    expect(lowerBound(new Float64Array(0), 3)).toBe(0)
  })
})

describe("PlaybackEventIndex", () => {
  it("matches the full filter on unsorted integer ticks with duplicates", () => {
    const events = createUnsortedEvents(1, 3000, (r) => r.int(0, 2000))
    const index = new PlaybackEventIndex(events)
    expect(index.size).toBe(events.length)
    const random = createRandom(2)
    for (let i = 0; i < 500; i++) {
      const start = r2(random.next() * 2100 - 50)
      const end = start + r2(random.next() * 120)
      expectSameAsFilter(index, events, start, end)
    }
    // exact integer boundaries
    for (let t = -1; t <= 2001; t += 7) {
      expectSameAsFilter(index, events, t, t + 1)
      expectSameAsFilter(index, events, t, t + 13)
    }
  })

  it("matches the full filter on fractional and negative ticks (fallback path)", () => {
    const events = createUnsortedEvents(3, 2000, (r) => r.next() * 1000 - 100)
    events.push({ tick: 250, id: -1 }, { tick: 250, id: -2 })
    const index = new PlaybackEventIndex(events)
    const random = createRandom(4)
    for (let i = 0; i < 300; i++) {
      const start = random.next() * 1100 - 150
      expectSameAsFilter(index, events, start, start + random.next() * 50)
    }
    expectSameAsFilter(index, events, 250, 251)
  })

  it("handles ticks that need three radix passes or the fallback", () => {
    for (const maxTick of [2 ** 11 - 1, 2 ** 22 + 5, 2 ** 32 - 1, 2 ** 40]) {
      const events = createUnsortedEvents(5, 1000, (r) =>
        Math.floor(r.next() * maxTick),
      )
      events.push({ tick: maxTick, id: -1 }, { tick: 0, id: -2 })
      const index = new PlaybackEventIndex(events)
      const random = createRandom(6)
      for (let i = 0; i < 200; i++) {
        const start = Math.floor(random.next() * maxTick)
        expectSameAsFilter(index, events, start, start + maxTick / 50)
      }
      expectSameAsFilter(index, events, maxTick, maxTick + 1)
      expectSameAsFilter(index, events, 0, 1)
    }
  })

  it("keeps the original order of simultaneous events", () => {
    const events: TestEvent[] = [
      { tick: 10, id: 0 },
      { tick: 5, id: 1 },
      { tick: 10, id: 2 },
      { tick: 5, id: 3 },
      { tick: 10, id: 4 },
    ]
    const index = new PlaybackEventIndex(events)
    expect(index.getEventsInRange(10, 11).map((e) => e.id)).toEqual([0, 2, 4])
    // original order, not tick order
    expect(index.getEventsInRange(0, 20).map((e) => e.id)).toEqual([
      0, 1, 2, 3, 4,
    ])
  })

  it("uses half-open ranges and rejects empty, inverted and NaN ranges", () => {
    const events: TestEvent[] = [
      { tick: 0, id: 0 },
      { tick: 100, id: 1 },
      { tick: 200, id: 2 },
    ]
    const index = new PlaybackEventIndex(events)
    expect(index.getEventsInRange(0, 100).map((e) => e.id)).toEqual([0])
    expect(index.getEventsInRange(100, 200).map((e) => e.id)).toEqual([1])
    expect(index.getEventsInRange(99.5, 100.5).map((e) => e.id)).toEqual([1])
    expect(index.getEventsInRange(100, 100)).toEqual([])
    expect(index.getEventsInRange(200, 100)).toEqual([])
    expect(index.getEventsInRange(Number.NaN, 300)).toEqual([])
    expect(index.getEventsInRange(0, Number.NaN)).toEqual([])
    expect(index.getEventsInRange(201, 1000)).toEqual([])
    expect(new PlaybackEventIndex([]).getEventsInRange(0, 10)).toEqual([])
  })

  it("never returns events with NaN ticks and handles infinities like the filter", () => {
    const events: TestEvent[] = [
      { tick: Number.NaN, id: 0 },
      { tick: 3, id: 1 },
      { tick: Number.POSITIVE_INFINITY, id: 2 },
      { tick: Number.NEGATIVE_INFINITY, id: 3 },
      { tick: 3, id: 4 },
    ]
    const index = new PlaybackEventIndex(events)
    for (const [s, e] of [
      [0, 10],
      [3, 4],
      [Number.NEGATIVE_INFINITY, 10],
      [0, Number.POSITIVE_INFINITY],
      [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY],
    ]) {
      expectSameAsFilter(index, events, s, e)
    }
  })

  it("partitions adjacent windows without duplicates or drops", () => {
    const events = createUnsortedEvents(7, 5000, (r) => r.int(0, 10000))
    const index = new PlaybackEventIndex(events)
    for (const span of [1, 7.3, 48.37, 480]) {
      const seen = new Set<TestEvent>()
      let total = 0
      for (let s = 0; s < 10000; s += span) {
        const result = index.getEventsInRange(s, s + span)
        total += result.length
        result.forEach((e) => seen.add(e))
      }
      expect(total).toBe(events.length)
      expect(seen.size).toBe(events.length)
    }
  })

  it("reads only the matching source events per lookup", () => {
    const events = createUnsortedEvents(8, 20000, (r) => r.int(0, 100000))
    let reads = 0
    const proxy = new Proxy(events, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          reads++
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    const index = new PlaybackEventIndex(proxy)
    expect(reads).toBe(events.length) // the build reads each event once
    reads = 0
    const result = index.getEventsInRange(50000, 50100)
    expect(result.length).toBeGreaterThan(0)
    expect(reads).toBe(result.length)
  })
})

function r2(x: number) {
  return Math.round(x * 100) / 100
}
