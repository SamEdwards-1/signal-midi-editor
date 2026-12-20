import { NoteEvent } from "@signal-app/core"
import { afterEach, describe, expect, it, vi } from "vitest"
import { KeyTransform } from "../entities/transform/KeyTransform"
import { NoteCoordTransform } from "../entities/transform/NoteCoordTransform"
import { TickTransform } from "../entities/transform/TickTransform"
import { PianoNoteItem, PianoNoteItemCache } from "./PianoNoteItemCache"

const createTransform = (pixelsPerTick = 0.1, pixelsPerKey = 10) =>
  new NoteCoordTransform(
    new TickTransform(pixelsPerTick),
    new KeyTransform(pixelsPerKey, 127),
  )

const createNote = (id: number, patch: Partial<NoteEvent> = {}): NoteEvent => ({
  id,
  type: "channel",
  subtype: "note",
  tick: id * 120,
  duration: 100,
  noteNumber: 40 + (id % 40),
  velocity: 100,
  ...patch,
})

// The derivation useNotes did before caching was introduced
const reference = (
  notes: readonly NoteEvent[],
  transform: NoteCoordTransform,
  isRhythmTrack: boolean,
  selectedNoteIds: readonly number[],
): PianoNoteItem[] =>
  notes.map((e) => ({
    ...(isRhythmTrack ? transform.getDrumRect(e) : transform.getRect(e)),
    id: e.id,
    velocity: e.velocity,
    noteNumber: e.noteNumber,
    isSelected: selectedNoteIds.includes(e.id),
  }))

// Deterministic PRNG so failures are reproducible
const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = seed
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

