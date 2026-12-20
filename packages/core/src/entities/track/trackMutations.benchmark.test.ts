/**
 * Reproducible micro-benchmark for batched track mutations (issue #636).
 *
 * Skipped by default. Run with:
 *
 *   SIGNAL_BENCH=1 npx vitest run src/entities/track/trackMutations.benchmark.test.ts
 *
 * (from packages/core). Optional environment variables:
 *   SIGNAL_BENCH_OUT=<file>   write the results as JSON
 *   SIGNAL_BENCH_EVENTS=<n>   size of the dense track (default 50000)
 *
 * Only public Track APIs are used, so the same file measures any revision.
 * `process.env.NODE_ENV` is set to "production" while measuring so that
 * development-only event validation is skipped, as in the production bundle.
 */
import { writeFileSync } from "node:fs"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { IObservableArray, observe, transaction } from "mobx"
import { deserialize, serialize } from "serializr"
import { describe, expect, test } from "vitest"
import { Track } from "./Track"
import { NoteEvent } from "./TrackEvent"

const EVENT_COUNT = Number(process.env.SIGNAL_BENCH_EVENTS ?? 50_000)
const SELECTION_SIZES = [1, 100, 10_000]
const WARMUP_REPS = 2
const MIN_REPS = 5
const MAX_REPS = 30
const TIME_BUDGET_MS = 4_000
const HEAP_REPS = 3

const mulberry32 = (seed: number) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/** Dense track: four notes start on every 30-tick step (many equal ticks). */
const createDenseTrack = (eventCount: number) => {
  const random = mulberry32(636)
  const track = new Track()
  track.channel = 0
  const notes: Omit<NoteEvent, "id">[] = []
  for (let i = 0; i < eventCount; i++) {
    notes.push({
      type: "channel",
      subtype: "note",
      tick: Math.floor(i / 4) * 30,
      noteNumber: 36 + Math.floor(random() * 60),
      duration: 30 + Math.floor(random() * 450),
      velocity: 1 + Math.floor(random() * 126),
    })
  }
  track.addEvents(notes)
  return track
}

const pickSelection = (track: Track, size: number, seed: number) => {
  const random = mulberry32(seed)
  const ids = track.events.map((e) => e.id)
  size = Math.min(size, ids.length)
  // partial Fisher-Yates shuffle: a scattered, reproducible selection
  for (let i = 0; i < size; i++) {
    const j = i + Math.floor(random() * (ids.length - i))
    const tmp = ids[i]
    ids[i] = ids[j]
    ids[j] = tmp
  }
  return ids.slice(0, size)
}

/** A time-range selection: `size` consecutive events in the middle. */
const pickContiguousSelection = (track: Track, size: number) => {
  const ids = track.events.map((e) => e.id)
  size = Math.min(size, ids.length)
  const start = Math.floor((ids.length - size) / 2)
  return ids.slice(start, start + size)
}

const cloneTrack = (track: Track) => deserialize(Track, serialize(track))

const getNote = (track: Track, id: number) =>
  track.getEventById(id) as NoteEvent

interface Scenario {
  name: string
  // when true, every repetition runs on a fresh clone of the base track
  fresh: boolean
  // also measure a contiguous (time-range) selection
  contiguous?: boolean
  run: (track: Track, selection: number[], rep: number) => void
}

const sign = (rep: number) => (rep % 2 === 0 ? 1 : -1)

const scenarios: Scenario[] = [
  {
    name: "transpose (updateEvents, tick kept)",
    fresh: false,
    contiguous: true,
    run: (track, selection, rep) =>
      track.updateEvents(
        selection.map((id) => ({
          id,
          noteNumber: getNote(track, id).noteNumber + sign(rep),
        })),
      ),
  },
  {
    name: "tick move (updateEvents)",
    fresh: false,
    contiguous: true,
    run: (track, selection, rep) =>
      track.updateEvents(
        selection.map((id) => ({
          id,
          tick: getNote(track, id).tick + 45 * sign(rep),
        })),
      ),
  },
  {
    name: "duration edit (updateEvents)",
    fresh: false,
    run: (track, selection, rep) =>
      track.updateEvents(
        selection.map((id) => ({
          id,
          duration: getNote(track, id).duration + 10 * sign(rep),
        })),
      ),
  },
  {
    name: "velocity edit (updateEvents)",
    fresh: false,
    run: (track, selection) =>
      track.updateEvents(
        selection.map((id) => ({
          id,
          velocity: getNote(track, id).velocity === 127 ? 126 : 127,
        })),
      ),
  },
  {
    name: "remove (removeEvents)",
    fresh: true,
    contiguous: true,
    run: (track, selection) => track.removeEvents(selection),
  },
  {
    name: "paste (addEvents)",
    fresh: true,
    contiguous: true,
    run: (track, selection) => {
      const notes = selection.map((id) => {
        const { id: _id, ...rest } = getNote(track, id)
        return { ...rest, tick: rest.tick + 960 }
      })
      track.addEvents(notes)
    },
  },
  {
    name: "drag tick+pitch (per-note updateEvent)",
    fresh: false,
    contiguous: true,
    run: (track, selection, rep) =>
      transaction(() => {
        for (const id of selection) {
          const note = getNote(track, id)
          track.updateEvent<NoteEvent>(id, {
            tick: note.tick + 45 * sign(rep),
            noteNumber: note.noteNumber + sign(rep),
          })
        }
      }),
  },
  {
    name: "drag pitch only (per-note updateEvent)",
    fresh: false,
    run: (track, selection, rep) =>
      transaction(() => {
        for (const id of selection) {
          const note = getNote(track, id)
          track.updateEvent<NoteEvent>(id, {
            noteNumber: note.noteNumber + sign(rep),
          })
        }
      }),
  },
]

