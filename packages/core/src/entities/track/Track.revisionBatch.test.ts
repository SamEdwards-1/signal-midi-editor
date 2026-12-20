import { configure, observe } from "mobx"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { OrderedArray } from "../../data/OrdererdArray/OrderedArray"
import { emptySong } from "../song/SongFactory"
import { Track } from "./Track"
import { NoteEvent } from "./TrackEvent"

// Revision tracking (#635) over the batched OrderedArray / Track mutations
// (#636): every path that changes the array counts as a mutation, every
// outermost Track batch stamps exactly one revision, and no-ops stamp none.

// Same setting as the app (app/src/index.tsx)
configure({ enforceActions: "never" })

type Item = { id: number; key: number; value: number }

const createArray = (count: number) => {
  const items: Item[] = Array.from({ length: count }, (_, i) => ({
    id: i,
    key: i * 10,
    value: 0,
  }))
  let nextId = count
  return new OrderedArray<Item>(
    items,
    (item) => item.key,
    false,
    () => nextId++,
  )
}

const note = (tick: number, velocity = 100): Omit<NoteEvent, "id"> => ({
  type: "channel",
  subtype: "note",
  tick,
  duration: 5,
  noteNumber: 60,
  velocity,
})

const countRevisions = (track: Track) => {
  let count = 0
  const dispose = observe(track, "revision", () => count++)
  return { count: () => count, dispose }
}

describe("OrderedArray.mutationCount with batch operations", () => {
  const expectCount = (
    array: OrderedArray<Item>,
    mutate: () => unknown,
    delta: number,
  ) => {
    const before = array.mutationCount
    mutate()
    expect(array.mutationCount - before).toBe(delta)
  }

  it("counts each changing operation once, whichever internal path it takes", () => {
    const array = createArray(4000)
    const ids = array.getArray().map((e) => e.id)

    // in-place replacement: few key-preserving updates
    expectCount(array, () => array.update(ids[0], { value: 1 }), 1)
    expectCount(
      array,
      () => array.updateMany(ids.slice(0, 3).map((id) => ({ id, value: 2 }))),
      1,
    )
    // in-place replacement: a large but sparse key-preserving batch
    expectCount(
      array,
      () =>
        array.updateMany(
          ids.filter((_, i) => i % 100 === 0).map((id) => ({ id, value: 3 })),
        ),
      1,
    )
    // rebuilt segments: a dense key-preserving batch
    expectCount(
      array,
      () =>
        array.updateMany(
          ids.filter((_, i) => i % 2 === 0).map((id) => ({ id, value: 4 })),
        ),
      1,
    )
    // rebuilt segments: moving updates
    expectCount(
      array,
      () =>
        array.updateMany(
          ids.slice(0, 50).map((id) => ({ id, key: 100_000 + id })),
        ),
      1,
    )
    expectCount(array, () => array.update(ids[60], { key: -1 }), 1)

    // insertions
    expectCount(array, () => array.add({ id: -1, key: 5, value: 0 }), 1)
    expectCount(array, () => array.create({ key: 6, value: 0 }), 1)
    expectCount(array, () => array.addMany([{ id: -2, key: 7, value: 0 }]), 1)
    expectCount(
      array,
      () =>
        array.createMany(
          Array.from({ length: 100 }, (_, i) => ({ key: i * 3, value: 0 })),
        ),
      1,
    )

    // removals (small batch on the live array, large batch on a snapshot)
    expectCount(array, () => array.remove(ids[1]), 1)
    expectCount(array, () => array.removeMany(ids.slice(100, 110)), 1)
    expectCount(array, () => array.removeMany(ids.slice(200, 1200)), 1)
  })

  it("does not count operations that change nothing", () => {
    const array = createArray(100)
    const removed = array.getArray()[0].id
    array.remove(removed)

    expectCount(array, () => array.update(123_456, { value: 1 }), 0)
    expectCount(array, () => array.updateMany([]), 0)
    expectCount(
      array,
      () => array.updateMany([{ id: removed, value: 1 }, { id: 98_765 }]),
      0,
    )
    expectCount(array, () => array.addMany([]), 0)
    expectCount(array, () => array.createMany([]), 0)
    expectCount(array, () => array.remove(removed), 0)
    expectCount(array, () => array.removeMany([]), 0)
    expectCount(array, () => array.removeMany([removed, 123_456]), 0)
  })
})

