import {
  emptySong,
  emptyTrack,
  isEventOverlapRange,
  NoteEvent,
  Range,
  Song,
  Track,
  TrackEvent,
  TrackId,
} from "@signal-app/core"
import {
  comparer,
  configure,
  getObserverTree,
  observable,
  runInAction,
  toJS,
} from "mobx"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SongStore } from "../stores/SongStore"
import { EventIntervalIndex } from "./EventIntervalIndex"
import { EventView } from "./EventView"
import {
  queryNotesInTracks,
  queryTrackEvents,
  queryTrackNotes,
  sameNoteSlices,
  trackEventSnapshot,
} from "./TrackEventIndex"

// same MobX mode as the app (src/index.tsx)
configure({ enforceActions: "never" })

const observerCount = (thing: object, property?: string) =>
  getObserverTree(thing, property).observers?.length ?? 0

// whether any view (or other derivation) still reads the track's index
const isObserved = (track: Track) =>
  observerCount(trackEventSnapshot(track)) > 0

const note = (tick: number, duration: number, noteNumber = 60) => ({
  type: "channel" as const,
  subtype: "note" as const,
  tick,
  duration,
  noteNumber,
  velocity: 100,
})

const createSong = (notesPerTrack: { tick: number; duration: number }[][]) => {
  const song = new Song()
  song.addTrack(new Track()) // conductor
  notesPerTrack.forEach((notes, i) => {
    const track = emptyTrack(i)
    track.addEvents(notes.map((n) => note(n.tick, n.duration)))
    song.addTrack(track)
  })
  return song
}

const trackNotesView = (songStore: SongStore, trackId: TrackId) =>
  new EventView<NoteEvent>((range) => {
    const track = songStore.song.getTrack(trackId)
    return track === undefined ? [] : queryTrackNotes(track, range)
  })

const trackEventsView = (songStore: SongStore, trackId: TrackId) =>
  new EventView<TrackEvent>((range) => {
    const track = songStore.song.getTrack(trackId)
    return track === undefined ? [] : queryTrackEvents(track, range)
  })

