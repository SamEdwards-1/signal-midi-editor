// @vitest-environment node
/**
 * Undo/redo history benchmark (not part of the regular test run).
 *
 *   HISTORY_BENCH=1 npx vitest run src/history/history.bench.test.ts
 *
 * Optional: HISTORY_BENCH_RUNS (default 3), HISTORY_BENCH_NOTES (notes per
 * track, default 6000), HISTORY_BENCH_EDITS (default 400).
 *
 * Replays the same deterministic edit sequence on a dense generated song
 * against
 * - "legacy": the unbounded undo/redo arrays from before #637 (copied
 *   verbatim from the old useHistory atoms), and
 * - "bounded": the new HistoryStack with HISTORY_BUDGET,
 * and reports push/undo/redo latency percentiles, retained history heap
 * (measured after forced GC, by clearing the history) and the estimated
 * retained bytes. Snapshots use the real Song serialization; restoring uses
 * Song.deserialize as useHistory does. React/MobX UI reactions are not part
 * of this measurement.
 */
import { emptySong, emptyTrack, Song, TrackEvent } from "@signal-app/core"
import { atom, createStore } from "jotai"
import { configure } from "mobx"
import { setFlagsFromString } from "v8"
import { describe, it } from "vitest"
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
import { HISTORY_BUDGET } from "./historyBudget"

const RUNS = Number(process.env.HISTORY_BENCH_RUNS ?? 3)
const NOTES_PER_TRACK = Number(process.env.HISTORY_BENCH_NOTES ?? 6000)
const EDITS = Number(process.env.HISTORY_BENCH_EDITS ?? 400)
const TRACKS = 16
const CC_PER_TRACK = 500

configure({ enforceActions: "never" })

// --- fixture -----------------------------------------------------------

/** Deterministic PRNG (mulberry32). */
const createRandom = (seed: number) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const createDenseSong = () => {
  const random = createRandom(637)
  const song = emptySong()
  for (let i = 1; i < TRACKS; i++) {
    song.addTrack(emptyTrack(i))
  }
  for (const track of song.tracks.filter((t) => !t.isConductorTrack)) {
    const events: Omit<TrackEvent, "id">[] = []
    for (let i = 0; i < NOTES_PER_TRACK; i++) {
      events.push({
        type: "channel",
        subtype: "note",
        tick: i * 60 + Math.floor(random() * 30),
        duration: 30 + Math.floor(random() * 200),
        noteNumber: 36 + Math.floor(random() * 48),
        velocity: 40 + Math.floor(random() * 87),
      } as Omit<TrackEvent, "id">)
    }
    for (let i = 0; i < CC_PER_TRACK; i++) {
      events.push({
        type: "channel",
        subtype: "controller",
        controllerType: 1,
        value: Math.floor(random() * 128),
        tick: i * 720,
      } as Omit<TrackEvent, "id">)
    }
    track.addEvents(events)
  }
  song.isSaved = true
  return song
}

// --- editor model ------------------------------------------------------

type Snapshot = {
  song: ReturnType<Song["serialize"]>
  pianoRollStore: {
    selection: object | null
    selectedNoteIds: number[]
    selectedTrackId: number
  }
  controlStore: {
    controlModes: object[]
    selection: null
    selectedEventIds: []
  }
  arrangeViewStore: { selection: null }
}

interface HistoryImpl {
  readonly name: string
  push(state: Snapshot): void
  undo(current: Snapshot): Snapshot | undefined
  redo(current: Snapshot): Snapshot | undefined
  canUndo(): boolean
  canRedo(): boolean
  clear(): void
  count(): number
  stats(): { entries: number; estimatedBytes: number; evicted: number }
}

