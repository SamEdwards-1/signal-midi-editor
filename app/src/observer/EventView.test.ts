import {
  emptyTrack,
  NoteEvent,
  Range,
  Song,
  Track,
  TrackId,
} from "@signal-app/core"
import { configure, getObserverTree, observable } from "mobx"
import { describe, expect, it, vi } from "vitest"
import { SongStore } from "../stores/SongStore"
import { EventView } from "./EventView"
import {
  queryNotesInTracks,
  queryTrackEvents,
  queryTrackNotes,
  trackEventSnapshot,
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

const isObserved = (track: Track) =>
  (getObserverTree(trackEventSnapshot(track)).observers?.length ?? 0) > 0

const trackView = (songStore: SongStore, trackId: TrackId) =>
  new EventView<NoteEvent>((range) => {
    const track = songStore.song.getTrack(trackId)
    return track === undefined ? [] : queryTrackNotes(track, range)
  })

describe("EventView", () => {
  it("returns nothing until a range is set, then the queried slice", () => {
    const query = vi.fn((range: Range) => [{ tick: range[0] }])
    const view = new EventView(query)
    expect(view.getEvents()).toStrictEqual([])
    expect(query).not.toHaveBeenCalled()
    view.setRange(100, 200)
    expect(view.getEvents()).toStrictEqual([{ tick: 100 }])
    expect(query).toHaveBeenLastCalledWith([100, 200])
  })

  it("notifies on range changes and stops after dispose", () => {
    const songStore = new SongStore()
    songStore.song = createSong([[{ tick: 0, duration: 480 }]])
    const track = songStore.song.tracks[1]
    const view = trackView(songStore, track.id)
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
    const view = trackView(songStore, track.id)
    const unsubscribe = view.subscribe(() => {})
    view.setRange(0, 100)
    const snapshot = trackEventSnapshot(track).get()
    for (let start = 0; start < 10_000; start += 100) {
      view.setRange(start, start + 100)
      expect(view.getEvents()).toHaveLength(10)
    }
    expect(trackEventSnapshot(track).get()).toBe(snapshot)
    unsubscribe()
  })

  it("per-track view: no stale events after removal or song replacement", () => {
    const songStore = new SongStore()
    songStore.song = createSong([
      [{ tick: 0, duration: 480 }],
      [{ tick: 0, duration: 960 }],
    ])
    const [, first] = songStore.song.tracks
    const view = trackView(songStore, first.id)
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
  })

  it("arrange view: rows follow reorder/removal and skip offscreen rows", () => {
    const songStore = new SongStore()
    songStore.song = createSong([
      [{ tick: 0, duration: 100 }],
      [{ tick: 0, duration: 200 }],
      [{ tick: 0, duration: 300 }],
    ])
    const rows = observable.box<Range | null>(null)
    const view = new EventView((range) =>
      queryNotesInTracks(songStore.song.tracks, range, rows.get()),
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
  })
})
