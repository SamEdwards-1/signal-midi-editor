import {
  emptyTrack,
  isEventOverlapRange,
  isNoteEvent,
  NoteEvent,
  Range,
  Track,
} from "@signal-app/core"
import {
  autorun,
  configure,
  getDependencyTree,
  getObserverTree,
  onBecomeUnobserved,
} from "mobx"
import { describe, expect, it } from "vitest"
import { createIntervalQueryStats } from "./EventIntervalIndex"
import {
  getTrackEventSnapshot,
  queryNotesInTracks,
  queryTrackEvents,
  queryTrackNotes,
  trackEventSnapshot,
  visibleRowRange,
} from "./TrackEventIndex"

// same MobX mode as the app (src/index.tsx)
configure({ enforceActions: "never" })

const note = (tick: number, duration: number, noteNumber = 60) => ({
  type: "channel" as const,
  subtype: "note" as const,
  tick,
  duration,
  noteNumber,
  velocity: 100,
})

const controller = (tick: number, value: number) => ({
  type: "channel" as const,
  subtype: "controller" as const,
  controllerType: 1,
  tick,
  value,
})

const trackWithNotes = (
  notes: { tick: number; duration: number }[],
  channel = 0,
) => {
  const track = emptyTrack(channel)
  track.addEvents(notes.map((n) => note(n.tick, n.duration)))
  return track
}

const isObserved = (track: Track) =>
  (getObserverTree(trackEventSnapshot(track)).observers?.length ?? 0) > 0

// a computed that has never been evaluated has no dependencies
const hasBeenBuilt = (track: Track) =>
  (getDependencyTree(trackEventSnapshot(track)).dependencies?.length ?? 0) > 0

