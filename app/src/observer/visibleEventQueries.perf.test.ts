// @vitest-environment node
/**
 * Viewport query benchmark for issue #633 (skipped unless SIGNAL_PERF=1).
 *
 *   SIGNAL_PERF=1 npx vitest run src/observer/visibleEventQueries.perf.test.ts
 *
 * Compares, on identical deterministic fixtures, the cost of one viewport
 * update (query + note rectangle mapping for every mounted view):
 *
 * - "before":     the original loaders (toJS of every track + EventView's
 *                 original overlap predicate, arrange wrappers for all notes)
 * - "before+630": the same loaders with the corrected half-open predicate,
 *                 to separate the overlap fix from the indexing change
 * - "after":      TrackEventIndex queries (cached per track, visible slice
 *                 only, offscreen arrange rows skipped)
 *
 * Reports per-update time (p50/p95/p99) for query+rectangles and for the
 * query alone, events copied, predicate calls and rectangles built per
 * update, and V8 GC count/pause during the sweeps. Then compares a source
 * change (edit -> rebuild of that track's index) with a viewport change.
 *
 * Options: SIGNAL_PERF_STEPS (default 100), SIGNAL_PERF_SWEEPS (default 3),
 * SIGNAL_PERF_OUT=<file> to write the results as JSON. Run with
 * NODE_OPTIONS=--expose-gc to start every sweep from a collected heap.
 */
import {
  emptyTrack,
  isEventOverlapRange,
  isNoteEvent,
  NoteEvent,
  Range,
  Song,
  Track,
  TrackEvent,
} from "@signal-app/core"
import { writeFileSync } from "fs"
import { configure, toJS } from "mobx"
import { PerformanceObserver } from "perf_hooks"
import { describe, expect, it } from "vitest"
import { KeyTransform } from "../entities/transform/KeyTransform"
import { NoteCoordTransform } from "../entities/transform/NoteCoordTransform"
import { TickTransform } from "../entities/transform/TickTransform"
import { createIntervalQueryStats } from "./EventIntervalIndex"
import {
  getTrackEventSnapshot,
  queryNotesInTracks,
  queryTrackEvents,
  queryTrackNotes,
} from "./TrackEventIndex"

configure({ enforceActions: "never" })

const SIZES = [1_000, 10_000, 100_000]
const TRACKS = 16 // + conductor
const VIEWPORT_TICKS = 12_000 // 1200px canvas at scale 1 (0.1 px/tick)
const VISIBLE_ROWS = Range.create(0, 9) // ~576px arrange canvas, 64px rows
const STEPS = Number(process.env.SIGNAL_PERF_STEPS ?? 100) // positions per sweep
const SWEEPS = Number(process.env.SIGNAL_PERF_SWEEPS ?? 3) // measured sweeps (after 1 warm-up)
const gc = (globalThis as { gc?: () => void }).gc // run with --expose-gc for a clean heap per sweep
const TRACK_HEIGHT = 64

// deterministic PRNG (mulberry32)
const createRandom = (seed: number) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/**
 * ~1 note per 60 ticks per track; durations 70% 30-240, 25% 240-960,
 * 5% 1920-7680 and 0.1% 48000 ticks (sustained); 1 controller per 4 notes.
 */
const fillTrack = (track: Track, noteCount: number, seed: number) => {
  const random = createRandom(seed)
  const events: Omit<TrackEvent, "id">[] = []
  for (let i = 0; i < noteCount; i++) {
    const tick = Math.floor(i * 60 + random() * 60)
    const r = random()
    const duration =
      r < 0.001
        ? 48_000
        : r < 0.05
          ? 1920 + Math.floor(random() * 5760)
          : r < 0.3
            ? 240 + Math.floor(random() * 720)
            : 30 + Math.floor(random() * 210)
    events.push({
      type: "channel",
      subtype: "note",
      tick,
      duration,
      noteNumber: 36 + Math.floor(random() * 60),
      velocity: 100,
    } as Omit<NoteEvent, "id">)
    if (i % 4 === 0) {
      events.push({
        type: "channel",
        subtype: "controller",
        controllerType: 1,
        tick,
        value: Math.floor(random() * 128),
      } as Omit<TrackEvent, "id">)
    }
  }
  track.addEvents(events)
}

