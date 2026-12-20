/**
 * Dirty-tracking benchmark for large songs (issue #635).
 *
 * Run from packages/core:
 *
 *   npx vitest bench --run src/entities/song/Song.bench.ts
 *
 * Compares the cost of a single note edit with the revision-based dirty
 * tracking against a replica of the previous `toJS` reaction (which copied
 * every track's event list on each edit), plus the song-level operations that
 * used to trigger that reaction (MIDI import and undo/redo deserialization).
 * A GC-event count is printed as an allocation proxy, because the old reaction
 * allocated a full copy of every event list per edit.
 */
import { configure, reaction, toJS } from "mobx"
import { PerformanceObserver } from "perf_hooks"
import { bench, describe } from "vitest"
import { songFromMidi, songToMidi } from "../../midi"
import { emptyTrack, NoteEvent } from "../track"
import { Song } from "./Song"
import { emptySong } from "./SongFactory"

// Match the app (app/src/index.tsx) so strict-mode warnings do not skew timings
configure({ enforceActions: "never" })

const TRACK_COUNT = 16
const NOTES_PER_TRACK = 10_000
const GC_SAMPLE_EDITS = 200

const buildLargeSong = () => {
  const song = emptySong()
  for (let t = 0; t < TRACK_COUNT; t++) {
    const track = emptyTrack(t % 16)
    const notes: Omit<NoteEvent, "id">[] = []
    for (let i = 0; i < NOTES_PER_TRACK; i++) {
      notes.push({
        type: "channel",
        subtype: "note",
        tick: i * 120,
        duration: 120,
        noteNumber: 36 + ((i * 7 + t) % 48),
        velocity: 100,
      })
    }
    track.addEvents(notes)
    song.addTrack(track)
  }
  return song
}

/** The dirty-state reaction that `Song` used before revisions (#635). */
const attachLegacyDirtyReaction = (song: Song) => {
  let dirtyCount = 0
  const dispose = reaction(
    () => [
      song.tracks.map((t) => ({
        channel: t.channel,
        events: toJS(t.events),
      })),
      song.name,
    ],
    () => dirtyCount++,
  )
  return { dispose, getDirtyCount: () => dirtyCount }
}

const hasRevisions = "revision" in emptySong()

const editer = (song: Song) => {
  const track = song.tracks[song.tracks.length - 1]
  const noteIds = track.events
    .filter((e) => e.type === "channel" && e.subtype === "note")
    .map((e) => e.id)
  let i = 0
  return () => {
    i++
    track.updateEvent<NoteEvent>(noteIds[i % noteIds.length], {
      velocity: 1 + (i % 126),
    })
  }
}

const countGCEvents = (fn: () => void) =>
  new Promise<number>((resolve) => {
    let count = 0
    const observer = new PerformanceObserver((list) => {
      count += list.getEntries().length
    })
    observer.observe({ entryTypes: ["gc"] })
    fn()
    // GC entries are delivered asynchronously
    setTimeout(() => {
      observer.disconnect()
      resolve(count)
    }, 100)
  })

const currentSong = buildLargeSong()
const editCurrent = editer(currentSong)

const legacySong = buildLargeSong()
const legacy = hasRevisions ? attachLegacyDirtyReaction(legacySong) : null
const editLegacy = editer(legacySong)

const largeMidi = songToMidi(currentSong)
const snapshot = currentSong.serialize()

const eventCount = currentSong.tracks.reduce((n, t) => n + t.events.length, 0)
console.log(
  `[bench] song: ${TRACK_COUNT} tracks x ${NOTES_PER_TRACK} notes = ${eventCount} events, MIDI ${largeMidi.byteLength} bytes, revisions: ${hasRevisions}`,
)

const gcCurrent = await countGCEvents(() => {
  for (let i = 0; i < GC_SAMPLE_EDITS; i++) editCurrent()
})
console.log(
  `[bench] GC events during ${GC_SAMPLE_EDITS} edits (current implementation): ${gcCurrent}`,
)
if (legacy !== null) {
  const before = legacy.getDirtyCount()
  const gcLegacy = await countGCEvents(() => {
    for (let i = 0; i < GC_SAMPLE_EDITS; i++) editLegacy()
  })
  console.log(
    `[bench] GC events during ${GC_SAMPLE_EDITS} edits (legacy toJS reaction replica): ${gcLegacy}, reaction runs: ${legacy.getDirtyCount() - before}`,
  )
}

describe(`dirty tracking: single note edit, ${TRACK_COUNT}x${NOTES_PER_TRACK} notes`, () => {
  bench("current implementation", editCurrent)
  if (legacy !== null) {
    bench("legacy toJS reaction replica (pre-#635 behaviour)", editLegacy)
  }
})

// These take seconds per run, so keep the sample count small
const slowOptions = { iterations: 5, time: 0, warmupIterations: 1 }

describe("song-level operations on the large song", () => {
  bench(
    "songFromMidi (open file / restore autosave)",
    () => {
      songFromMidi(largeMidi)
    },
    slowOptions,
  )
  bench(
    "Song.deserialize (undo/redo restore)",
    () => {
      Song.deserialize(snapshot)
    },
    slowOptions,
  )
})
