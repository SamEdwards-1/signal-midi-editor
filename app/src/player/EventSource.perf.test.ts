// @vitest-environment node
//
// Micro-benchmark for playback range lookups (issue #632).
// Skipped by default; run with:
//
//   SIGNAL_PERF=1 npx vitest run src/player/EventSource.perf.test.ts   (from app/)
//
// It measures, on a ~100,000-event multi-track fixture, the legacy full filter
// against the tick index for: steady-state lookups (p50/p95/p99 over many
// scheduler-sized windows), source events visited per lookup, index build and
// edit-then-read rebuild cost, Player timer callback duration (no-op synth,
// simulated clock) and bytes allocated per lookup. Numbers are isolated
// Node/V8 timings, not end-to-end browser or audio measurements.

import { isEventInRange, NoteEvent, Range, Song } from "@signal-app/core"
import { IEventSource, Player, PlayerEvent } from "@signal-app/player"
import { PerformanceObserver } from "perf_hooks"
import * as v8 from "v8"
import { describe, expect, it, vi } from "vitest"
import * as vm from "vm"
import { SongStore } from "../stores/SongStore"
import { EventSource } from "./EventSource"
import { PlaybackEventIndex } from "./PlaybackEventIndex"
import {
  createFixtureSong,
  instrumentTracksOf,
  legacyGetEvents,
} from "./playbackTestFixtures"

const RUN = process.env.SIGNAL_PERF === "1"

const now = () => Number(process.hrtime.bigint()) / 1e6 // ms

function percentile(sorted: number[], p: number) {
  if (sorted.length === 0) {
    return Number.NaN
  }
  const i = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1,
  )
  return sorted[Math.max(0, i)]
}

function summarize(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b)
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length
  return {
    n: samples.length,
    mean,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1],
  }
}

function fmt(ms: number) {
  if (ms < 0.01) {
    return `${(ms * 1000).toFixed(2)}µs`
  }
  return `${ms.toFixed(3)}ms`
}

function row(label: string, s: ReturnType<typeof summarize>) {
  return `${label.padEnd(44)} n=${String(s.n).padStart(6)}  mean=${fmt(s.mean).padStart(9)}  p50=${fmt(s.p50).padStart(9)}  p95=${fmt(s.p95).padStart(9)}  p99=${fmt(s.p99).padStart(9)}  max=${fmt(s.max).padStart(9)}`
}

function timeEach(windows: Range[], fn: (s: number, e: number) => unknown) {
  const samples: number[] = []
  for (const [s, e] of windows) {
    const t0 = now()
    fn(s, e)
    samples.push(now() - t0)
  }
  return samples
}

/** Scheduler-sized windows: ~50 ms of song time at 120 bpm (0.1 beat). */
function sweepWindows(song: Song, span: number): Range[] {
  const windows: Range[] = []
  const end = song.endOfSong
  // fractional bounds like the real scheduler produces
  for (let s = 0; s < end; s += span) {
    windows.push(Range.create(s, s + span))
  }
  return windows
}

function getGc(): () => void {
  v8.setFlagsFromString("--expose-gc")
  return vm.runInNewContext("gc") as () => void
}

/**
 * Bytes allocated per call: heap + ArrayBuffer growth over a batch with GC
 * forced before it; batches during which a GC ran are discarded.
 */
async function bytesPerCall(
  windows: Range[],
  fn: (s: number, e: number) => unknown,
  batch: number,
): Promise<{ bytesPerCall: number; batches: number; discarded: number }> {
  const gc = getGc()
  let gcCount = 0
  const obs = new PerformanceObserver((list) => {
    gcCount += list.getEntries().length
  })
  obs.observe({ entryTypes: ["gc"] })
  const results: number[] = []
  let discarded = 0
  const settle = () => new Promise((r) => setTimeout(r, 20))
  for (
    let b = 0;
    b + batch <= windows.length && results.length < 10 && discarded < 40;
    b += batch
  ) {
    gc()
    await settle()
    const before = gcCount
    const m0 = process.memoryUsage()
    for (let i = b; i < b + batch; i++) {
      fn(windows[i][0], windows[i][1])
    }
    const m1 = process.memoryUsage()
    await settle()
    if (gcCount === before) {
      results.push(
        (m1.heapUsed - m0.heapUsed + (m1.arrayBuffers - m0.arrayBuffers)) /
          batch,
      )
    } else {
      discarded++
    }
  }
  obs.disconnect()
  results.sort((a, b) => a - b)
  return {
    bytesPerCall: results.length > 0 ? percentile(results, 50) : Number.NaN,
    batches: results.length,
    discarded,
  }
}