const percentile = (sorted: number[], p: number) => {
  if (sorted.length === 0) {
    return NaN
  }
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  )
  return sorted[index]
}

const getGC = (): (() => void) => {
  setFlagsFromString("--expose_gc")
  return runInNewContext("gc")
}

/** Count full-array scans / shifts on arrays at least `minLength` long. */
const countArrayCalls = (minLength: number, fn: () => void) => {
  const proto = Array.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >
  const names = ["indexOf", "splice"] as const
  const originals = names.map((name) => proto[name])
  const counts: Record<string, number> = { indexOf: 0, splice: 0 }
  names.forEach((name, i) => {
    const original = originals[i]
    proto[name] = function (this: unknown[], ...args: unknown[]) {
      if (this.length >= minLength) {
        counts[name]++
      }
      return original.apply(this, args)
    }
  })
  try {
    fn()
  } finally {
    names.forEach((name, i) => {
      proto[name] = originals[i]
    })
  }
  return counts
}

interface Result {
  scenario: string
  selection: string
  selected: number
  reps: number
  p50ms: number
  p95ms: number
  meanMs: number
  heapDeltaKBp50: number
  largeArrayIndexOf: number
  largeArraySplice: number
  observableChanges: number
}

describe.runIf(process.env.SIGNAL_BENCH === "1")(
  "track mutation benchmark",
  () => {
    test(
      `dense track (${EVENT_COUNT} events)`,
      () => {
        const previousEnv = process.env.NODE_ENV
        process.env.NODE_ENV = "production"
        const gc = getGC()
        const results: Result[] = []
        try {
          const base = createDenseTrack(EVENT_COUNT)
          expect(base.events.length).toBe(EVENT_COUNT)

          const cases = scenarios.flatMap((scenario) =>
            SELECTION_SIZES.flatMap((size) => [
              {
                scenario,
                size,
                kind: "scattered",
                selection: pickSelection(base, size, 1000 + size),
              },
              ...(scenario.contiguous && size > 1
                ? [
                    {
                      scenario,
                      size,
                      kind: "contiguous",
                      selection: pickContiguousSelection(base, size),
                    },
                  ]
                : []),
            ]),
          )
          for (const { scenario, size, kind, selection } of cases) {
            {
              let track = cloneTrack(base)
              let repCounter = 0
              const times: number[] = []
              const heap: number[] = []

              // timing pass (no forced GC: a full GC right before an
              // operation makes the following small operation unrealistically
              // slow)
              const started = performance.now()
              for (let rep = 0; ; rep++) {
                const measured = rep - WARMUP_REPS
                if (measured >= MAX_REPS) break
                if (
                  measured >= MIN_REPS &&
                  performance.now() - started > TIME_BUDGET_MS
                ) {
                  break
                }
                if (scenario.fresh) {
                  track = cloneTrack(base)
                }
                const t0 = performance.now()
                scenario.run(track, selection, repCounter++)
                const t1 = performance.now()
                if (measured >= 0) {
                  times.push(t1 - t0)
                }
              }

              // allocation pass: heap growth across one operation after a
              // forced GC (approximate; a scavenge during the operation can
              // only make the number smaller)
              for (let rep = 0; rep < HEAP_REPS; rep++) {
                if (scenario.fresh) {
                  track = cloneTrack(base)
                }
                gc()
                const heapBefore = process.memoryUsage().heapUsed
                scenario.run(track, selection, repCounter++)
                const heapAfter = process.memoryUsage().heapUsed
                heap.push((heapAfter - heapBefore) / 1024)
              }

              // instrumentation on a separate run (patching skews timings)
              const instrumented = cloneTrack(base)
              let observableChanges = 0
              const dispose = observe(
                instrumented.events as IObservableArray<unknown>,
                () => observableChanges++,
              )
              const counts = countArrayCalls(EVENT_COUNT / 2, () =>
                scenario.run(instrumented, selection, 0),
              )
              dispose()

              const sorted = [...times].sort((a, b) => a - b)
              const sortedHeap = [...heap].sort((a, b) => a - b)
              results.push({
                scenario: scenario.name,
                selection: kind,
                selected: size,
                reps: times.length,
                p50ms: percentile(sorted, 50),
                p95ms: percentile(sorted, 95),
                meanMs: times.reduce((a, b) => a + b, 0) / times.length,
                heapDeltaKBp50: percentile(sortedHeap, 50),
                largeArrayIndexOf: counts.indexOf,
                largeArraySplice: counts.splice,
                observableChanges,
              })
            }
          }
        } finally {
          process.env.NODE_ENV = previousEnv
        }

        const format = (n: number) =>
          n >= 100 ? n.toFixed(0) : n >= 1 ? n.toFixed(2) : n.toFixed(3)
        const lines = results.map(
          (r) =>
            `| ${r.scenario} | ${r.selection} | ${r.selected} | ${r.reps} | ${format(r.p50ms)} | ${format(r.p95ms)} | ${format(r.heapDeltaKBp50)} | ${r.largeArrayIndexOf} | ${r.largeArraySplice} | ${r.observableChanges} |`,
        )
        console.log(
          [
            `events=${EVENT_COUNT} node=${process.version}`,
            "| scenario | selection | selected | reps | p50 ms | p95 ms | heap Δ KB (p50) | indexOf on track array | splice on track array | observable array changes |",
            "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|",
            ...lines,
          ].join("\n"),
        )
        if (process.env.SIGNAL_BENCH_OUT) {
          writeFileSync(
            process.env.SIGNAL_BENCH_OUT,
            JSON.stringify(
              { events: EVENT_COUNT, node: process.version, results },
              null,
              2,
            ),
          )
        }
      },
      30 * 60 * 1000,
    )
  },
)