describe("EventView query", () => {
  it("returns nothing until a range is set, then the queried slice", () => {
    const query = vi.fn((range: Range) => [{ tick: range[0] }])
    const view = new EventView(query)
    expect(view.getEvents()).toStrictEqual([])
    expect(query).not.toHaveBeenCalled()
    view.setRange(100, 200)
    expect(view.getEvents()).toStrictEqual([{ tick: 100 }])
    expect(query).toHaveBeenLastCalledWith([100, 200])
    view.dispose()
  })

  it("returns the same frozen empty array for every view before a range is set", () => {
    const a = new EventView(() => [{ tick: 0 }])
    const b = new EventView(() => [{ tick: 0 }])
    expect(a.getEvents()).toBe(b.getEvents())
    expect(Object.isFrozen(a.getEvents())).toBe(true)
    a.setRange(10, 10) // still an empty viewport
    expect(a.getEvents()).toBe(b.getEvents())
    a.dispose()
    b.dispose()
  })

  it("notifies on range changes and stops after dispose", () => {
    const songStore = new SongStore()
    songStore.song = createSong([[{ tick: 0, duration: 480 }]])
    const track = songStore.song.tracks[1]
    const view = trackNotesView(songStore, track.id)
    const listener = vi.fn()
    view.subscribe(listener)
    view.setRange(0, 960)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(view.getEvents()).toHaveLength(1)
    expect(isObserved(track)).toBe(true)

    view.dispose()
    view.setRange(960, 1920)
    expect(listener).toHaveBeenCalledTimes(1)
    // index released with the view
    expect(isObserved(track)).toBe(false)
  })

  it("per-track view: viewport changes reuse the track index", () => {
    const songStore = new SongStore()
    songStore.song = createSong([
      Array.from({ length: 1000 }, (_, i) => ({ tick: i * 10, duration: 5 })),
    ])
    const track = songStore.song.tracks[1]
    const view = trackNotesView(songStore, track.id)
    const unsubscribe = view.subscribe(() => {})
    view.setRange(0, 100)
    const snapshot = trackEventSnapshot(track).get()
    for (let start = 0; start < 10_000; start += 100) {
      view.setRange(start, start + 100)
      expect(view.getEvents()).toHaveLength(10)
    }
    expect(trackEventSnapshot(track).get()).toBe(snapshot)
    unsubscribe()
    view.dispose()
  })

  it("per-track view: no stale events after removal or song replacement", () => {
    const songStore = new SongStore()
    songStore.song = createSong([
      [{ tick: 0, duration: 480 }],
      [{ tick: 0, duration: 960 }],
    ])
    const [, first] = songStore.song.tracks
    const view = trackNotesView(songStore, first.id)
    const listener = vi.fn()
    view.subscribe(listener)
    view.setRange(0, 1000)
    expect(view.getEvents().map((e) => e.duration)).toStrictEqual([480])

    // replace the song: same track id now belongs to a different Track
    const replacement = createSong([[{ tick: 100, duration: 10 }]])
    expect(replacement.tracks[1].id).toBe(first.id)
    songStore.song = replacement
    expect(view.getEvents().map((e) => e.duration)).toStrictEqual([10])
    expect(isObserved(first)).toBe(false)

    songStore.song.removeTrack(first.id)
    expect(view.getEvents()).toStrictEqual([])
    view.dispose()
  })

  it("per-track view: keeps the snapshot for edits outside the range and replaces it for edits inside", () => {
    const songStore = new SongStore()
    songStore.song = createSong([[{ tick: 100, duration: 10 }]])
    const track = songStore.song.tracks[1]
    const view = trackNotesView(songStore, track.id)
    const listener = vi.fn()
    view.subscribe(listener)
    view.setRange(0, 1000)
    listener.mockClear()
    const before = view.getEvents()

    track.addEvent(note(5000, 10))
    track.addEvents([note(6000, 10), note(7000, 10)])
    expect(listener).not.toHaveBeenCalled()
    expect(view.getEvents()).toBe(before)

    // same tick: the event is replaced in place in the ordered array
    track.updateEvent<NoteEvent>(before[0].id, { velocity: 1 })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(view.getEvents()).not.toBe(before)
    expect(view.getEvents().map((e) => e.velocity)).toStrictEqual([1])
    view.dispose()
  })

  it("arrange view: rows follow reorder/removal and skip offscreen rows", () => {
    const songStore = new SongStore()
    songStore.song = createSong([
      [{ tick: 0, duration: 100 }],
      [{ tick: 0, duration: 200 }],
      [{ tick: 0, duration: 300 }],
    ])
    const rows = observable.box<Range | null>(null)
    const view = new EventView(
      (range) => queryNotesInTracks(songStore.song.tracks, range, rows.get()),
      sameNoteSlices,
    )
    const listener = vi.fn()
    view.subscribe(listener)
    view.setRange(0, 1000)

    const describeRows = () =>
      view
        .getEvents()
        .map((s) => [s.trackIndex, s.trackId, s.notes[0].duration])

    const [, t1, t2, t3] = songStore.song.tracks
    expect(describeRows()).toStrictEqual([
      [1, t1.id, 100],
      [2, t2.id, 200],
      [3, t3.id, 300],
    ])

    songStore.song.moveTrack(3, 1)
    expect(describeRows()).toStrictEqual([
      [1, t3.id, 300],
      [2, t1.id, 100],
      [3, t2.id, 200],
    ])

    songStore.song.removeTrack(t1.id)
    expect(describeRows()).toStrictEqual([
      [1, t3.id, 300],
      [2, t2.id, 200],
    ])
    expect(isObserved(t1)).toBe(false)

    // cull to row 2 only: the track in row 1 is no longer indexed/observed
    rows.set(Range.create(2, 3))
    expect(describeRows()).toStrictEqual([[2, t2.id, 200]])
    expect(isObserved(t3)).toBe(false)

    // an edit on an offscreen row does not even re-run the query
    listener.mockClear()
    t3.addEvent(note(10, 10))
    expect(listener).not.toHaveBeenCalled()

    // song replacement
    songStore.song = createSong([[{ tick: 0, duration: 42 }], []])
    rows.set(null)
    expect(describeRows()).toStrictEqual([[1, songStore.song.tracks[1].id, 42]])
    expect(isObserved(t2)).toBe(false)

    view.dispose()
    expect(songStore.song.tracks.some(isObserved)).toBe(false)
  })

  it("arrange view: keeps the slices for edits outside the visible ticks", () => {
    const songStore = new SongStore()
    songStore.song = createSong([
      [{ tick: 0, duration: 100 }],
      [{ tick: 0, duration: 200 }],
    ])
    const view = new EventView(
      (range) => queryNotesInTracks(songStore.song.tracks, range, null),
      sameNoteSlices,
    )
    const listener = vi.fn()
    view.subscribe(listener)
    view.setRange(0, 1000)
    listener.mockClear()
    const before = view.getEvents()

    // re-queries (the track changed) but finds the same visible notes
    songStore.song.tracks[1].addEvent(note(5000, 10))
    expect(listener).not.toHaveBeenCalled()
    expect(view.getEvents()).toBe(before)

    songStore.song.tracks[2].addEvent(note(500, 10))
    expect(listener).toHaveBeenCalledTimes(1)
    expect(view.getEvents().map((s) => s.notes.length)).toStrictEqual([1, 2])
    view.dispose()
  })

  it("per-track all-events view includes controllers in range", () => {
    const songStore = new SongStore()
    songStore.song = createSong([[{ tick: 480, duration: 480 }]])
    const track = songStore.song.tracks[1]
    const controller = {
      type: "channel" as const,
      subtype: "controller" as const,
      controllerType: 1,
      tick: 500,
      value: 64,
    }
    track.addEvents([controller])
    const view = new EventView((range) => queryTrackEvents(track, range))
    view.setRange(490, 600)
    expect(
      view.getEvents().map((e) => ("subtype" in e ? e.subtype : e.type)),
    ).toStrictEqual(["note", "controller"])
    view.dispose()
  })
})