describe("PianoNoteItemCache", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("derives the same items as the uncached derivation", () => {
    const notes = [createNote(0), createNote(1), createNote(2, { tick: 0 })]
    const transform = createTransform()
    const cache = new PianoNoteItemCache()

    expect(cache.derive(notes, transform, false, new Set([1]))).toEqual(
      reference(notes, transform, false, [1]),
    )
    expect(cache.derive(notes, transform, true, new Set([0, 2]))).toEqual(
      reference(notes, transform, true, [0, 2]),
    )
  })

  it("returns the previous array when nothing changed", () => {
    const transform = createTransform()
    const selection = new Set([1])
    const cache = new PianoNoteItemCache()
    const notes = [createNote(0), createNote(1)]

    const first = cache.derive(notes, transform, false, selection)
    // A cloned snapshot with the same content
    const clone = notes.map((n) => ({ ...n }))
    expect(cache.derive(clone, transform, false, selection)).toBe(first)
    // An equal but new selection Set
    expect(cache.derive(clone, transform, false, new Set([1]))).toBe(first)
  })

  it("returns a new array of the same items when only the order changes", () => {
    const transform = createTransform()
    const cache = new PianoNoteItemCache()
    const notes = [createNote(0), createNote(1), createNote(2)]

    const first = cache.derive(notes, transform, false, new Set())
    const reversed = cache.derive(
      [...notes].reverse(),
      transform,
      false,
      new Set(),
    )
    expect(reversed).not.toBe(first)
    expect(reversed).toEqual([...first].reverse())
    expect(reversed[0]).toBe(first[2])
  })

  it("re-wraps selection and velocity changes without recomputing geometry", () => {
    const transform = createTransform()
    const getRect = vi.spyOn(transform, "getRect")
    const cache = new PianoNoteItemCache()
    const notes = [createNote(0), createNote(1), createNote(2)]
    const first = cache.derive(notes, transform, false, new Set())
    expect(getRect).toHaveBeenCalledTimes(3)

    const selected = cache.derive(notes, transform, false, new Set([1]))
    expect(selected[0]).toBe(first[0])
    expect(selected[1]).toEqual({ ...first[1], isSelected: true })
    expect(selected[2]).toBe(first[2])

    const louder = notes.map((n) => (n.id === 2 ? { ...n, velocity: 7 } : n))
    const result = cache.derive(louder, transform, false, new Set([1]))
    expect(result[1]).toBe(selected[1])
    expect(result[2]).toEqual({ ...first[2], velocity: 7 })
    expect(getRect).toHaveBeenCalledTimes(3)
  })

  it("recomputes geometry for tick, duration and noteNumber changes", () => {
    const transform = createTransform()
    const cache = new PianoNoteItemCache()
    let notes = [createNote(0), createNote(1)]
    const first = cache.derive(notes, transform, false, new Set())

    for (const patch of [
      { tick: 999 },
      { duration: 1234 },
      { noteNumber: 100 },
    ]) {
      notes = notes.map((n) => (n.id === 1 ? { ...n, ...patch } : n))
      const result = cache.derive(notes, transform, false, new Set())
      expect(result[0]).toBe(first[0])
      expect(result[1]).toEqual(reference(notes, transform, false, [])[1])
    }
  })

  it("recomputes every item when the transform or drum mode changes", () => {
    const cache = new PianoNoteItemCache()
    const notes = [createNote(0), createNote(1)]
    const transform = createTransform()
    const first = cache.derive(notes, transform, false, new Set())

    const zoomed = createTransform(0.5, 20)
    const zoomedItems = cache.derive(notes, zoomed, false, new Set())
    expect(zoomedItems).toEqual(reference(notes, zoomed, false, []))
    expect(zoomedItems.some((item, i) => item === first[i])).toBe(false)

    const drum = cache.derive(notes, zoomed, true, new Set())
    expect(drum).toEqual(reference(notes, zoomed, true, []))

    expect(cache.derive(notes, zoomed, false, new Set())).toEqual(zoomedItems)
  })

  it("handles duplicate IDs", () => {
    const transform = createTransform()
    const cache = new PianoNoteItemCache()
    const notes = [createNote(1), createNote(1, { tick: 5000, velocity: 3 })]

    expect(cache.derive(notes, transform, false, new Set([1]))).toEqual(
      reference(notes, transform, false, [1]),
    )
    expect(cache.derive(notes, transform, false, new Set())).toEqual(
      reference(notes, transform, false, []),
    )
  })

  it("only keeps entries for the notes of the latest derivation", () => {
    const transform = createTransform()
    const cache = new PianoNoteItemCache()
    const notes = Array.from({ length: 100 }, (_, i) => createNote(i))
    cache.derive(notes, transform, false, new Set())
    expect(cache.size).toBe(100)
    cache.derive(notes.slice(90), transform, false, new Set())
    expect(cache.size).toBe(10)
    cache.derive([], transform, false, new Set())
    expect(cache.size).toBe(0)
  })

  it("matches the uncached derivation over random edits", () => {
    const random = mulberry32(634)
    const int = (n: number) => Math.floor(random() * n)
    const cache = new PianoNoteItemCache()
    let nextId = 50
    let notes = Array.from({ length: nextId }, (_, i) => createNote(i))
    let transform = createTransform()
    let isRhythmTrack = false
    let selectedNoteIds: number[] = []
    let prev: PianoNoteItem[] = []
    let prevInputs = new Map<number, string>()
    let prevTransform = transform
    let prevIsRhythmTrack = isRhythmTrack

    for (let step = 0; step < 1000; step++) {
      // Like EventView, every snapshot has fresh event objects
      notes = notes.map((n) => ({ ...n }))
      const target = notes.length > 0 ? int(notes.length) : -1

      switch (int(11)) {
        case 0:
          if (target >= 0) notes[target].tick = int(100_000)
          break
        case 1:
          if (target >= 0) notes[target].duration = 1 + int(2000)
          break
        case 2:
          if (target >= 0) notes[target].noteNumber = int(128)
          break
        case 3:
          if (target >= 0) notes[target].velocity = int(128)
          break
        case 4:
          selectedNoteIds = notes.filter(() => random() < 0.3).map((n) => n.id)
          break
        case 5:
          notes.push(createNote(nextId++))
          break
        case 6:
          if (target >= 0) notes.splice(target, 1)
          break
        case 7:
          if (random() < 0.3) {
            transform = createTransform(0.05 + random(), 5 + int(20))
          }
          break
        case 8:
          if (random() < 0.3) isRhythmTrack = !isRhythmTrack
          break
        case 9:
          // pan: drop some notes from one side, add some on the other
          notes = notes.slice(int(5))
          for (let i = int(5); i > 0; i--) notes.push(createNote(nextId++))
          break
        case 10: {
          // reorder
          const other = int(notes.length)
          if (target >= 0) {
            ;[notes[target], notes[other]] = [notes[other], notes[target]]
          }
          break
        }
      }

      const items = cache.derive(
        notes,
        transform,
        isRhythmTrack,
        new Set(selectedNoteIds),
      )
      expect(items).toEqual(
        reference(notes, transform, isRhythmTrack, selectedNoteIds),
      )

      // Unchanged notes keep their item objects
      const inputs = new Map(
        notes.map((n) => [
          n.id,
          [
            n.tick,
            n.duration,
            n.noteNumber,
            n.velocity,
            selectedNoteIds.includes(n.id),
          ].join(),
        ]),
      )
      if (transform === prevTransform && isRhythmTrack === prevIsRhythmTrack) {
        const prevById = new Map(prev.map((item) => [item.id, item]))
        const notReused = items.filter(
          (item) =>
            prevInputs.get(item.id) === inputs.get(item.id) &&
            item !== prevById.get(item.id),
        )
        expect(notReused).toEqual([])
      }
      prev = items
      prevInputs = inputs
      prevTransform = transform
      prevIsRhythmTrack = isRhythmTrack
    }
  })
})