function countingProxy<T>(array: readonly T[]) {
  const counter = { gets: 0 }
  const proxy = new Proxy(array as T[], {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) {
        counter.gets++
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  return { proxy, counter }
}

describe.runIf(RUN)("playback event lookup benchmark (#632)", () => {
  it("100k-event multi-track fixture", async () => {
    const lines: string[] = []
    const log = (s = "") => lines.push(s)

    const buildStart = now()
    const song = createFixtureSong({
      instrumentTracks: 16,
      measures: 340,
      notesPerMeasure: 8,
      seed: 632,
    })
    const fixtureMs = now() - buildStart
    const songStore = new SongStore()
    songStore.song = song
    const eventSource = new EventSource(songStore)
    const allEvents = song.allEvents as PlayerEvent[]
    const N = allEvents.length
    expect(N).toBeGreaterThan(95_000)

    log(`node ${process.version}, V8 ${process.versions.v8}`)
    log(
      `fixture: ${song.tracks.length} tracks (1 conductor), N=${N} flattened events, endOfSong=${song.endOfSong} ticks, built in ${fmt(fixtureMs)}`,
    )

    // 48 ticks = 50 ms at 120 bpm / 480 tpqn; fractional span like the scheduler
    const span = 48.37
    const allWindows = sweepWindows(song, span)
    const stride = Math.max(1, Math.floor(allWindows.length / 1500))
    const legacyWindows = allWindows.filter((_, i) => i % stride === 0)
    log(
      `windows: ${allWindows.length} adjacent windows of ${span} ticks; legacy sampled every ${stride}th → ${legacyWindows.length}`,
    )

    // correctness spot check on the same windows
    for (const [s, e] of legacyWindows.slice(0, 200)) {
      expect(eventSource.getEvents(s, e)).toEqual(legacyGetEvents(song, s, e))
    }

    // ---- steady-state raw range lookup ----
    const filterLookup = (s: number, e: number) =>
      allEvents.filter(isEventInRange(Range.create(s, e)))
    const index = new PlaybackEventIndex(allEvents)
    const indexLookup = (s: number, e: number) => index.getEventsInRange(s, e)

    // warm up JIT
    timeEach(legacyWindows.slice(0, 100), filterLookup)
    timeEach(allWindows.slice(0, 2000), indexLookup)

    const filterSamples = timeEach(legacyWindows, filterLookup)
    const indexSamples = timeEach(legacyWindows, indexLookup)
    const indexSweep: number[] = []
    for (let pass = 0; pass < 5; pass++) {
      indexSweep.push(...timeEach(allWindows, indexLookup))
    }
    log()
    log("steady-state range lookup (allEvents only, no metronome)")
    log(
      row(
        "  before: allEvents.filter(isEventInRange)",
        summarize(filterSamples),
      ),
    )
    log(row("  after:  index.getEventsInRange", summarize(indexSamples)))
    log(row("  after:  index, full sweep x5", summarize(indexSweep)))

    // ---- steady-state EventSource.getEvents (with metronome) ----
    eventSource.getEvents(0, 1) // build index
    timeEach(legacyWindows.slice(0, 100), (s, e) => legacyGetEvents(song, s, e))
    timeEach(allWindows.slice(0, 2000), (s, e) => eventSource.getEvents(s, e))
    const legacyGetSamples = timeEach(legacyWindows, (s, e) =>
      legacyGetEvents(song, s, e),
    )
    const newGetSamples = timeEach(legacyWindows, (s, e) =>
      eventSource.getEvents(s, e),
    )
    log()
    log("steady-state EventSource.getEvents (incl. metronome generation)")
    log(row("  before: legacy getEvents", summarize(legacyGetSamples)))
    log(row("  after:  EventSource.getEvents", summarize(newGetSamples)))

    // ---- operation counts ----
    {
      // proxied reads are slow, so use a subset of the sampled windows
      const countWindows = legacyWindows.filter((_, i) => i % 8 === 0)
      const { proxy, counter } = countingProxy(allEvents)
      let k = 0
      counter.gets = 0
      for (const [s, e] of countWindows) {
        k += proxy.filter(isEventInRange(Range.create(s, e))).length
      }
      const filterVisits = counter.gets / countWindows.length
      counter.gets = 0
      const proxIndex = new PlaybackEventIndex(proxy)
      const buildVisits = counter.gets
      counter.gets = 0
      for (const [s, e] of countWindows) {
        proxIndex.getEventsInRange(s, e)
      }
      const indexVisits = counter.gets / countWindows.length
      const probes = 2 * Math.ceil(Math.log2(N + 1))
      log()
      log(
        "operation counts per lookup (source events read via a counting Proxy)",
      )
      log(`  windows counted:                          ${countWindows.length}`)
      log(
        `  avg matching events K per window:         ${(k / countWindows.length).toFixed(2)}`,
      )
      log(
        `  before: source events visited per call:   ${filterVisits.toFixed(0)}`,
      )
      log(
        `  after:  source events visited per call:   ${indexVisits.toFixed(2)}  (+ <= ${probes} Float64Array binary-search probes)`,
      )
      log(
        `  after:  source events visited per build:  ${buildVisits.toFixed(0)}`,
      )
      expect(filterVisits).toBe(N)
      expect(indexVisits).toBeCloseTo(k / countWindows.length, 6)
    }

    // ---- index build / rebuild cost ----
    const buildSamples: number[] = []
    for (let i = 0; i < 40; i++) {
      const t0 = now()
      new PlaybackEventIndex(allEvents)
      buildSamples.push(now() - t0)
    }
    // same data with one fractional tick forces the comparator fallback path
    const fractional = allEvents.map((e, i) =>
      i === 0 ? { ...e, tick: e.tick + 0.5 } : e,
    )
    const fallbackSamples: number[] = []
    for (let i = 0; i < 25; i++) {
      const t0 = now()
      new PlaybackEventIndex(fractional)
      fallbackSamples.push(now() - t0)
    }
    log()
    log("index build cost")
    log(
      row(
        "  new PlaybackEventIndex(allEvents)",
        summarize(buildSamples.slice(5)),
      ),
    )
    log(
      row(
        "  fallback comparator path (fractional tick)",
        summarize(fallbackSamples.slice(5)),
      ),
    )

    // edit → next scheduling read (allEvents recompute is pre-existing cost)
    const track = instrumentTracksOf(song)[3]
    const note = track.events.find(
      (e): e is NoteEvent => "subtype" in e && e.subtype === "note",
    )
    if (note === undefined) {
      throw new Error("fixture has no note")
    }
    const midWindow = legacyWindows[Math.floor(legacyWindows.length / 2)]
    const variants: [string, () => unknown][] = [
      ["  allEvents recompute alone (pre-existing)", () => song.allEvents],
      [
        "  before: recompute + full filter",
        () => legacyGetEvents(song, midWindow[0], midWindow[1]),
      ],
      [
        "  after:  recompute + index build + lookup",
        () => eventSource.getEvents(midWindow[0], midWindow[1]),
      ],
    ]
    const editSamples: number[][] = variants.map(() => [])
    let velocity = 0
    for (let i = 0; i < 50; i++) {
      // interleaved so machine-load drift affects all variants equally
      variants.forEach(([, read], v) => {
        velocity = (velocity % 120) + 1
        track.updateEvent<NoteEvent>(note.id, { velocity })
        const t0 = now()
        read()
        if (i >= 5) {
          editSamples[v].push(now() - t0)
        }
      })
    }
    log()
    log("edit → next scheduling read (one note velocity edit before each read)")
    variants.forEach(([label], v) => {
      log(row(label, summarize(editSamples[v])))
    })

    // ---- Player timer callback duration ----
    // Real Player + EventScheduler + EventSource with a no-op synth output and
    // a simulated 50 ms clock; both players are stepped alternately.
    {
      const legacySource: IEventSource = {
        get timebase() {
          return song.timebase
        },
        get endOfSong() {
          return song.endOfSong
        },
        getEvents: (s, e) => legacyGetEvents(song, s, e),
        getCurrentStateEvents: (t) => eventSource.getCurrentStateEvents(t),
      }
      const sent = [0, 0]
      const players = [legacySource, eventSource].map(
        (source, i) =>
          new Player(
            {
              activate() {},
              sendEvent() {
                sent[i]++
              },
            },
            source,
          ),
      )
      const g = globalThis as unknown as { window?: unknown }
      const savedWindow = g.window
      g.window = { setInterval: () => 0 }
      let fakeNow = 1000
      const spy = vi.spyOn(performance, "now").mockImplementation(() => fakeNow)
      const samples: number[][] = [[], []]
      try {
        const start = song.timebase * 4 * 40
        for (const player of players) {
          player.position = start
          player.play()
        }
        for (let i = 0; i < 420; i++) {
          fakeNow += 50
          players.forEach((player, p) => {
            const t0 = now()
            // biome-ignore lint/complexity/useLiteralKeys: private timer callback
            player["_onTimer"]()
            if (i >= 20) {
              samples[p].push(now() - t0)
            }
          })
        }
        players.forEach((p) => p.stop())
      } finally {
        spy.mockRestore()
        g.window = savedWindow
      }
      expect(sent[1]).toBe(sent[0])
      log()
      log(
        `Player timer callback (_onTimer) duration, simulated 50 ms ticks, ${sent[0]} events sent per player`,
      )
      log(row("  before: legacy getEvents", summarize(samples[0])))
      log(row("  after:  EventSource.getEvents", summarize(samples[1])))
    }

    // ---- allocations ----
    // legacy calls allocate enough to trigger scavenges, so measure 1 call
    // per batch; index lookups are tiny, so use batches of 100
    const allocWindows = allWindows.slice(0, 4400)
    const legacyAllocWindows = legacyWindows.slice(0, 60)
    const filterAlloc = await bytesPerCall(legacyAllocWindows, filterLookup, 1)
    const indexAlloc = await bytesPerCall(allocWindows, indexLookup, 100)
    const legacyGetAlloc = await bytesPerCall(
      legacyAllocWindows,
      (s, e) => legacyGetEvents(song, s, e),
      1,
    )
    const newGetAlloc = await bytesPerCall(
      allocWindows,
      (s, e) => eventSource.getEvents(s, e),
      100,
    )
    const gc = getGc()
    gc()
    const h0 = process.memoryUsage()
    const retained = new PlaybackEventIndex(allEvents)
    const h1 = process.memoryUsage()
    gc()
    const h2 = process.memoryUsage()
    const heapDelta = (a: NodeJS.MemoryUsage, b: NodeJS.MemoryUsage) =>
      (b.heapUsed - a.heapUsed + b.arrayBuffers - a.arrayBuffers) / 1024
    log()
    const allocRow = (label: string, a: typeof filterAlloc) =>
      `  ${label.padEnd(30)} ${a.bytesPerCall.toFixed(0).padStart(9)} B/call (median of ${a.batches} GC-free batches, ${a.discarded} discarded)`
    log(
      "allocations (heapUsed + arrayBuffers growth, GC forced before each batch)",
    )
    log(allocRow("before: filter lookup", filterAlloc))
    log(allocRow("after:  index lookup", indexAlloc))
    log(allocRow("before: legacy getEvents", legacyGetAlloc))
    log(allocRow("after:  EventSource.getEvents", newGetAlloc))
    log(
      `  index build: ${heapDelta(h0, h1).toFixed(0)} KiB allocated (incl. temporaries), ${heapDelta(h0, h2).toFixed(0)} KiB retained after GC, N=${retained.size}`,
    )

    console.log(lines.join("\n"))
  }, 600_000)
})