// Windowing regressions from #630, run through the production query path
// (EventIntervalIndex, which follows the core isEventOverlapRange).
describe("EventView windowed events", () => {
  type WindowEvent = { id: number; tick: number; duration?: number }

  const windowed = (
    events: readonly WindowEvent[],
    startTick: number,
    endTick: number,
  ) => {
    const index = new EventIntervalIndex(events)
    const view = new EventView((range) => index.query(range))
    view.setRange(startTick, endTick)
    const result = view.getEvents()
    view.dispose()
    return result
  }

  const ids = (events: readonly WindowEvent[]) => events.map((e) => e.id)

  // Plain notes spaced `spacing` ticks apart, each `duration` ticks long.
  const denseNotes = (
    count: number,
    spacing: number,
    duration: number,
  ): WindowEvent[] =>
    Array.from({ length: count }, (_, i) => ({
      id: i,
      tick: i * spacing,
      duration,
    }))

  it("does not retain a note that ends before the viewport (regression)", () => {
    // [1000, 1100) must not intersect [1500, 1600)
    const events = [{ id: 1, tick: 1000, duration: 100 }]
    expect(windowed(events, 1500, 1600)).toStrictEqual([])
  })

  it("excludes notes that are entirely before or after the viewport", () => {
    const events = [
      { id: 1, tick: 0, duration: 100 },
      { id: 2, tick: 1300, duration: 199 },
      { id: 3, tick: 1700, duration: 100 },
    ]
    expect(windowed(events, 1500, 1600)).toStrictEqual([])
  })

  it("keeps notes that overlap either edge or lie inside the viewport", () => {
    const events = [
      { id: 1, tick: 1450, duration: 100 }, // crosses the start edge
      { id: 2, tick: 1520, duration: 50 }, // inside
      { id: 3, tick: 1550, duration: 100 }, // crosses the end edge
    ]
    expect(ids(windowed(events, 1500, 1600))).toStrictEqual([1, 2, 3])
  })

  it("keeps long notes that start before the viewport and cover it", () => {
    const events = [{ id: 1, tick: 0, duration: 100_000 }]
    expect(ids(windowed(events, 50_000, 50_100))).toStrictEqual([1])
  })

  it("uses half-open boundaries", () => {
    const events = [
      { id: 1, tick: 1400, duration: 100 }, // ends exactly at start: out
      { id: 2, tick: 1400, duration: 101 }, // ends 1 tick inside: in
      { id: 3, tick: 1599, duration: 10 }, // starts on last tick: in
      { id: 4, tick: 1600, duration: 10 }, // starts exactly at end: out
    ]
    expect(ids(windowed(events, 1500, 1600))).toStrictEqual([2, 3])
  })

  it("keeps point events in [startTick, endTick)", () => {
    const events = [
      { id: 1, tick: 1499 },
      { id: 2, tick: 1500 },
      { id: 3, tick: 1599 },
      { id: 4, tick: 1600 },
    ]
    expect(ids(windowed(events, 1500, 1600))).toStrictEqual([2, 3])
  })

  it("treats zero-duration notes like point events", () => {
    const events = [
      { id: 1, tick: 1499, duration: 0 },
      { id: 2, tick: 1500, duration: 0 },
      { id: 3, tick: 1599, duration: 0 },
      { id: 4, tick: 1600, duration: 0 },
    ]
    expect(ids(windowed(events, 1500, 1600))).toStrictEqual([2, 3])
  })

  it("matches the core isEventOverlapRange predicate", () => {
    const events: WindowEvent[] = [
      { id: 1, tick: 1400, duration: 100 },
      { id: 2, tick: 1500 },
      { id: 3, tick: 1500, duration: 0 },
      { id: 4, tick: 1550, duration: -10 },
      { id: 5, tick: 1599, duration: 10 },
      { id: 6, tick: 1600, duration: 0 },
    ]
    const range = Range.create(1500, 1600)
    expect(ids(windowed(events, 1500, 1600))).toStrictEqual(
      ids(events.filter(isEventOverlapRange(range))),
    )
  })

  it("follows setRange updates", () => {
    const events = [
      { id: 1, tick: 1000, duration: 100 },
      { id: 2, tick: 1550, duration: 10 },
    ]
    const index = new EventIntervalIndex(events)
    const view = new EventView((range) => index.query(range))
    view.setRange(1000, 1100)
    expect(ids(view.getEvents())).toStrictEqual([1])
    view.setRange(1500, 1600)
    expect(ids(view.getEvents())).toStrictEqual([2])
    view.dispose()
  })

  describe("dense song retained counts", () => {
    const fixtures = [
      { count: 100_000, startTick: 900_000, endTick: 901_000 },
      { count: 10_000, startTick: 90_000, endTick: 91_000 },
    ]

    for (const { count, startTick, endTick } of fixtures) {
      it(`retains exactly 100 of ${count} notes at ${startTick}`, () => {
        const result = windowed(denseNotes(count, 10, 5), startTick, endTick)
        const endsBeforeViewport = result.filter(
          (e) => e.tick + (e.duration ?? 0) <= startTick,
        )

        expect(result).toHaveLength(100)
        expect(result[0].tick).toBe(startTick)
        expect(result[result.length - 1].tick).toBe(endTick - 10)
        // nothing that ended before the viewport leaks into rendering/hit testing
        expect(endsBeforeViewport).toStrictEqual([])
      })
    }

    it("retains the same number of notes early and late in the song", () => {
      const events = denseNotes(100_000, 10, 5)
      expect(windowed(events, 0, 1000)).toHaveLength(100)
      expect(windowed(events, 500_000, 501_000)).toHaveLength(100)
      expect(windowed(events, 900_000, 901_000)).toHaveLength(100)
    })
  })
})