describe("Track revision with batch mutations", () => {
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => {
    warn.mockRestore()
  })

  const createTrack = (count: number) => {
    const track = new Track()
    track.channel = 0
    track.addEvents(Array.from({ length: count }, (_, i) => note(i * 10)))
    return track
  }
  const noteIds = (track: Track) =>
    track.events.filter((e) => "noteNumber" in e).map((e) => e.id)

  it("stamps exactly one revision per batch, whichever internal path it takes", () => {
    const track = createTrack(4000)
    const ids = noteIds(track)
    const revisions = countRevisions(track)
    const expectOneStamp = (mutate: () => unknown) => {
      const before = revisions.count()
      const revision = track.revision
      mutate()
      expect(revisions.count() - before).toBe(1)
      expect(track.revision).toBeGreaterThan(revision)
    }

    // in-place replacement (few or sparse key-preserving updates)
    expectOneStamp(() =>
      track.updateEvents(ids.slice(0, 3).map((id) => ({ id, velocity: 1 }))),
    )
    expectOneStamp(() =>
      track.updateEvents(
        ids.filter((_, i) => i % 100 === 0).map((id) => ({ id, velocity: 2 })),
      ),
    )
    // rebuilt segments (dense or moving updates)
    expectOneStamp(() =>
      track.updateEvents(
        ids.filter((_, i) => i % 2 === 0).map((id) => ({ id, velocity: 3 })),
      ),
    )
    expectOneStamp(() =>
      track.updateEvents(
        ids.slice(0, 500).map((id, i) => ({ id, tick: 100_000 + i })),
      ),
    )
    // repeated ids in one batch are merged into one write
    expectOneStamp(() =>
      track.updateEvents([
        { id: ids[700], velocity: 10 },
        { id: ids[700], velocity: 11 },
      ]),
    )
    // batch removal and insertion
    expectOneStamp(() => track.removeEvents(ids.slice(1000, 2000)))
    expectOneStamp(() =>
      track.addEvents(Array.from({ length: 500 }, (_, i) => note(i * 7))),
    )
    revisions.dispose()
  })

  it("stamps no revision for batches that change nothing", () => {
    const track = createTrack(100)
    const ids = noteIds(track)
    track.removeEvent(ids[0])
    const revisions = countRevisions(track)
    const revision = track.revision

    track.updateEvents([])
    // every update is a no-op or targets an unknown id
    track.updateEvents([
      ...ids.slice(1, 50).map((id) => ({ id, velocity: 100 })),
      { id: ids[0], velocity: 1 },
      { id: 123_456, velocity: 1 },
      { velocity: 1 }, // no id
    ])
    track.removeEvents([])
    track.removeEvents([ids[0], 123_456])
    track.addEvents([])

    expect(revisions.count()).toBe(0)
    expect(track.revision).toBe(revision)
    revisions.dispose()
  })

  it("does not stamp when a conductor track drops every channel event", () => {
    const conductor = new Track()
    const revision = conductor.revision
    conductor.addEvents([note(0), note(10)])
    expect(conductor.events).toHaveLength(0)
    expect(conductor.revision).toBe(revision)
  })

  it("stamps once when a batch adds events before an invalid one throws", () => {
    const track = createTrack(10)
    const revisions = countRevisions(track)
    expect(() =>
      track.addEvents([
        note(1000),
        note(1010),
        { ...note(1020), tick: Number.NaN },
        note(1030),
      ]),
    ).toThrow()
    expect(track.events.filter((e) => e.tick >= 1000)).toHaveLength(2)
    expect(revisions.count()).toBe(1)
    revisions.dispose()
  })

  it("keeps a song saved through no-op batches and dirties it with real ones", () => {
    const song = emptySong()
    const track = song.tracks[1]
    const added = track.addEvents(
      Array.from({ length: 100 }, (_, i) => note(i * 10)),
    )
    song.isSaved = true

    track.updateEvents(added.map((e) => ({ id: e.id, velocity: e.velocity })))
    track.removeEvents([123_456])
    track.addEvents([])
    expect(song.isSaved).toBe(true)

    track.updateEvents(added.map((e) => ({ id: e.id, velocity: 1 })))
    expect(song.isSaved).toBe(false)

    song.isSaved = true
    track.removeEvents(added.slice(0, 50).map((e) => e.id))
    expect(song.isSaved).toBe(false)
  })
})
