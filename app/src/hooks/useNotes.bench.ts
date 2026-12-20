/**
 * Micro-benchmark of the piano roll note derivation (useNotes) before and
 * after memoization (#634).
 *
 * Run from app/:
 *   npx vitest bench --run src/hooks/useNotes.bench.ts --pool=forks \
 *     --execArgv=--expose-gc --execArgv=--max-semi-space-size=64
 *
 * Timings come from tinybench. With --expose-gc, bytes allocated per
 * operation are printed first (median heapUsed delta over single operations,
 * each started from a collected heap).
 *
 * "before" is the derivation from main: useNotes filtered the snapshot into a
 * new array on every render, which defeated its useMemo, so every render
 * re-derived every visible note with `selectedNoteIds.includes`.
 * "after" models the new hook: useMemo layers for the note filter and the
 * selection Set, then PianoNoteItemCache.derive.
 */
import { isNoteEvent, NoteEvent, TrackEvent } from "@signal-app/core"
import { bench, describe } from "vitest"
import { KeyTransform } from "../entities/transform/KeyTransform"
import { NoteCoordTransform } from "../entities/transform/NoteCoordTransform"
import { TickTransform } from "../entities/transform/TickTransform"
import {
  PianoNoteItem,
  PianoNoteItemCache,
} from "../helpers/PianoNoteItemCache"

const VISIBLE_NOTE_COUNTS = [1_000, 10_000]
const SELECTION_SIZES = [0, 100, 5_000]

interface Inputs {
  events: readonly TrackEvent[]
  transform: NoteCoordTransform
  isRhythmTrack: boolean
  selectedNoteIds: number[]
}

// main @ 632de968: the filter result is new on every render, so the memoized
// map below re-runs on every render
function deriveBefore({
  events,
  transform,
  isRhythmTrack,
  selectedNoteIds,
}: Inputs): PianoNoteItem[] {
  const noteEvents = events.filter(isNoteEvent)
  const getRect = (e: NoteEvent) =>
    isRhythmTrack ? transform.getDrumRect(e) : transform.getRect(e)
  return noteEvents.map((e) => {
    const bounds = getRect(e)
    const isSelected = selectedNoteIds.includes(e.id)
    return {
      ...bounds,
      id: e.id,
      velocity: e.velocity,
      noteNumber: e.noteNumber,
      isSelected,
    }
  })
}

// Models the useMemo layers of the new useNotes
class AfterHook {
  private readonly cache = new PianoNoteItemCache()
  private events: readonly TrackEvent[] | null = null
  private noteEvents: NoteEvent[] = []
  private selectedNoteIds: number[] | null = null
  private selectedNoteIdSet = new Set<number>()
  private transform: NoteCoordTransform | null = null
  private isRhythmTrack = false
  private items: PianoNoteItem[] = []

  render({ events, transform, isRhythmTrack, selectedNoteIds }: Inputs) {
    let changed = false
    if (events !== this.events) {
      this.events = events
      this.noteEvents = events.filter(isNoteEvent)
      changed = true
    }
    if (selectedNoteIds !== this.selectedNoteIds) {
      this.selectedNoteIds = selectedNoteIds
      this.selectedNoteIdSet = new Set(selectedNoteIds)
      changed = true
    }
    if (transform !== this.transform || isRhythmTrack !== this.isRhythmTrack) {
      this.transform = transform
      this.isRhythmTrack = isRhythmTrack
      changed = true
    }
    if (changed) {
      this.items = this.cache.derive(
        this.noteEvents,
        transform,
        isRhythmTrack,
        this.selectedNoteIdSet,
      )
    }
    return this.items
  }
}

const createTransform = (pixelsPerTick: number) =>
  new NoteCoordTransform(
    new TickTransform(pixelsPerTick),
    new KeyTransform(12, 127),
  )

function createEvents(count: number): TrackEvent[] {
  const events: TrackEvent[] = []
  for (let id = 0; id < count; id++) {
    events.push({
      id,
      type: "channel",
      subtype: "note",
      tick: id * 60,
      duration: 120,
      noteNumber: 36 + (id % 60),
      velocity: 40 + (id % 80),
    })
    // A control change every 16 notes, like a typical track
    if (id % 16 === 0) {
      events.push({
        id: 1_000_000 + id,
        tick: id * 60,
        type: "channel",
        subtype: "controller",
        controllerType: 7,
        value: 100,
      })
    }
  }
  return events
}

