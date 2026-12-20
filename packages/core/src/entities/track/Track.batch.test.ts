import { reaction, runInAction } from "mobx"
import { deserialize, serialize } from "serializr"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { Track } from "./Track"
import { NoteEvent, TrackEvent } from "./TrackEvent"

const mulberry32 = (seed: number) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const note = (
  tick: number,
  noteNumber = 60,
  duration = 120,
  velocity = 100,
): Omit<NoteEvent, "id"> => ({
  type: "channel",
  subtype: "note",
  tick,
  noteNumber,
  duration,
  velocity,
})

const controller = (tick: number, value: number) => ({
  type: "channel" as const,
  subtype: "controller" as const,
  controllerType: 7,
  tick,
  value,
})

const trackName = (tick: number, text: string) => ({
  type: "meta" as const,
  subtype: "trackName" as const,
  tick,
  text,
})

const createTrack = (channel: number | undefined) => {
  const track = new Track()
  track.channel = channel
  return track
}

const expectSameTrack = (actual: Track, expected: Track) => {
  expect(actual.events.slice()).toEqual(expected.events.slice())
  expect(actual.endOfTrack).toBe(expected.endOfTrack)
  for (const e of actual.events) {
    expect(actual.getEventById(e.id)).toBe(e)
  }
  expect(serialize(actual)).toEqual(serialize(expected))
}