const createSong = (totalNotes: number) => {
  const song = new Song()
  song.addTrack(new Track()) // conductor
  for (let i = 0; i < TRACKS; i++) {
    const track = emptyTrack(i)
    fillTrack(track, Math.floor(totalNotes / TRACKS), totalNotes + i)
    song.addTrack(track)
  }
  return song
}

const createSingleTrack = (totalNotes: number) => {
  const track = emptyTrack(0)
  fillTrack(track, totalNotes, totalNotes)
  return track
}

const songLength = (tracks: readonly Track[]) =>
  Math.max(
    ...tracks.flatMap((t) =>
      t.events.map((e) => e.tick + ("duration" in e ? e.duration : 0)),
    ),
  )

// --- original implementation (copied from main @ 632de968) ---------------

// EventView.windowedEvents before #630/#633
const originalOverlap = (range: Range) => (e: TrackEvent) => {
  if ("duration" in e && typeof e.duration === "number") {
    return Range.intersects(
      range,
      Range.fromLength(e.tick, e.tick + e.duration),
    )
  }
  return Range.contains(range, e.tick)
}
const fixedOverlap = (range: Range) => isEventOverlapRange<TrackEvent>(range)
type OverlapFactory = (range: Range) => (e: TrackEvent) => boolean

interface Counters {
  copied: number // array slots/objects copied or allocated before culling
  tested: number // overlap predicate calls
  rects: number // note rectangles built
  queryMs: number // time spent selecting visible events (before rectangles)
}

const newCounters = (): Counters => ({
  copied: 0,
  tested: 0,
  rects: 0,
  queryMs: 0,
})

const transform = new NoteCoordTransform(
  new TickTransform(0.1),
  new KeyTransform(16, 127),
)
const arrangeTransform = new NoteCoordTransform(
  new TickTransform(0.1),
  new KeyTransform((TRACK_HEIGHT - 1) / 127, 127),
)

const noteRect = (e: NoteEvent) => {
  const rect = transform.getRect(e)
  return { ...rect, id: e.id, velocity: 127, noteNumber: e.noteNumber }
}

// useEventViewForTrack + useNotes / useGhostNotes
const beforeTrackView =
  (overlap: OverlapFactory) => (track: Track, range: Range, c: Counters) => {
    const t0 = performance.now()
    const events = toJS(track.events) // full copy per update
    c.copied += events.length
    c.tested += events.length
    const visible = events.filter(overlap(range))
    c.queryMs += performance.now() - t0
    const rects = visible.filter(isNoteEvent).map(noteRect)
    c.rects += rects.length
    return rects
  }

// useEventViewForAllTracks + useArrangeNotes
const beforeArrange =
  (overlap: OverlapFactory) =>
  (tracks: readonly Track[], range: Range, c: Counters) => {
    const t0 = performance.now()
    const all = tracks.flatMap((track, index) => {
      const wrapped = toJS(
        track.events.filter(isNoteEvent).map((event) => ({
          tick: event.tick,
          duration: event.duration,
          event,
          trackId: track.id,
          trackIndex: index,
        })),
      )
      // note filter copy + one wrapper object per note + toJS copy
      c.copied += 3 * wrapped.length
      return wrapped
    })
    c.tested += all.length
    const isVisible = overlap(range)
    const visible = all.filter((w) => isVisible(w as unknown as TrackEvent))
    c.queryMs += performance.now() - t0
    const rects = visible.map((e) => {
      const rect = arrangeTransform.getRect(e.event)
      return { ...rect, height: 1, y: e.trackIndex * TRACK_HEIGHT + rect.y }
    })
    c.rects += rects.length
    return rects
  }

// --- new implementation ----------------------------------------------------

const afterTrackView = (
  track: Track,
  range: Range,
  c: Counters,
  notesOnly: boolean,
) => {
  const t0 = performance.now()
  const stats = createIntervalQueryStats()
  const events = notesOnly
    ? queryTrackNotes(track, range, stats)
    : queryTrackEvents(track, range, stats).filter(isNoteEvent)
  c.queryMs += performance.now() - t0
  c.copied += stats.results
  c.tested += stats.candidates
  const rects = events.map(noteRect)
  c.rects += rects.length
  return rects
}