/** Verbatim copy of the atoms in useHistory.tsx before #637. */
const createLegacyHistory = (): HistoryImpl => {
  const store = createStore()
  const undoHistoryAtom = atom<readonly Snapshot[]>([])
  const redoHistoryAtom = atom<readonly Snapshot[]>([])
  const pushHistoryAtom = atom(null, (_get, set, state: Snapshot) => {
    set(undoHistoryAtom, (prev) => [...prev, state])
    set(redoHistoryAtom, [])
  })
  const undoAtom = atom(null, (get, set, currentState: Snapshot) => {
    const undoHistory = [...get(undoHistoryAtom)]
    const state = undoHistory.pop()
    if (state) {
      set(undoHistoryAtom, undoHistory)
      set(redoHistoryAtom, (prev) => [...prev, currentState])
    }
    return state
  })
  const redoAtom = atom(null, (get, set, currentState: Snapshot) => {
    const redoHistory = [...get(redoHistoryAtom)]
    const state = redoHistory.pop()
    if (state) {
      set(redoHistoryAtom, redoHistory)
      set(undoHistoryAtom, (prev) => [...prev, currentState])
    }
    return state
  })
  const clearHistoryAtom = atom(null, (_get, set) => {
    set(undoHistoryAtom, [])
    set(redoHistoryAtom, [])
  })
  return {
    name: "legacy (unbounded)",
    push: (state) => store.set(pushHistoryAtom, state),
    undo: (current) => store.set(undoAtom, current),
    redo: (current) => store.set(redoAtom, current),
    canUndo: () => store.get(undoHistoryAtom).length > 0,
    canRedo: () => store.get(redoHistoryAtom).length > 0,
    clear: () => store.set(clearHistoryAtom),
    count: () =>
      store.get(undoHistoryAtom).length + store.get(redoHistoryAtom).length,
    stats: () => {
      // Same accounting as HistoryStack, applied after the fact.
      const undo = store.get(undoHistoryAtom)
      const redo = store.get(redoHistoryAtom)
      let bytes = 0
      undo.forEach((s, i) => {
        bytes += estimateRetainedBytes(s, undo[i + 1] ?? undo[i - 1])
      })
      redo.forEach((s, i) => {
        bytes += estimateRetainedBytes(s, redo[i + 1] ?? undo[undo.length - 1])
      })
      return {
        entries: undo.length + redo.length,
        estimatedBytes: bytes,
        evicted: 0,
      }
    },
  }
}

/** Same wiring as the atoms in useHistory.tsx after #637. */
const createBoundedHistory = (): HistoryImpl => {
  const store = createStore()
  const options: HistoryOptions<Snapshot> = {
    budget: HISTORY_BUDGET,
    sizer: estimateRetainedBytes,
  }
  const historyAtom = atom<HistoryStack<Snapshot>>(
    emptyHistoryStack<Snapshot>(),
  )
  return {
    name: `bounded (${HISTORY_BUDGET.maxEntries} entries / ${HISTORY_BUDGET.maxBytes / 2 ** 20} MiB)`,
    push: (state) =>
      store.set(
        historyAtom,
        pushHistoryEntry(store.get(historyAtom), state, options),
      ),
    undo: (current) => {
      const { stack, state } = undoHistoryEntry(
        store.get(historyAtom),
        current,
        options,
      )
      store.set(historyAtom, stack)
      return state
    },
    redo: (current) => {
      const { stack, state } = redoHistoryEntry(
        store.get(historyAtom),
        current,
        options,
      )
      store.set(historyAtom, stack)
      return state
    },
    canUndo: () => store.get(historyAtom).undo.length > 0,
    canRedo: () => store.get(historyAtom).redo.length > 0,
    clear: () => store.set(historyAtom, emptyHistoryStack<Snapshot>()),
    count: () => {
      const { undo, redo } = store.get(historyAtom)
      return undo.length + redo.length
    },
    stats: () => {
      const { undo, redo, bytes, evicted } = store.get(historyAtom)
      return {
        entries: undo.length + redo.length,
        estimatedBytes: bytes,
        evicted,
      }
    },
  }
}

// --- workload ----------------------------------------------------------

type EditKind =
  | "moveNote"
  | "addNote"
  | "removeNote"
  | "controlChange"
  | "transposeSelection"
  | "bulkVelocity"
  | "moveTrack"
  | "channel"

