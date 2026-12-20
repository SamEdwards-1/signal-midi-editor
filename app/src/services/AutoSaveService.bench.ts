/**
 * Idle autosave benchmark (issue #635).
 *
 * Run from app/:
 *
 *   npx vitest bench --run src/services/AutoSaveService.bench.ts
 *
 * Drives the real AutoSaveService interval with fake timers while an unsaved
 * song sits idle (no edits) and reports, for N ticks, how many times the song
 * was serialized and written, plus the per-tick cost.
 */
import { emptySong, emptyTrack, NoteEvent, Song } from "@signal-app/core"
import { configure } from "mobx"
import { bench, describe, vi } from "vitest"
import { SongStore } from "../stores/SongStore"
import { AutoSaveService } from "./AutoSaveService"

// Match the app (app/src/index.tsx) so strict-mode warnings do not skew timings
configure({ enforceActions: "never" })

const AUTO_SAVE_INTERVAL = 10000
const IDLE_TICKS = 30 // five minutes of idling with an unsaved song

const buildSong = (trackCount: number, notesPerTrack: number) => {
  const song = emptySong()
  for (let t = 0; t < trackCount; t++) {
    const track = emptyTrack(t % 16)
    const notes: Omit<NoteEvent, "id">[] = []
    for (let i = 0; i < notesPerTrack; i++) {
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
  // adding tracks leaves the song unsaved, like a song being edited
  return song
}

// Fake only the timers: tinybench and the timings below use performance.now()
vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
vi.spyOn(console, "debug").mockImplementation(() => {})
vi.spyOn(console, "warn").mockImplementation(() => {})

const setup = (song: Song) => {
  const songStore = new SongStore()
  songStore.song = song
  const service = new AutoSaveService(songStore)
  service.startAutoSave()
  return service
}

const countIdleTicks = (label: string, song: Song) => {
  localStorage.clear()
  const service = setup(song)
  const setItem = vi.spyOn(Storage.prototype, "setItem")
  const warn = vi.mocked(console.warn)
  warn.mockClear()
  const start = performance.now()
  for (let i = 0; i < IDLE_TICKS; i++) {
    vi.advanceTimersByTime(AUTO_SAVE_INTERVAL)
  }
  const elapsed = performance.now() - start
  service.stopAutoSave()
  console.log(
    `[bench] ${label}: ${IDLE_TICKS} idle ticks -> ${setItem.mock.calls.length} writes, ${warn.mock.calls.length} failed attempts, ${elapsed.toFixed(1)} ms total`,
  )
  setItem.mockRestore()
}

const medium = buildSong(16, 500)
const large = buildSong(16, 10_000)

countIdleTicks("medium song (16x500 notes)", medium)
countIdleTicks("large song (16x10000 notes)", large)

describe("one idle autosave tick after the song was autosaved once", () => {
  for (const [label, song] of [
    ["medium song (16x500 notes)", medium],
    ["large song (16x10000 notes)", large],
  ] as const) {
    let service: AutoSaveService | null = null
    let ticks = 0
    let setItem: ReturnType<typeof vi.spyOn> | null = null
    bench(
      label,
      () => {
        vi.advanceTimersByTime(AUTO_SAVE_INTERVAL)
        ticks++
      },
      {
        // Only the first tick writes with revisions, so do it before measuring
        setup: () => {
          localStorage.clear()
          service = setup(song)
          vi.advanceTimersByTime(AUTO_SAVE_INTERVAL)
          ticks = 0
          setItem = vi.spyOn(Storage.prototype, "setItem")
        },
        teardown: (_task, mode) => {
          service?.stopAutoSave()
          service = null
          if (mode === "run") {
            console.log(
              `[bench] ${label}: ${setItem?.mock.calls.length} writes during ${ticks} measured idle ticks`,
            )
          }
          setItem?.mockRestore()
        },
      },
    )
  }
})