const afterArrange = (tracks: readonly Track[], range: Range, c: Counters) => {
  const t0 = performance.now()
  const stats = createIntervalQueryStats()
  const slices = queryNotesInTracks(tracks, range, VISIBLE_ROWS, stats)
  c.queryMs += performance.now() - t0
  c.copied += stats.results
  c.tested += stats.candidates
  const rects = []
  for (const { trackIndex, notes } of slices) {
    for (const note of notes) {
      const rect = arrangeTransform.getRect(note)
      rects.push({ ...rect, height: 1, y: trackIndex * TRACK_HEIGHT + rect.y })
    }
  }
  c.rects += rects.length
  return rects
}

// --- harness ---------------------------------------------------------------

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]

interface Result {
  scenario: string
  size: number
  variant: string
  p50us: number
  p95us: number
  p99us: number
  queryP50us: number
  queryP95us: number
  copiedPerUpdate: number
  testedPerUpdate: number
  rectsPerUpdate: number
  gcCount: number
  gcPauseMs: number
}

const results: Result[] = []
const sourceChange: Record<string, number>[] = []

const sweep = async (
  scenario: string,
  size: number,
  variant: string,
  length: number,
  update: (range: Range, c: Counters) => void,
) => {
  const positions = Array.from(
    { length: STEPS },
    (_, i) => (i / STEPS) * Math.max(1, length - VIEWPORT_TICKS / 2),
  )
  const run = (c: Counters, samples?: number[], querySamples?: number[]) => {
    for (const start of positions) {
      const range = Range.create(start, start + VIEWPORT_TICKS)
      const q0 = c.queryMs
      const t0 = performance.now()
      update(range, c)
      samples?.push(performance.now() - t0)
      querySamples?.push(c.queryMs - q0)
    }
  }
  run(newCounters()) // warm-up (also builds indexes for "after")
  gc?.()

  const gcPauses: number[] = []
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) gcPauses.push(entry.duration)
  })
  observer.observe({ entryTypes: ["gc"] })
  const samples: number[] = []
  const querySamples: number[] = []
  const c = newCounters()
  for (let i = 0; i < SWEEPS; i++) run(c, samples, querySamples)
  await new Promise((resolve) => setTimeout(resolve, 50))
  observer.disconnect()

  samples.sort((a, b) => a - b)
  querySamples.sort((a, b) => a - b)
  const updates = samples.length
  const result: Result = {
    scenario,
    size,
    variant,
    p50us: Math.round(percentile(samples, 50) * 1000),
    p95us: Math.round(percentile(samples, 95) * 1000),
    p99us: Math.round(percentile(samples, 99) * 1000),
    queryP50us: Math.round(percentile(querySamples, 50) * 1000),
    queryP95us: Math.round(percentile(querySamples, 95) * 1000),
    copiedPerUpdate: Math.round(c.copied / updates),
    testedPerUpdate: Math.round(c.tested / updates),
    rectsPerUpdate: Math.round(c.rects / updates),
    gcCount: gcPauses.length,
    gcPauseMs: Math.round(gcPauses.reduce((a, b) => a + b, 0) * 10) / 10,
  }
  results.push(result)
  return result
}

const timeOnce = (fn: () => void) => {
  const t0 = performance.now()
  fn()
  return performance.now() - t0
}