interface TestEvent {
  id: number
  tick: number
}

// Like a track: immutable items in a shallow observable array, where an edit
// replaces the item, and a query that returns the stored items.
function setup(
  events: TestEvent[] = [
    { id: 1, tick: 0 },
    { id: 2, tick: 480 },
    { id: 3, tick: 5000 },
  ],
) {
  const source = observable({ events }, { events: observable.shallow })
  const view = new EventView<TestEvent>((range) =>
    source.events.filter(isEventOverlapRange(range)),
  )
  view.setRange(0, 1000)
  return { source, view }
}

const ids = (events: readonly TestEvent[]) => events.map((e) => e.id)

describe("EventView snapshot identity", () => {
  it("returns the same array for repeated reads before the first subscriber", () => {
    const { view } = setup()
    const first = view.getEvents()
    expect(ids(first)).toEqual([1, 2])
    expect(view.getEvents()).toBe(first)
    expect(view.getEvents()).toBe(first)
    view.dispose()
  })

  it("keeps the pre-subscription snapshot once subscribed", () => {
    const { view } = setup()
    const beforeSubscribe = view.getEvents()
    const unsubscribe = view.subscribe(() => {})
    expect(view.getEvents()).toBe(beforeSubscribe)
    expect(view.getEvents()).toBe(beforeSubscribe)
    unsubscribe()
    view.dispose()
  })

  it("keeps the snapshot across unsubscribe and resubscribe", () => {
    const { view } = setup()
    const unsubscribe = view.subscribe(() => {})
    const subscribed = view.getEvents()
    unsubscribe()
    expect(view.getEvents()).toBe(subscribed)
    // React Strict Mode unsubscribes and resubscribes immediately on mount
    const resubscribe = view.subscribe(() => {})
    expect(view.getEvents()).toBe(subscribed)
    resubscribe()
    view.dispose()
  })

  it("keeps a stable snapshot for a query that copies its items, given a structural comparer", () => {
    const source = observable({
      events: [
        { id: 1, tick: 0 },
        { id: 2, tick: 480 },
        { id: 3, tick: 5000 },
      ],
    })
    const view = new EventView<TestEvent>(
      (range) => toJS(source.events).filter(isEventOverlapRange(range)),
      comparer.structural,
    )
    view.setRange(0, 1000)
    const seen: number[][] = []
    const unsubscribe = view.subscribe(() => seen.push(ids(view.getEvents())))
    const before = view.getEvents()
    expect(view.getEvents()).toBe(before)

    runInAction(() => source.events.push({ id: 5, tick: 9000 }))
    expect(seen).toEqual([])
    expect(view.getEvents()).toBe(before)

    // copies are compared by value, so in-place edits are detected too
    runInAction(() => (source.events[0].tick = 10))
    expect(seen).toHaveLength(1)
    expect(view.getEvents()[0]).toEqual({ id: 1, tick: 10 })
    unsubscribe()
    view.dispose()
  })
})

