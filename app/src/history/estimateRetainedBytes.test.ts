import { emptySong, emptyTrack, Song, TrackEvent } from "@signal-app/core"
import { describe, expect, it } from "vitest"
import {
  ARRAY_HEADER_BYTES,
  estimateRetainedBytes,
  OBJECT_HEADER_BYTES,
  SLOT_BYTES,
} from "./estimateRetainedBytes"

const objectBytes = (keys: number) => OBJECT_HEADER_BYTES + keys * SLOT_BYTES
const arrayBytes = (length: number) => ARRAY_HEADER_BYTES + length * SLOT_BYTES

describe("estimateRetainedBytes", () => {
  const e1 = { id: 1, tick: 0 }
  const e2 = { id: 2, tick: 10 }
  const e3 = { id: 3, tick: 20 }

  it("returns the deep size without a neighbour", () => {
    expect(estimateRetainedBytes({ list: [e1, e2] }, undefined)).toBe(
      objectBytes(1) + arrayBytes(2) + 2 * objectBytes(2),
    )
  })

  it("charges only fresh containers when all leaves are shared", () => {
    const a = { list: [e1, e2, e3] }
    const b = { list: [e1, e2, e3] }
    expect(estimateRetainedBytes(a, b)).toBe(objectBytes(1) + arrayBytes(3))
  })

  it("charges replaced and removed objects", () => {
    const e2b = { ...e2, tick: 11 }
    const a = { list: [e1, e2, e3] }
    // e2 replaced
    expect(estimateRetainedBytes(a, { list: [e1, e2b, e3] })).toBe(
      objectBytes(1) + arrayBytes(3) + objectBytes(2),
    )
    // e3 removed
    expect(estimateRetainedBytes(a, { list: [e1, e2] })).toBe(
      objectBytes(1) + arrayBytes(3) + objectBytes(2),
    )
    // e0 inserted at the front (nothing exclusive to `a`)
    const e0 = { id: 0, tick: -1 }
    expect(estimateRetainedBytes(a, { list: [e0, e1, e2, e3] })).toBe(
      objectBytes(1) + arrayBytes(3),
    )
  })

  it("does not charge objects that only moved", () => {
    const a = { list: [e1, e2, e3] }
    expect(estimateRetainedBytes(a, { list: [e3, e1, e2] })).toBe(
      objectBytes(1) + arrayBytes(3),
    )
  })

  it("pairs containers by id so reordered tracks are compared to the right neighbour", () => {
    const trackA = (events: object[], id: number) => ({
      id,
      events: [...events],
    })
    const a = [trackA([e1], 1), trackA([e2, e3], 2)]
    const b = [trackA([e2, e3], 2), trackA([e1], 1)]
    expect(estimateRetainedBytes(a, b)).toBe(
      arrayBytes(2) + 2 * objectBytes(2) + arrayBytes(1) + arrayBytes(2),
    )
  })

  it("charges an object referenced twice only once", () => {
    const gone = { id: 9, tick: 0 }
    const a = { array: [gone], lookup: [gone] }
    const b = { array: [], lookup: [] }
    expect(estimateRetainedBytes(a, b)).toBe(
      objectBytes(2) + 2 * arrayBytes(1) + objectBytes(2),
    )
  })

  describe("song snapshots", () => {
    const createSong = (notesPerTrack: number) => {
      const song = emptySong()
      song.addTrack(emptyTrack(1))
      for (const track of song.tracks.filter((t) => !t.isConductorTrack)) {
        track.addEvents(
          Array.from({ length: notesPerTrack }, (_, i) => ({
            type: "channel",
            subtype: "note",
            tick: i * 120,
            duration: 100,
            noteNumber: 60,
            velocity: 100,
          })) as Omit<TrackEvent, "id">[],
        )
      }
      return song
    }
    const eventCount = (song: Song) =>
      song.tracks.reduce((n, t) => n + t.events.length, 0)

    it("shares event objects between the live song and its snapshots", () => {
      const song = createSong(100)
      const snapshot = song.serialize()
      const restored = Song.deserialize(snapshot)
      expect(restored.tracks[1].events[0]).toBe(song.tracks[1].events[0])
    })

    it("charges a small edit roughly the snapshot's reference arrays, not the whole song", () => {
      const song = createSong(1000)
      const before = song.serialize()
      const track = song.tracks[1]
      track.updateEvent(track.events[500].id, { velocity: 1 })
      const after = song.serialize()

      const smallEdit = estimateRetainedBytes(before, after)
      const deepSize = estimateRetainedBytes(before, undefined)
      // two reference arrays (array + lookupMap) per event, plus one event
      const references = 2 * eventCount(song) * SLOT_BYTES
      expect(smallEdit).toBeGreaterThan(references)
      expect(smallEdit).toBeLessThan(references * 1.1)
      expect(smallEdit).toBeLessThan(deepSize / 5)
    })

    it("charges a bulk edit for every replaced event", () => {
      const song = createSong(1000)
      const before = song.serialize()
      const track = song.tracks[1]
      track.updateEvents(
        track.events.map((e) => ({ id: e.id, tick: e.tick + 1 })),
      )
      const after = song.serialize()

      const bulkEdit = estimateRetainedBytes(before, after)
      const smallEditBaseline = 2 * eventCount(song) * SLOT_BYTES
      expect(bulkEdit).toBeGreaterThan(
        smallEditBaseline + track.events.length * OBJECT_HEADER_BYTES,
      )
    })
  })
})