describe.runIf(process.env.SIGNAL_PERF === "1")(
  "visible event queries (benchmark)",
  () => {
    for (const size of SIZES) {
      it(`${size} notes`, { timeout: 600_000 }, async () => {
        const song = createSong(size)
        const tracks = song.tracks
        const selected = tracks[1]
        const length = songLength(tracks)
        const variants: [string, OverlapFactory | null][] = [
          ["before", originalOverlap],
          ["before+630", fixedOverlap],
          ["after", null],
        ]

        for (const ghostCount of [0, 1, TRACKS - 1]) {
          const ghosts = tracks.slice(2, 2 + ghostCount)
          for (const [variant, overlap] of variants) {
            await sweep(
              `pianoRoll+${ghostCount}ghost`,
              size,
              variant,
              length,
              overlap
                ? (range, c) => {
                    const view = beforeTrackView(overlap)
                    view(selected, range, c)
                    for (const g of ghosts) view(g, range, c)
                  }
                : (range, c) => {
                    afterTrackView(selected, range, c, false)
                    for (const g of ghosts) afterTrackView(g, range, c, true)
                  },
            )
          }
        }

        for (const [variant, overlap] of variants) {
          await sweep(
            "arrange(9/17 rows)",
            size,
            variant,
            length,
            overlap
              ? (range, c) => beforeArrange(overlap)(tracks, range, c)
              : (range, c) => afterArrange(tracks, range, c),
          )
        }

        const single = createSingleTrack(size)
        const singleLength = songLength([single])
        for (const [variant, overlap] of variants) {
          await sweep(
            "singleTrack",
            size,
            variant,
            singleLength,
            overlap
              ? (range, c) => beforeTrackView(overlap)(single, range, c)
              : (range, c) => afterTrackView(single, range, c, false),
          )
        }

        // Source change vs viewport change on the single track: an edit
        // invalidates only that track; the next query rebuilds its
        // snapshot/index once (O(track)); viewport changes reuse it.
        const singleRange = Range.create(
          singleLength / 2,
          singleLength / 2 + VIEWPORT_TICKS,
        )
        const editSamples: number[] = []
        const viewportSamples: number[] = []
        const beforeSamples: number[] = []
        for (let i = 0; i < 30; i++) {
          single.addEvent({
            type: "channel",
            subtype: "note",
            tick: (i * 997) % singleLength,
            duration: 120,
            noteNumber: 60,
            velocity: 100,
          } as Omit<NoteEvent, "id">)
          editSamples.push(
            timeOnce(() => queryTrackEvents(single, singleRange)),
          )
          const shifted = Range.create(singleRange[0] + i, singleRange[1] + i)
          viewportSamples.push(
            timeOnce(() => queryTrackEvents(single, shifted)),
          )
          // original loader: the same full copy for edits and viewport changes
          beforeSamples.push(
            timeOnce(() =>
              toJS(single.events).filter(fixedOverlap(singleRange)),
            ),
          )
        }
        const us = (samples: number[], p: number) =>
          Math.round(
            percentile(
              [...samples].sort((a, b) => a - b),
              p,
            ) * 1000,
          )

        // An edit on the selected track leaves every other track's index alone
        const snapshotsBeforeEdit = tracks.map((t) => getTrackEventSnapshot(t))
        selected.addEvent({
          type: "channel",
          subtype: "note",
          tick: 10,
          duration: 120,
          noteNumber: 60,
          velocity: 100,
        } as Omit<NoteEvent, "id">)
        const rebuilt = tracks.filter(
          (t, i) => getTrackEventSnapshot(t) !== snapshotsBeforeEdit[i],
        )
        expect(rebuilt).toStrictEqual([selected])

        const change = {
          size,
          editP50us: us(editSamples, 50),
          editP95us: us(editSamples, 95),
          viewportP50us: us(viewportSamples, 50),
          viewportP95us: us(viewportSamples, 95),
          before630P50us: us(beforeSamples, 50),
          before630P95us: us(beforeSamples, 95),
        }
        sourceChange.push(change)

        console.log(
          `\n=== ${size} notes (${TRACKS} tracks, song length ${length} ticks; single track ${single.events.length} events) ===`,
        )
        console.table(
          results
            .filter((r) => r.size === size)
            .map(({ size: _size, ...r }) => r),
        )
        console.log("singleTrack query: source change vs viewport change")
        console.table([change])

        // sanity: the indexed path builds exactly the correct rectangles
        const byKey = (variant: string, scenario: string) => {
          const result = results.find(
            (r) =>
              r.size === size &&
              r.variant === variant &&
              r.scenario === scenario,
          )
          if (result === undefined) {
            throw new Error(`missing result ${variant} ${scenario}`)
          }
          return result
        }
        expect(byKey("after", "singleTrack").rectsPerUpdate).toBe(
          byKey("before+630", "singleTrack").rectsPerUpdate,
        )
        expect(byKey("after", "pianoRoll+15ghost").rectsPerUpdate).toBe(
          byKey("before+630", "pianoRoll+15ghost").rectsPerUpdate,
        )
      })
    }

    it("writes results", () => {
      if (process.env.SIGNAL_PERF_OUT) {
        writeFileSync(
          process.env.SIGNAL_PERF_OUT,
          JSON.stringify({ results, sourceChange }, null, 2),
        )
      }
    })
  },
)
