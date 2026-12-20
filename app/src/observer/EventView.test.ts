import { emptySong, NoteEvent, TrackEvent } from "@signal-app/core"
import { getObserverTree, observable, runInAction, toJS } from "mobx"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SongStore } from "../stores/SongStore"
import { EventView } from "./EventView"

interface TestEvent {
  id: number
  tick: number
}

const observerCount = (thing: object, property?: string) =>
  getObserverTree(thing, property).observers?.length ?? 0

// Mirrors the production loaders, which clone the track events with toJS on
// every evaluation, so every recomputation allocates new event objects.
function setup(
  events: TestEvent[] = [
    { id: 1, tick: 0 },
    { id: 2, tick: 480 },
    { id: 3, tick: 5000 },
  ],
) {
  const source = observable({ events })
  const view = new EventView<TestEvent>(() => toJS(source.events))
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
    runInAction(() => (source.events[0].tick = 10))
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
    runInAction(() => (source.events[2].tick = 7000))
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
  const note = (tick: number): Omit<NoteEvent, "id"> => ({
    type: "channel",
    subtype: "note",
    tick,
    duration: 10,
    noteNumber: 60,
    velocity: 100,
  })

  function setupSong() {
    const songStore = new SongStore()
    const trackId = songStore.song.tracks[1].id
    const view = new EventView<TrackEvent>(
      () => toJS(songStore.song.getTrack(trackId)?.events) ?? [],
    )
    view.setRange(0, 10000)
    return { songStore, trackId, view }
  }

  const hasNoteAt = (events: readonly TrackEvent[], tick: number) =>
    events.some((e) => e.tick === tick && "noteNumber" in e)

  it("follows song replacement and stops observing the old song", () => {
    const { songStore, view } = setupSong()
    const oldTrack = songStore.song.tracks[1]
    // Song itself keeps a reaction on its tracks' events (for isSaved)
    const songObservers = observerCount(oldTrack, "events")
    const listener = vi.fn()
    const unsubscribe = view.subscribe(listener)
    const before = view.getEvents()
    expect(observerCount(oldTrack, "events")).toBe(songObservers + 1)

    const nextSong = emptySong()
    nextSong.tracks[1].addEvent(note(100))
    runInAction(() => (songStore.song = nextSong))

    expect(listener).toHaveBeenCalledTimes(1)
    expect(view.getEvents()).not.toBe(before)
    expect(hasNoteAt(view.getEvents(), 100)).toBe(true)
    expect(observerCount(oldTrack, "events")).toBe(songObservers)
    unsubscribe()
    view.dispose()
  })

  it("follows track edits and track removal", () => {
    const { songStore, trackId, view } = setupSong()
    const listener = vi.fn()
    const unsubscribe = view.subscribe(listener)
    songStore.song.tracks[1].addEvent(note(200))
    expect(listener).toHaveBeenCalledTimes(1)
    expect(hasNoteAt(view.getEvents(), 200)).toBe(true)

    songStore.song.removeTrack(trackId)
    expect(listener).toHaveBeenCalledTimes(2)
    expect(view.getEvents()).toEqual([])
    unsubscribe()
    view.dispose()
  })
})