describe("TrackEventIndex", () => {
  describe("queryTrackEvents / queryTrackNotes", () => {
    it("match a naive overlap filter over the track", () => {
      const track = emptyTrack(0)
      track.addEvents([
        note(0, 10_000), // sustained
        ...Array.from({ length: 500 }, (_, i) =>
          note(i * 40, 30, 40 + (i % 40)),
        ),
        ...Array.from({ length: 300 }, (_, i) => controller(i * 64, i % 128)),
        note(5000, 0), // recording, no duration yet
      ])
      for (const range of [
        Range.create(0, 480),
        Range.create(4990, 5010),
        Range.create(9_999, 10_000),
        Range.create(10_000, 20_000),
        Range.create(19_960, 19_990),
        Range.create(1e9, 1e9 + 100),
      ]) {
        const expectedEvents = track.events.filter(isEventOverlapRange(range))
        expect(queryTrackEvents(track, range)).toStrictEqual(expectedEvents)
        expect(queryTrackNotes(track, range)).toStrictEqual(
          expectedEvents.filter(isNoteEvent),
        )
      }
    })

    it("handles drum and empty tracks", () => {
      const drums = trackWithNotes(
        Array.from({ length: 400 }, (_, i) => ({
          tick: (i >> 2) * 120,
          duration: 10,
        })),
        9,
      )
      const range = Range.create(1200, 2400)
      expect(queryTrackNotes(drums, range)).toStrictEqual(
        drums.events.filter(isNoteEvent).filter(isEventOverlapRange(range)),
      )
      const empty = new Track()
      expect(queryTrackEvents(empty, range)).toStrictEqual([])
      expect(queryTrackNotes(emptyTrack(1), range)).toStrictEqual([])
    })
  })

  describe("per-track snapshot cache", () => {
    it("is reused across viewport queries while observed", () => {
      const track = trackWithNotes([{ tick: 0, duration: 100 }])
      const seen = new Set<unknown>()
      const dispose = autorun(() => {
        seen.add(getTrackEventSnapshot(track))
      })
      const snapshot = getTrackEventSnapshot(track)
      const index = snapshot.noteIndex
      for (let start = 0; start < 10_000; start += 500) {
        queryTrackNotes(track, Range.create(start, start + 1000))
      }
      expect(getTrackEventSnapshot(track)).toBe(snapshot)
      expect(getTrackEventSnapshot(track).noteIndex).toBe(index)
      expect(seen.size).toBe(1)
      dispose()
    })

    it("is invalidated only for the edited track", () => {
      const a = trackWithNotes([{ tick: 0, duration: 100 }])
      const b = trackWithNotes([{ tick: 0, duration: 100 }])
      const dispose = autorun(() => {
        getTrackEventSnapshot(a)
        getTrackEventSnapshot(b)
      })
      const snapshotA = getTrackEventSnapshot(a)
      const snapshotB = getTrackEventSnapshot(b)

      // add, update (re-sorts), remove — every OrderedArray write path
      const added = a.addEvent<NoteEvent>(note(50_000, 10))
      expect(getTrackEventSnapshot(a)).not.toBe(snapshotA)
      expect(getTrackEventSnapshot(b)).toBe(snapshotB)
      expect(queryTrackNotes(a, Range.create(50_000, 50_001))).toHaveLength(1)

      const beforeUpdate = getTrackEventSnapshot(a)
      a.updateEvent<NoteEvent>(added.id, { tick: 10 })
      expect(getTrackEventSnapshot(a)).not.toBe(beforeUpdate)
      expect(queryTrackNotes(a, Range.create(50_000, 50_001))).toHaveLength(0)
      expect(
        queryTrackNotes(a, Range.create(15, 16)).map((e) => e.id),
      ).toContain(added.id)

      const beforeRemove = getTrackEventSnapshot(a)
      a.removeEvent(added.id)
      expect(getTrackEventSnapshot(a)).not.toBe(beforeRemove)
      expect(
        queryTrackNotes(a, Range.create(15, 16)).map((e) => e.id),
      ).not.toContain(added.id)

      // createOrUpdate / setVolume go through the same OrderedArray paths
      const beforeVolume = getTrackEventSnapshot(a)
      a.setVolume(10, 0)
      expect(getTrackEventSnapshot(a)).not.toBe(beforeVolume)

      expect(getTrackEventSnapshot(b)).toBe(snapshotB)
      dispose()
    })

    it("is invalidated by every batch write path and not by no-op batches", () => {
      const track = trackWithNotes(
        Array.from({ length: 2000 }, (_, i) => ({ tick: i * 10, duration: 5 })),
      )
      const dispose = autorun(() => getTrackEventSnapshot(track))
      const notes = () => getTrackEventSnapshot(track).notes
      const velocities = (start: number, end: number) =>
        queryTrackNotes(track, Range.create(start, end)).map((e) => e.velocity)
      const expectInvalidated = (write: () => void) => {
        const before = getTrackEventSnapshot(track)
        write()
        expect(getTrackEventSnapshot(track)).not.toBe(before)
      }

      // a few key-preserving updates are written in place (array[i] = next)
      const few = notes().slice(0, 3)
      expectInvalidated(() =>
        track.updateEvents(few.map((e) => ({ id: e.id, velocity: 1 }))),
      )
      expect(velocities(0, 30)).toStrictEqual([1, 1, 1])

      // many key-preserving updates are rebuilt and spliced in one change
      const many = notes().filter((_, i) => i % 2 === 0)
      expectInvalidated(() =>
        track.updateEvents(many.map((e) => ({ id: e.id, velocity: 2 }))),
      )
      expect(velocities(0, 40)).toStrictEqual([2, 1, 2, 100])

      // updates that move events (re-sorted segments)
      const moved = many.slice(0, 50)
      expectInvalidated(() =>
        track.updateEvents(
          moved.map((e) => ({ id: e.id, tick: e.tick + 100_000 })),
        ),
      )
      expect(
        queryTrackNotes(track, Range.create(100_000, 101_000)),
      ).toHaveLength(50)

      // batch removal and batch insertion
      expectInvalidated(() =>
        track.removeEvents(many.slice(50, 100).map((e) => e.id)),
      )
      expect(queryTrackNotes(track, Range.create(1000, 2000))).toHaveLength(50)
      expectInvalidated(() =>
        track.addEvents(
          Array.from({ length: 40 }, (_, i) => note(50_000 + i, 1)),
        ),
      )
      expect(queryTrackNotes(track, Range.create(50_000, 50_040))).toHaveLength(
        40,
      )

      // batches that change nothing leave the snapshot (and its index) alone
      const before = getTrackEventSnapshot(track)
      const index = before.noteIndex
      track.updateEvents(
        notes()
          .slice(0, 10)
          .map((e) => ({ id: e.id, velocity: e.velocity })),
      )
      track.removeEvents([123_456_789])
      track.addEvents([])
      expect(getTrackEventSnapshot(track)).toBe(before)
      expect(getTrackEventSnapshot(track).noteIndex).toBe(index)
      dispose()
    })

    it("follows recording: zero-duration notes that grow", () => {
      const track = emptyTrack(0)
      const dispose = autorun(() => getTrackEventSnapshot(track))
      const viewport = Range.create(1000, 2000)
      const recorded = track.addEvent<NoteEvent>({
        ...note(1500, 0),
        isRecording: true,
      })
      expect(queryTrackNotes(track, viewport).map((e) => e.id)).toStrictEqual([
        recorded.id,
      ])
      track.updateEvent<NoteEvent>(recorded.id, { duration: 2000 })
      expect(
        queryTrackNotes(track, Range.create(3000, 3600)).map((e) => e.id),
      ).toStrictEqual([recorded.id])
      expect(queryTrackNotes(track, Range.create(3500, 3600))).toHaveLength(0)
      dispose()
    })

    it("drops its observers with the views and is reused on remount", () => {
      const track = trackWithNotes([{ tick: 0, duration: 100 }])
      let unobserved = 0
      onBecomeUnobserved(trackEventSnapshot(track), () => unobserved++)
      const dispose = autorun(() => {
        queryTrackNotes(track, Range.create(0, 10))
      })
      expect(isObserved(track)).toBe(true)
      const snapshot = getTrackEventSnapshot(track)
      dispose()
      expect(isObserved(track)).toBe(false)
      expect(unobserved).toBe(1)

      // kept between views (no rebuild when a view remounts)...
      const remount = autorun(() => getTrackEventSnapshot(track))
      expect(getTrackEventSnapshot(track)).toBe(snapshot)
      remount()
      // ...but still lazy: an edit marks it stale and the rebuild waits for a read
      track.addEvent(note(1000, 10))
      expect(getTrackEventSnapshot(track)).not.toBe(snapshot)
    })

    // Run with `--expose-gc` to execute (see visibleEventQueries.perf.test.ts)
    const gc = (globalThis as { gc?: () => void }).gc
    it.runIf(gc !== undefined)(
      "is garbage collected together with its track",
      async () => {
        type Ref = { deref(): object | undefined }
        const WeakRefCtor = (
          globalThis as unknown as { WeakRef: new (target: object) => Ref }
        ).WeakRef
        const refs = (() => {
          const track = trackWithNotes([{ tick: 0, duration: 100 }])
          const dispose = autorun(() => {
            queryTrackNotes(track, Range.create(0, 10))
          })
          dispose()
          return {
            track: new WeakRefCtor(track),
            snapshot: new WeakRefCtor(getTrackEventSnapshot(track)),
            index: new WeakRefCtor(getTrackEventSnapshot(track).noteIndex),
          }
        })()
        await new Promise((resolve) => setTimeout(resolve, 0))
        gc?.()
        expect(refs.track.deref()).toBeUndefined()
        expect(refs.snapshot.deref()).toBeUndefined()
        expect(refs.index.deref()).toBeUndefined()
      },
    )
  })

  describe("queryNotesInTracks", () => {
    const tracks = () => [
      new Track(), // conductor-like, no notes
      trackWithNotes([{ tick: 0, duration: 480 }], 0),
      trackWithNotes([{ tick: 480, duration: 480 }], 1),
      trackWithNotes([{ tick: 0, duration: 100_000 }], 2),
      trackWithNotes([], 3),
      trackWithNotes([{ tick: 960, duration: 10 }], 4),
    ]

    it("returns visible notes per row with the row's index and id", () => {
      const list = tracks()
      list.forEach((t, i) => {
        t.id = (100 + i) as Track["id"]
      })
      const slices = queryNotesInTracks(list, Range.create(400, 1000), null)
      expect(
        slices.map((s) => [s.trackIndex, s.trackId, s.notes.length]),
      ).toStrictEqual([
        [1, 101, 1],
        [2, 102, 1],
        [3, 103, 1],
        [5, 105, 1],
      ])
    })

    it("skips rows outside the vertical viewport before touching them", () => {
      const list = tracks()
      const dispose = autorun(() => {
        queryNotesInTracks(list, Range.create(0, 1000), Range.create(2, 4))
      })
      expect(list.map(isObserved)).toStrictEqual([
        false,
        false,
        true,
        true,
        false,
        false,
      ])
      // offscreen tracks were never copied or indexed
      expect(list.map(hasBeenBuilt)).toStrictEqual([
        false,
        false,
        true,
        true,
        false,
        false,
      ])
      dispose()

      const stats = createIntervalQueryStats()
      const slices = queryNotesInTracks(
        list,
        Range.create(0, 1000),
        Range.create(2, 4),
        stats,
      )
      expect(slices.map((s) => s.trackIndex)).toStrictEqual([2, 3])
      expect(stats.results).toBe(2)
    })

    it("clamps row ranges to the track list", () => {
      const list = tracks()
      expect(
        queryNotesInTracks(list, Range.create(0, 1000), Range.create(-5, 99))
          .length,
      ).toBe(4)
      expect(
        queryNotesInTracks(list, Range.create(0, 1000), Range.create(10, 20)),
      ).toStrictEqual([])
    })
  })

  describe("visibleRowRange", () => {
    it("covers every partially visible row", () => {
      expect(visibleRowRange(0, 200, 64)).toStrictEqual([0, 4])
      expect(visibleRowRange(70, 100, 64)).toStrictEqual([1, 3])
      expect(visibleRowRange(128, 128, 64)).toStrictEqual([2, 4])
    })

    it("does not cull before the viewport is measured", () => {
      expect(visibleRowRange(0, 0, 64)).toBeNull()
      expect(visibleRowRange(0, 100, 0)).toBeNull()
    })
  })
})