const pickEdit = (r: number): EditKind => {
  if (r < 0.4) return "moveNote"
  if (r < 0.55) return "addNote"
  if (r < 0.65) return "removeNote"
  if (r < 0.8) return "controlChange"
  if (r < 0.9) return "transposeSelection"
  if (r < 0.94) return "bulkVelocity"
  if (r < 0.97) return "moveTrack"
  return "channel"
}

const applyEdit = (song: Song, kind: EditKind, random: () => number) => {
  const tracks = song.tracks.filter((t) => !t.isConductorTrack)
  const track = tracks[Math.floor(random() * tracks.length)]
  const notes = track.events.filter((e) => e.type === "channel")
  const target = notes[Math.floor(random() * notes.length)]
  switch (kind) {
    case "moveNote":
      track.updateEvent(target.id, { tick: target.tick + 30 })
      break
    case "addNote":
      track.addEvent({
        type: "channel",
        subtype: "note",
        tick: Math.floor(random() * NOTES_PER_TRACK * 60),
        duration: 120,
        noteNumber: 60,
        velocity: 100,
      } as Omit<TrackEvent, "id">)
      break
    case "removeNote":
      track.removeEvent(target.id)
      break
    case "controlChange":
      track.setPan(Math.floor(random() * 128), Math.floor(random() * 10000))
      break
    case "transposeSelection": {
      const start = Math.floor(random() * Math.max(1, notes.length - 50))
      track.updateEvents(
        notes
          .slice(start, start + 50)
          .map((e) => ({ id: e.id, tick: e.tick + 10 })),
      )
      break
    }
    case "bulkVelocity":
      track.updateEvents(notes.map((e) => ({ id: e.id, velocity: 64 })))
      break
    case "moveTrack": {
      const from = 1 + Math.floor(random() * tracks.length)
      const to = 1 + Math.floor(random() * tracks.length)
      song.moveTrack(from, to)
      break
    }
    case "channel":
      track.channel = Math.floor(random() * 16)
      break
  }
}

// --- measurement helpers ------------------------------------------------

setFlagsFromString("--expose-gc")
const gc = runInNewContext("gc") as () => void
const collect = () => {
  gc()
  gc()
}
const heapUsed = () => {
  collect()
  return process.memoryUsage().heapUsed
}

const percentile = (values: number[], p: number) => {
  if (values.length === 0) return NaN
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  )
  return sorted[index]
}
const fmtMs = (v: number) => v.toFixed(2)
const fmtMiB = (v: number) => (v / 2 ** 20).toFixed(1)

interface RunResult {
  push: number[]
  undo: number[]
  redo: number[]
  serialize: number[]
  deserialize: number[]
  retainedHeap: number
  estimatedBytes: number
  peakEntries: number
  entries: number
  evicted: number
  undoDepthAfterEdits: number
}