// EventView recomputations clone every event (toJS)
const clone = (events: readonly TrackEvent[]) => events.map((e) => ({ ...e }))

interface Scenario {
  name: string
  // Each run alternates between the states so every run is a real change
  states: Inputs[]
}

function createScenarios(visible: number, selected: number): Scenario[] {
  const events = createEvents(visible)
  const transform = createTransform(0.1)
  // Even IDs: with 1,000 visible notes, a 5,000-note selection is mostly
  // outside the window (selections span the whole track)
  const selectedNoteIds = Array.from({ length: selected }, (_, i) => i * 2)
  const base: Inputs = {
    events,
    transform,
    isRhythmTrack: false,
    selectedNoteIds,
  }
  const toggledSelection = selectedNoteIds.includes(1)
    ? selectedNoteIds.filter((id) => id !== 1)
    : [...selectedNoteIds, 1]
  const editedEvents = clone(events).map((e) =>
    e.id === 3 && "noteNumber" in e ? { ...e, noteNumber: 100 } : e,
  )
  return [
    { name: "unrelated re-render", states: [base] },
    {
      name: "same-content snapshot",
      states: [base, { ...base, events: clone(events) }],
    },
    {
      name: "toggle 1 note selection",
      states: [base, { ...base, selectedNoteIds: toggledSelection }],
    },
    {
      name: "edit 1 note pitch",
      states: [base, { ...base, events: editedEvents }],
    },
    {
      name: "zoom (new transform)",
      states: [base, { ...base, transform: createTransform(0.2) }],
    },
  ]
}

const createRunners = (scenario: Scenario) => {
  const after = new AfterHook()
  let i = 0
  let j = 0
  return {
    before: () => {
      const state = scenario.states[i++ % scenario.states.length]
      return deriveBefore(state)
    },
    after: () => {
      const state = scenario.states[j++ % scenario.states.length]
      return after.render(state)
    },
  }
}

// --- allocations ---

const gc = (globalThis as { gc?: () => void }).gc

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function bytesPerOperation(op: () => unknown, samples = 31) {
  if (gc === undefined) {
    return Number.NaN
  }
  for (let i = 0; i < 4; i++) op() // warm up and prime caches
  const deltas: number[] = []
  for (let i = 0; i < samples; i++) {
    gc()
    const before = process.memoryUsage().heapUsed
    op()
    const delta = process.memoryUsage().heapUsed - before
    // A negative delta means a GC ran during the operation; drop the sample
    if (delta >= 0) deltas.push(delta)
  }
  return deltas.length > 0 ? median(deltas) : Number.NaN
}

if (gc !== undefined) {
  const noop = bytesPerOperation(() => undefined)
  const rows: Record<string, Record<string, string>> = {}
  const kb = (bytes: number) =>
    `${(Math.max(0, bytes - noop) / 1024).toFixed(1)} KB`
  for (const visible of VISIBLE_NOTE_COUNTS) {
    for (const selected of SELECTION_SIZES) {
      for (const scenario of createScenarios(visible, selected)) {
        const runners = createRunners(scenario)
        rows[`V=${visible} S=${selected} ${scenario.name}`] = {
          before: kb(bytesPerOperation(runners.before)),
          after: kb(bytesPerOperation(runners.after)),
        }
      }
    }
  }
  console.log("Bytes allocated per operation (median, minus no-op)")
  console.table(rows)
}

// --- timings ---

// Keeps results observable so the work can't be optimized away
const sink: { value: unknown } = { value: null }

for (const visible of VISIBLE_NOTE_COUNTS) {
  for (const selected of SELECTION_SIZES) {
    describe(`${visible} visible notes, ${selected} selected`, () => {
      for (const scenario of createScenarios(visible, selected)) {
        const runners = createRunners(scenario)
        bench(`${scenario.name}: before`, () => {
          sink.value = runners.before()
        })
        bench(`${scenario.name}: after`, () => {
          sink.value = runners.after()
        })
      }
    })
  }
}