describe("EventView updates", () => {
  it("applies a range change atomically and notifies after the new snapshot is readable", () => {
    const { view } = setup()
    const seen: number[][] = []
    const unsubscribe = view.subscribe(() => seen.push(ids(view.getEvents())))
    view.setRange(400, 6000)
    expect(seen).toEqual([[2, 3]])
    expect(ids(view.getEvents())).toEqual([2, 3])
    unsubscribe()
    view.dispose()
  })

  it("does nothing when the range is set to the current range", () => {
    const { view } = setup()
    const listener = vi.fn()
    const unsubscribe = view.subscribe(listener)
    const before = view.getEvents()
    view.setRange(0, 1000)
    expect(listener).not.toHaveBeenCalled()
    expect(view.getEvents()).toBe(before)
    unsubscribe()
    view.dispose()
  })

  it("notifies when an event inside the range changes", () => {
    const { source, view } = setup()
    const seen: number[][] = []
    const unsubscribe = view.subscribe(() => seen.push(ids(view.getEvents())))
    runInAction(() => source.events.push({ id: 4, tick: 600 }))
    expect(seen).toEqual([[1, 2, 4]])
    runInAction(() => (source.events[0] = { ...source.events[0], tick: 10 }))
    expect(seen).toHaveLength(2)
    expect(view.getEvents()[0]).toEqual({ id: 1, tick: 10 })
    unsubscribe()
    view.dispose()
  })

  it("keeps the snapshot and skips notification for an off-screen edit", () => {
    const { source, view } = setup()
    const listener = vi.fn()
    const unsubscribe = view.subscribe(listener)
    const before = view.getEvents()
    runInAction(() => source.events.push({ id: 5, tick: 9000 }))
    runInAction(() => (source.events[2] = { ...source.events[2], tick: 7000 }))
    expect(listener).not.toHaveBeenCalled()
    expect(view.getEvents()).toBe(before)
    unsubscribe()
    view.dispose()
  })

  it("reflects changes made while nobody was subscribed", () => {
    const { source, view } = setup()
    const before = view.getEvents()
    runInAction(() => source.events.push({ id: 4, tick: 600 }))
    const after = view.getEvents()
    expect(after).not.toBe(before)
    expect(ids(after)).toEqual([1, 2, 4])
    expect(view.getEvents()).toBe(after)
    view.dispose()
  })

  it("returns fresh data when read inside a batch that changed a dependency", () => {
    const { source, view } = setup()
    const listener = vi.fn()
    const unsubscribe = view.subscribe(listener)
    runInAction(() => {
      source.events.push({ id: 4, tick: 600 })
      expect(ids(view.getEvents())).toEqual([1, 2, 4])
    })
    // Subscribers are still told about the change once the batch ends
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
    view.dispose()
  })

  it("notifies every subscriber and stops notifying unsubscribed ones", () => {
    const { source, view } = setup()
    const a = vi.fn()
    const b = vi.fn()
    const unsubscribeA = view.subscribe(a)
    const unsubscribeB = view.subscribe(b)
    runInAction(() => source.events.push({ id: 4, tick: 600 }))
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(1)
    unsubscribeA()
    runInAction(() => source.events.push({ id: 6, tick: 700 }))
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(2)
    unsubscribeB()
    view.dispose()
  })
})