const run = (createHistory: () => HistoryImpl): RunResult => {
  let song = createDenseSong()
  const history = createHistory()
  const random = createRandom(42)
  const result: RunResult = {
    push: [],
    undo: [],
    redo: [],
    serialize: [],
    deserialize: [],
    retainedHeap: 0,
    estimatedBytes: 0,
    peakEntries: 0,
    entries: 0,
    evicted: 0,
    undoDepthAfterEdits: 0,
  }
  const snapshot = (): Snapshot => {
    const t0 = performance.now()
    const s: Snapshot = {
      song: song.serialize(),
      pianoRollStore: {
        selection: {
          fromTick: 0,
          toTick: 960,
          fromNoteNumber: 80,
          toNoteNumber: 40,
        },
        selectedNoteIds: Array.from({ length: 20 }, (_, i) => i),
        selectedTrackId: 1,
      },
      controlStore: {
        controlModes: [{ type: "velocity" }, { type: "pitchBend" }],
        selection: null,
        selectedEventIds: [],
      },
      arrangeViewStore: { selection: null },
    }
    result.serialize.push(performance.now() - t0)
    return s
  }
  const restore = (s: Snapshot) => {
    const t0 = performance.now()
    song = Song.deserialize(s.song)
    result.deserialize.push(performance.now() - t0)
  }
  const track = () => {
    result.peakEntries = Math.max(result.peakEntries, history.count())
  }

  const edit = () => {
    const t0 = performance.now()
    history.push(snapshot())
    result.push.push(performance.now() - t0)
    applyEdit(song, pickEdit(random()), random)
    track()
  }
  const undo = () => {
    if (!history.canUndo()) return
    const t0 = performance.now()
    const state = history.undo(snapshot())
    if (state) restore(state)
    result.undo.push(performance.now() - t0)
    track()
  }
  const redo = () => {
    if (!history.canRedo()) return
    const t0 = performance.now()
    const state = history.redo(snapshot())
    if (state) restore(state)
    result.redo.push(performance.now() - t0)
    track()
  }

  for (let i = 0; i < EDITS; i++) edit()
  result.undoDepthAfterEdits = history.count()
  for (let i = 0; i < 150; i++) undo()
  for (let i = 0; i < 100; i++) redo()
  for (let i = 0; i < 50; i++) edit()

  const stats = history.stats()
  result.entries = stats.entries
  result.estimatedBytes = stats.estimatedBytes
  result.evicted = stats.evicted

  // Retained heap: what clearing the history frees, with the song alive.
  const withHistory = heapUsed()
  history.clear()
  const withoutHistory = heapUsed()
  result.retainedHeap = withHistory - withoutHistory
  // keep the song alive until after the measurement
  if (song.tracks.length === 0) throw new Error("unreachable")
  return result
}

describe.skipIf(!process.env.HISTORY_BENCH)("history benchmark", () => {
  it(
    "legacy vs bounded",
    () => {
      const probe = createDenseSong()
      const eventCount = probe.tracks.reduce((n, t) => n + t.events.length, 0)
      const snapshotJson = JSON.stringify(probe.serialize()).length
      const lines: string[] = [
        `fixture: ${probe.tracks.length} tracks, ${eventCount} events, snapshot JSON ${fmtMiB(snapshotJson)} MiB`,
        `workload: ${EDITS} edits, 150 undo, 100 redo, 50 edits; ${RUNS} runs per implementation (interleaved)`,
        `node ${process.version}`,
        "",
      ]
      const all: Record<string, RunResult[]> = {}
      const impls = [createLegacyHistory, createBoundedHistory]
      for (let r = 0; r < RUNS; r++) {
        for (const create of impls) {
          const name = create().name
          collect()
          all[name] = [...(all[name] ?? []), run(create)]
        }
      }

      lines.push(
        "| implementation | op | p50 ms | p95 ms | max ms | n |",
        "|---|---|---|---|---|---|",
      )
      for (const [name, runs] of Object.entries(all)) {
        for (const op of [
          "push",
          "undo",
          "redo",
          "serialize",
          "deserialize",
        ] as const) {
          const values = runs.flatMap((r) => r[op])
          lines.push(
            `| ${name} | ${op} | ${fmtMs(percentile(values, 50))} | ${fmtMs(percentile(values, 95))} | ${fmtMs(Math.max(...values))} | ${values.length} |`,
          )
        }
      }
      lines.push(
        "",
        "| implementation | run | entries after edits | peak entries | final entries | evicted | retained heap MiB (measured) | estimated MiB |",
        "|---|---|---|---|---|---|---|---|",
      )
      for (const [name, runs] of Object.entries(all)) {
        runs.forEach((r, i) => {
          lines.push(
            `| ${name} | ${i + 1} | ${r.undoDepthAfterEdits} | ${r.peakEntries} | ${r.entries} | ${r.evicted} | ${fmtMiB(r.retainedHeap)} | ${fmtMiB(r.estimatedBytes)} |`,
          )
        })
      }
      console.log(lines.join("\n"))
    },
    30 * 60 * 1000,
  )
})
