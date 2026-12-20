// @vitest-environment node
import { emptySong, emptyTrack, Song, TrackEvent } from "@signal-app/core"
import { isObservable } from "mobx"
import { setFlagsFromString } from "v8"
import { describe, expect, it } from "vitest"
import { runInNewContext } from "vm"
import { estimateRetainedBytes } from "./estimateRetainedBytes"
import {
  emptyHistoryStack,
  HistoryOptions,
  HistoryStack,
  pushHistoryEntry,
  redoHistoryEntry,
  undoHistoryEntry,
} from "./HistoryStack"

/**
 * Checks that the history infrastructure holds plain data only and never
 * keeps replaced Song objects (and their MobX reactions/computeds) or
 * evicted snapshots alive.
 */

setFlagsFromString("--expose-gc")
const gc = runInNewContext("gc") as () => void

type Ref<T extends object> = { deref(): T | undefined }
const WeakRefCtor = (
  globalThis as unknown as { WeakRef: new <T extends object>(t: T) => Ref<T> }
).WeakRef

const collect = async () => {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
    gc()
  }
}

type Snapshot = { song: ReturnType<Song["serialize"]>; selected: number[] }

const note = (tick: number) =>
  ({
    type: "channel",
    subtype: "note",
    tick,
    duration: 120,
    noteNumber: 60,
    velocity: 100,
  }) as Omit<TrackEvent, "id">

const createSong = () => {
  const song = emptySong()
  song.addTrack(emptyTrack(1))
  for (const track of song.tracks.slice(1)) {
    track.addEvents(Array.from({ length: 200 }, (_, i) => note(i * 120)))
  }
  return song
}

/** A minimal editor: a live song plus the history stack. */
class Editor {
  song = createSong()
  stack: HistoryStack<Snapshot> = emptyHistoryStack()
  constructor(private readonly options: HistoryOptions<Snapshot>) {}

  snapshot(): Snapshot {
    return { song: this.song.serialize(), selected: [1, 2, 3] }
  }
  edit(fn: (song: Song) => void) {
    this.stack = pushHistoryEntry(this.stack, this.snapshot(), this.options)
    fn(this.song)
  }
  undo() {
    const { stack, state } = undoHistoryEntry(
      this.stack,
      this.snapshot(),
      this.options,
    )
    this.stack = stack
    if (state) this.song = Song.deserialize(state.song)
  }
  redo() {
    const { stack, state } = redoHistoryEntry(
      this.stack,
      this.snapshot(),
      this.options,
    )
    this.stack = stack
    if (state) this.song = Song.deserialize(state.song)
  }
}

const unbounded: HistoryOptions<Snapshot> = {
  budget: { maxEntries: Infinity, maxBytes: Infinity },
  sizer: estimateRetainedBytes,
}

describe("history retention", () => {
  it("stores plain data only (no Song, Track or MobX instances)", () => {
    const editor = new Editor(unbounded)
    editor.edit((song) => song.tracks[1].addEvent(note(5)))
    editor.edit((song) => song.addTrack(emptyTrack(3)))
    editor.undo()

    const visit = (value: unknown, path: string) => {
      if (typeof value !== "object" || value === null) return
      expect(isObservable(value), path).toBe(false)
      const proto = Object.getPrototypeOf(value)
      expect(
        proto === Object.prototype || proto === Array.prototype,
        `${path} is a ${proto?.constructor?.name}`,
      ).toBe(true)
      for (const [key, child] of Object.entries(value)) {
        visit(child, `${path}.${key}`)
      }
    }
    for (const entry of [...editor.stack.undo, ...editor.stack.redo]) {
      visit(entry.state, "entry")
    }
  })

  it("does not keep replaced songs alive", async () => {
    const editor = new Editor(unbounded)
    const replaced: Ref<Song>[] = []
    for (let i = 0; i < 10; i++) {
      editor.edit((song) => song.tracks[1].addEvent(note(i)))
    }
    for (let i = 0; i < 6; i++) {
      replaced.push(new WeakRefCtor(editor.song))
      editor.undo()
    }
    for (let i = 0; i < 3; i++) {
      replaced.push(new WeakRefCtor(editor.song))
      editor.redo()
    }
    replaced.push(new WeakRefCtor(editor.song))
    editor.edit((song) => song.tracks[1].addEvent(note(99)))
    // the live song is still referenced
    const live = new WeakRefCtor(editor.song)

    await collect()
    expect(replaced.filter((ref) => ref.deref() !== undefined)).toHaveLength(1)
    expect(replaced[replaced.length - 1].deref()).toBe(editor.song)
    expect(live.deref()).toBe(editor.song)
    expect(editor.stack.undo.length).toBeGreaterThan(0)
  })

  it("releases event versions once their snapshots are evicted", async () => {
    const editor = new Editor({
      ...unbounded,
      budget: { maxEntries: 3, maxBytes: Infinity },
    })
    // delete an event: afterwards only the history references it
    const track = editor.song.tracks[1]
    const deleted = new WeakRefCtor(track.events[10] as TrackEvent)
    editor.edit(() => track.removeEvent(track.events[10].id))
    await collect()
    expect(deleted.deref()).toBeDefined()

    // three more edits evict the snapshot that still had the event
    for (let i = 0; i < 3; i++) {
      editor.edit((song) => song.tracks[1].addEvent(note(i)))
    }
    await collect()
    expect(deleted.deref()).toBeUndefined()
  })
})