describe("EventView lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("stops observing its sources after the last subscriber leaves", async () => {
    const { source, view } = setup()
    const unsubscribe = view.subscribe(() => {})
    expect(observerCount(source, "events")).toBeGreaterThan(0)
    unsubscribe()
    // Kept for a synchronous resubscribe (Strict Mode), released right after
    expect(observerCount(source, "events")).toBeGreaterThan(0)
    await Promise.resolve()
    expect(observerCount(source, "events")).toBe(0)
  })

  it("keeps observing when a subscriber returns before the release runs", async () => {
    const { source, view } = setup()
    view.subscribe(() => {})()
    const unsubscribe = view.subscribe(() => {})
    await Promise.resolve()
    vi.runOnlyPendingTimers()
    expect(observerCount(source, "events")).toBeGreaterThan(0)
    unsubscribe()
    view.dispose()
  })

  it("does not keep observing its sources for a read that never subscribes", () => {
    const { source, view } = setup()
    view.getEvents()
    vi.runOnlyPendingTimers()
    expect(observerCount(source, "events")).toBe(0)
  })

  it("stops observing as soon as a source changes while nobody is subscribed", () => {
    const { source, view } = setup()
    view.getEvents()
    runInAction(() => source.events.push({ id: 4, tick: 600 }))
    expect(observerCount(source, "events")).toBe(0)
    expect(ids(view.getEvents())).toEqual([1, 2, 4])
  })

  it("releases reactions and listeners on dispose", () => {
    const { source, view } = setup()
    const listener = vi.fn()
    view.subscribe(listener)
    view.dispose()
    expect(observerCount(source, "events")).toBe(0)
    runInAction(() => source.events.push({ id: 4, tick: 600 }))
    view.setRange(0, 2000)
    expect(listener).not.toHaveBeenCalled()
  })
})

describe("EventView over a song track", () => {
  const newNote = (tick: number): Omit<NoteEvent, "id"> => note(tick, 10)

  function setupSong() {
    const songStore = new SongStore()
    const trackId = songStore.song.tracks[1].id
    const view = trackEventsView(songStore, trackId)
    view.setRange(0, 10000)
    return { songStore, trackId, view }
  }

  const hasNoteAt = (events: readonly TrackEvent[], tick: number) =>
    events.some((e) => e.tick === tick && "noteNumber" in e)

  it("follows song replacement and stops observing the old song", () => {
    const { songStore, view } = setupSong()
    const oldTrack = songStore.song.tracks[1]
    const listener = vi.fn()
    const unsubscribe = view.subscribe(listener)
    const before = view.getEvents()
    expect(isObserved(oldTrack)).toBe(true)

    const nextSong = emptySong()
    nextSong.tracks[1].addEvent(newNote(100))
    runInAction(() => (songStore.song = nextSong))

    expect(listener).toHaveBeenCalledTimes(1)
    expect(view.getEvents()).not.toBe(before)
    expect(hasNoteAt(view.getEvents(), 100)).toBe(true)
    expect(isObserved(oldTrack)).toBe(false)
    unsubscribe()
    view.dispose()
  })

  it("follows track edits and track removal", () => {
    const { songStore, trackId, view } = setupSong()
    const listener = vi.fn()
    const unsubscribe = view.subscribe(listener)
    songStore.song.tracks[1].addEvent(newNote(200))
    expect(listener).toHaveBeenCalledTimes(1)
    expect(hasNoteAt(view.getEvents(), 200)).toBe(true)

    songStore.song.removeTrack(trackId)
    expect(listener).toHaveBeenCalledTimes(2)
    expect(view.getEvents()).toEqual([])
    unsubscribe()
    view.dispose()
  })
})