describe("Track batch mutations", () => {
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => {
    warn.mockRestore()
  })

  const runProperty = (seed: number, channel: number | undefined) => {
    const random = mulberry32(seed)
    const randomInt = (n: number) => Math.floor(random() * n)
    const randomEvent = (): Omit<TrackEvent, "id"> => {
      switch (randomInt(6)) {
        case 0:
          return controller(randomInt(20) * 60, randomInt(128))
        case 1:
          return trackName(randomInt(20) * 60, `name${randomInt(3)}`)
        default:
          return note(
            randomInt(20) * 60,
            40 + randomInt(40),
            30 + randomInt(500),
          )
      }
    }

    const batch = createTrack(channel)
    const sequential = createTrack(channel)
    const initial = Array.from({ length: 80 }, randomEvent)
    batch.addEvents(initial)
    initial.forEach((e) => {
      if (!(batch.isConductorTrack && e.type === "channel")) {
        sequential.addEvent(e)
      }
    })
    expectSameTrack(batch, sequential)

    for (let step = 0; step < 60; step++) {
      const ids = sequential.events.map((e) => e.id)
      const pickId = () =>
        ids.length === 0 || random() < 0.1
          ? 100_000 + randomInt(100)
          : ids[randomInt(ids.length)]
      const size = randomInt(random() < 0.5 ? 6 : 40)

      const warnsBefore = warn.mock.calls.length
      switch (randomInt(3)) {
        case 0: {
          const updates: Partial<TrackEvent>[] = []
          for (let i = 0; i < size; i++) {
            const id =
              updates.length > 0 && random() < 0.25
                ? updates[randomInt(updates.length)].id
                : pickId()
            const current = sequential.getEventById(id ?? -1)
            switch (randomInt(6)) {
              case 0:
                updates.push({ id, tick: randomInt(25) * 60 })
                break
              case 1:
                updates.push({ id, noteNumber: 40 + randomInt(40) } as never)
                break
              case 2:
                updates.push({
                  id,
                  duration: 30 + randomInt(2000),
                  velocity: 1 + randomInt(126),
                } as never)
                break
              case 3:
                // no-op edit
                updates.push({ ...(current ?? { id }) })
                break
              case 4:
                updates.push({ tick: randomInt(25) * 60 }) // no id: skipped
                break
              default:
                updates.push({ id, tick: randomInt(25) * 60 + 5 })
            }
          }
          runInAction(() => batch.updateEvents(updates))
          const sequentialWarnsBefore = warn.mock.calls.length
          updates.forEach((u) => {
            if (u.id !== undefined) {
              sequential.updateEvent(u.id, u)
            }
          })
          // the same "unknown id" warnings are reported
          expect(warn.mock.calls.length - sequentialWarnsBefore).toBe(
            sequentialWarnsBefore - warnsBefore,
          )
          break
        }
        case 1: {
          const removeIds = Array.from({ length: size }, pickId)
          batch.removeEvents(removeIds)
          removeIds.forEach((id) => sequential.removeEvent(id))
          break
        }
        default: {
          const events = Array.from({ length: size }, randomEvent)
          const added = batch.addEvents(events)
          const addedSequentially = events
            .filter(
              (e) => !(sequential.isConductorTrack && e.type === "channel"),
            )
            .map((e) => sequential.addEvent(e))
          expect(added).toEqual(addedSequentially)
        }
      }
      expectSameTrack(batch, sequential)
    }
  }

  test.each([
    1, 2, 3, 4, 5,
  ])("matches sequential single-event calls (seed %i)", (seed) =>
    runProperty(seed, 0))

  test.each([
    6, 7,
  ])("matches sequential single-event calls on a conductor track (seed %i)", (seed) =>
    runProperty(seed, undefined))

  describe("end of track", () => {
    test("is extended by updates and additions, but not shrunk by removals", () => {
      const track = createTrack(0)
      const [a, b] = track.addEvents([note(0, 60, 100), note(100, 60, 100)])
      expect(track.endOfTrack).toBe(200)
      track.updateEvents([
        { id: a.id, tick: 1000 },
        { id: b.id, duration: 50 },
      ])
      expect(track.endOfTrack).toBe(1100)
      track.removeEvents([a.id])
      expect(track.endOfTrack).toBe(1100)
      track.updateEndOfTrack()
      expect(track.endOfTrack).toBe(150)
      track.addEvents<TrackEvent>([note(2000, 60, 10), controller(5000, 1)])
      expect(track.endOfTrack).toBe(2010)
    })

    test("includes intermediate states of repeated ids, like sequential updates", () => {
      const track = createTrack(0)
      const [a] = track.addEvents([note(0, 60, 100)])
      track.updateEvents([
        { id: a.id, tick: 5000 },
        { id: a.id, tick: 10 },
      ])
      expect(track.events[0].tick).toBe(10)
      expect(track.endOfTrack).toBe(5100)
    })
  })

  describe("observability", () => {
    test("one reaction per batch and new objects for changed events", () => {
      const track = createTrack(0)
      track.addEvents(Array.from({ length: 100 }, (_, i) => note(i * 10)))
      const before = track.events.slice()
      before.forEach((e) => Object.freeze(e))
      const beforeJSON = JSON.stringify(before)
      let runs = 0
      const dispose = reaction(
        () => track.events.map((e) => e),
        () => runs++,
      )
      const ids = before.filter((_, i) => i % 2 === 0).map((e) => e.id)
      track.updateEvents(ids.map((id) => ({ id, velocity: 1 })))
      track.updateEvents(ids.map((id, i) => ({ id, tick: 1000 + i })))
      track.removeEvents(ids.slice(0, 10))
      track.addEvents([note(5), note(15)])
      dispose()
      expect(runs).toBe(4)
      // the original (frozen) objects were replaced, never mutated
      expect(JSON.stringify(before)).toBe(beforeJSON)
      const changed = track.getEventById(ids[20])
      expect(changed).not.toBe(before.find((e) => e.id === ids[20]))
      const unchanged = before[1]
      expect(track.getEventById(unchanged.id)).toBe(unchanged)
    })
  })

  describe("serialization and history", () => {
    const build = () => {
      const track = createTrack(1)
      track.addEvents(
        Array.from({ length: 50 }, (_, i) => note(Math.floor(i / 3) * 30, i)),
      )
      return track
    }

    test("round-trips after batch mutations and keeps generating ids", () => {
      const track = build()
      const ids = track.events.map((e) => e.id)
      track.updateEvents(ids.slice(0, 20).map((id) => ({ id, tick: 900 })))
      track.removeEvents(ids.slice(20, 30))
      track.addEvents([note(30), note(30), note(0)])

      const restored = deserialize(Track, serialize(track))
      expectSameTrack(restored, track)

      const [x] = track.addEvents([note(60)])
      const [y] = restored.addEvents([note(60)])
      expect(y.id).toBe(x.id)
      expectSameTrack(restored, track)
    })

    test("a history snapshot is not affected by later batch mutations", () => {
      const track = build()
      const snapshot = serialize(track)
      const expected = structuredClone(snapshot)
      const ids = track.events.map((e) => e.id)
      track.updateEvents(ids.map((id) => ({ id, velocity: 1 })))
      track.updateEvents(ids.map((id) => ({ id, tick: 1000 - id })))
      track.removeEvents(ids.slice(0, 25))
      expect(snapshot).toEqual(expected)

      // undo: restore the snapshot; both tracks then evolve independently
      const restored = deserialize(Track, snapshot)
      expect(restored.events.length).toBe(50)
      restored.updateEvents(ids.map((id) => ({ id, noteNumber: 1 })))
      expect(track.events.every((e) => (e as NoteEvent).noteNumber !== 1)).toBe(
        true,
      )
      expect(snapshot).toEqual(expected)
    })

    test("works after a JSON round-trip (lookup map objects are copies)", () => {
      const track = build()
      const restored = deserialize(
        Track,
        JSON.parse(JSON.stringify(serialize(track))),
      )
      const reference = deserialize(Track, serialize(track))
      const ids = track.events.map((e) => e.id)
      const updates = ids
        .filter((_, i) => i % 4 === 0)
        .map((id, i) => ({ id, tick: (i * 37) % 400 }))
      for (const t of [restored, reference]) {
        t.updateEvents(updates)
        t.updateEvent(ids[1], { velocity: 3 })
        t.removeEvents([ids[2], ids[3]])
        t.removeEvent(ids[5])
      }
      // before #636 the stale lookup objects made indexOf return -1 and
      // splice(-1, 1) removed the last event instead
      expect(restored.events.slice()).toEqual(reference.events.slice())
      for (const e of restored.events) {
        expect(restored.getEventById(e.id)).toEqual(e)
      }
    })
  })

  describe("invalid events", () => {
    test("addEvents keeps the events before an invalid one, like sequential addEvent calls", () => {
      const batch = createTrack(0)
      const sequential = createTrack(0)
      const events = [note(10), note(20), { ...note(30), tick: NaN }, note(40)]
      expect(() => batch.addEvents(events)).toThrow("invalid event is added")
      expect(() => events.forEach((e) => sequential.addEvent(e))).toThrow(
        "invalid event is added",
      )
      expectSameTrack(batch, sequential)
      expect(batch.events.length).toBe(2)
    })
  })

  describe("instrumentation", () => {
    // Count calls that scan or shift the whole event array.
    const countLargeArrayCalls = (minLength: number, fn: () => void) => {
      const proto = Array.prototype as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >
      const names = ["indexOf", "splice"]
      const originals = names.map((name) => proto[name])
      const counts: Record<string, number> = { indexOf: 0, splice: 0 }
      names.forEach((name, i) => {
        proto[name] = function (this: unknown[], ...args: unknown[]) {
          if (this.length >= minLength) {
            counts[name]++
          }
          return originals[i].apply(this, args)
        }
      })
      try {
        fn()
      } finally {
        names.forEach((name, i) => {
          proto[name] = originals[i]
        })
      }
      return counts
    }

    const N = 20_000
    const M = 5_000
    const setup = () => {
      const track = createTrack(0)
      track.addEvents(
        Array.from({ length: N }, (_, i) =>
          note(Math.floor(i / 4) * 30, i % 128),
        ),
      )
      const ids = track.events.filter((_, i) => i % 4 === 1).map((e) => e.id)
      return { track, ids: ids.slice(0, M) }
    }

    test.each([
      [
        "transpose",
        (track: Track, ids: number[]) =>
          track.updateEvents(ids.map((id) => ({ id, noteNumber: 1 }))),
      ],
      [
        "tick move",
        (track: Track, ids: number[]) =>
          track.updateEvents(
            ids.map((id) => ({
              id,
              tick: (track.getEventById(id)?.tick ?? 0) + 45,
            })),
          ),
      ],
      ["remove", (track: Track, ids: number[]) => track.removeEvents(ids)],
      [
        "paste",
        (track: Track, ids: number[]) =>
          track.addEvents(
            ids.map((id) => note((track.getEventById(id)?.tick ?? 0) + 960)),
          ),
      ],
    ])("a large %s batch does not scan and splice per event", (_, run) => {
      const { track, ids } = setup()
      const counts = countLargeArrayCalls(N / 2, () => run(track, ids))
      expect(counts.indexOf).toBe(0)
      expect(counts.splice).toBeLessThanOrEqual(1)
    })
  })
})
