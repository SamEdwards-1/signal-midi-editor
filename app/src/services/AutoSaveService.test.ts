import {
  emptySong,
  emptyTrack,
  NoteEvent,
  Song,
  songFromMidi,
  songToMidi,
} from "@signal-app/core"
import { configure } from "mobx"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SongStore } from "../stores/SongStore"
import { AutoSaveService } from "./AutoSaveService"

configure({ enforceActions: "never" })

const AUTO_SAVE_KEY = "signal_autosave"
const INTERVAL = 10000

const createStorage = () => {
  const items = new Map<string, string>()
  const write = (key: string, value: string) => {
    items.set(key, value)
  }
  return {
    items,
    write,
    getItem: vi.fn((key: string) => items.get(key) ?? null),
    setItem: vi.fn(write),
    removeItem: vi.fn((key: string) => {
      items.delete(key)
    }),
  }
}

type MemoryStorage = ReturnType<typeof createStorage>

const autoSaveWrites = (storage: MemoryStorage) =>
  storage.setItem.mock.calls.filter(([key]) => key === AUTO_SAVE_KEY).length

const note = (tick: number): Omit<NoteEvent, "id"> => ({
  type: "channel",
  subtype: "note",
  tick,
  duration: 120,
  noteNumber: 60,
  velocity: 100,
})

const noteCount = (song: Song) =>
  song.tracks.reduce(
    (n, t) =>
      n + t.events.filter((e) => "subtype" in e && e.subtype === "note").length,
    0,
  )

/** A song with unsaved edits */
const editedSong = (notes = 1) => {
  const song = emptySong()
  for (let i = 0; i < notes; i++) {
    song.tracks[1].addEvent(note(i * 120))
  }
  return song
}

/** What the autosave implementation before #635 wrote */
const legacyEncode = (song: Song, timestamp: number) =>
  JSON.stringify({
    midiData: btoa(String.fromCharCode(...songToMidi(song))),
    timestamp,
  })

/** How the autosave implementation before #635 restored */
const legacyDecode = (data: string) => {
  const { midiData } = JSON.parse(data)
  const binary = atob(midiData)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return songFromMidi(bytes)
}

describe("AutoSaveService", () => {
  let storage: MemoryStorage
  let songStore: SongStore
  let service: AutoSaveService

  const restoredSong = () => {
    const song = service.restore()
    if (song === null) {
      throw new Error("nothing was restored")
    }
    return song
  }

  const tick = (count = 1) => {
    for (let i = 0; i < count; i++) {
      vi.advanceTimersByTime(INTERVAL)
    }
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    vi.spyOn(console, "debug").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    storage = createStorage()
    songStore = new SongStore()
    service = new AutoSaveService(songStore, { storage, interval: INTERVAL })
    service.startAutoSave()
  })

  afterEach(() => {
    service.stopAutoSave()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe("skipping unchanged revisions", () => {
    it("does not write a saved song", () => {
      tick(5)
      expect(autoSaveWrites(storage)).toBe(0)
    })

    it("writes each revision at most once while idle", () => {
      songStore.song = editedSong()
      tick(30)
      expect(autoSaveWrites(storage)).toBe(1)

      songStore.song.tracks[1].addEvent(note(960))
      tick(30)
      expect(autoSaveWrites(storage)).toBe(2)
      expect(noteCount(restoredSong())).toBe(2)
    })

    it("does not write after UI-only changes", () => {
      const song = editedSong()
      songStore.song = song
      tick()
      song.filepath = "/song.mid"
      song.updateEndOfSong()
      tick(3)
      expect(autoSaveWrites(storage)).toBe(1)
    })

    it("writes again after the slot was cleared, even without edits", () => {
      songStore.song = editedSong()
      tick()
      service.clearAutoSave() // e.g. export, which leaves the song unsaved
      tick()
      expect(autoSaveWrites(storage)).toBe(2)
      expect(storage.items.has(AUTO_SAVE_KEY)).toBe(true)
    })
  })

  describe("manual save state", () => {
    it("never marks the song as manually saved", () => {
      const song = editedSong()
      songStore.song = song
      const { savedRevision } = song
      tick()
      expect(autoSaveWrites(storage)).toBe(1)
      expect(song.isSaved).toBe(false)
      expect(song.savedRevision).toBe(savedRevision)
    })

    it("stops writing after a manual save and resumes on the next edit", () => {
      const song = editedSong()
      songStore.song = song
      tick()
      song.isSaved = true // e.g. useSaveSong
      service.onUserExplicitAction()
      tick(3)
      expect(autoSaveWrites(storage)).toBe(1)
      expect(storage.items.has(AUTO_SAVE_KEY)).toBe(false)

      song.name = "renamed"
      tick()
      expect(autoSaveWrites(storage)).toBe(2)
      expect(song.isSaved).toBe(false)
    })
  })

  describe("failures", () => {
    it("does not advance on a failed write and retries on the next tick", () => {
      songStore.song = editedSong()
      storage.setItem.mockImplementationOnce(() => {
        throw new DOMException("quota", "QuotaExceededError")
      })
      tick()
      expect(service.needsAutoSave()).toBe(true)
      expect(storage.items.has(AUTO_SAVE_KEY)).toBe(false)

      tick()
      expect(storage.items.has(AUTO_SAVE_KEY)).toBe(true)
      expect(service.needsAutoSave()).toBe(false)
      tick(5)
      expect(storage.setItem).toHaveBeenCalledTimes(2)
    })

    it("backs off while writes keep failing, then recovers", () => {
      songStore.song = editedSong()
      let failing = true
      const { write } = storage
      storage.setItem.mockImplementation((key, value) => {
        if (failing) {
          throw new DOMException("quota", "QuotaExceededError")
        }
        write(key, value)
      })
      tick(20)
      // attempts on ticks 1, 2, 4, 8 and 16
      expect(storage.setItem).toHaveBeenCalledTimes(5)
      expect(service.needsAutoSave()).toBe(true)

      failing = false
      tick(16)
      expect(storage.setItem).toHaveBeenCalledTimes(6)
      expect(service.needsAutoSave()).toBe(false)
    })

    it("always attempts the final save on pagehide, even while backing off", () => {
      songStore.song = editedSong()
      storage.setItem.mockImplementationOnce(() => {
        throw new Error("fail")
      })
      storage.setItem.mockImplementationOnce(() => {
        throw new Error("fail")
      })
      tick(2) // second failure: the next tick is skipped
      window.dispatchEvent(new Event("pagehide"))
      expect(storage.items.has(AUTO_SAVE_KEY)).toBe(true)
    })
  })

  describe("concurrent changes", () => {
    it("does not mark edits made during a write as persisted", () => {
      const song = editedSong()
      songStore.song = song
      const { write } = storage
      storage.setItem.mockImplementationOnce((key, value) => {
        song.tracks[1].addEvent(note(960)) // edit lands while writing
        write(key, value)
      })
      tick()
      expect(noteCount(restoredSong())).toBe(1)
      expect(service.needsAutoSave()).toBe(true)

      tick()
      expect(noteCount(restoredSong())).toBe(2)
      expect(service.needsAutoSave()).toBe(false)
    })

    it("keys persisted state by song instance", () => {
      const a = editedSong(1)
      songStore.song = a
      tick()
      const b = editedSong(3) // e.g. undo/redo restoring a snapshot
      songStore.song = b
      expect(service.needsAutoSave()).toBe(true)
      tick()
      expect(noteCount(restoredSong())).toBe(3)

      // switching back to an already written instance whose slot was
      // overwritten still requires a write
      songStore.song = a
      tick()
      expect(noteCount(restoredSong())).toBe(1)
      expect(autoSaveWrites(storage)).toBe(3)
    })

    it("does not treat a song replaced during a write as persisted", () => {
      songStore.song = editedSong(1)
      const replacement = editedSong(2)
      const { write } = storage
      storage.setItem.mockImplementationOnce((key, value) => {
        songStore.song = replacement
        write(key, value)
      })
      tick()
      expect(noteCount(restoredSong())).toBe(1)
      expect(service.needsAutoSave()).toBe(true)
      tick()
      expect(noteCount(restoredSong())).toBe(2)
    })

    it("does not write a clean song that replaced an edited one", () => {
      songStore.song = editedSong(1)
      tick()
      const opened = editedSong(2)
      opened.isSaved = true // e.g. a file that was just opened
      songStore.song = opened
      tick(3)
      expect(autoSaveWrites(storage)).toBe(1)
    })

    it("lets a clear during a write win", () => {
      songStore.song = editedSong()
      const { write } = storage
      storage.setItem.mockImplementationOnce((key, value) => {
        service.onUserExplicitAction()
        write(key, value)
      })
      tick()
      expect(storage.items.has(AUTO_SAVE_KEY)).toBe(false)
      expect(service.needsAutoSave()).toBe(true)
    })
  })

  describe("final save", () => {
    it("saves an edit made just before the page is closed", () => {
      songStore.song = editedSong(1)
      tick()
      songStore.song.tracks[1].addEvent(note(480))
      window.dispatchEvent(new Event("pagehide"))
      expect(noteCount(restoredSong())).toBe(2)
      window.dispatchEvent(new Event("pagehide"))
      expect(autoSaveWrites(storage)).toBe(2)
    })

    it("saves when the page becomes hidden", () => {
      songStore.song = editedSong()
      const visibility = vi
        .spyOn(document, "visibilityState", "get")
        .mockReturnValue("hidden")
      document.dispatchEvent(new Event("visibilitychange"))
      expect(autoSaveWrites(storage)).toBe(1)
      visibility.mockReturnValue("visible")
      songStore.song.name = "edited"
      document.dispatchEvent(new Event("visibilitychange"))
      expect(autoSaveWrites(storage)).toBe(1)
    })

    it("stops listening after stopAutoSave", () => {
      service.stopAutoSave()
      songStore.song = editedSong()
      tick(3)
      window.dispatchEvent(new Event("pagehide"))
      expect(autoSaveWrites(storage)).toBe(0)
    })
  })

  describe("restore", () => {
    it("restores data written before #635", () => {
      const song = editedSong(3)
      storage.items.set(AUTO_SAVE_KEY, legacyEncode(song, 1234))
      const restored = restoredSong()
      expect(noteCount(restored)).toBe(3)
      expect(songToMidi(restored)).toEqual(songToMidi(song))
      expect(service.getLastSaveTime()?.getTime()).toBe(1234)
    })

    it("writes data that the previous implementation can restore", () => {
      songStore.song = editedSong(3)
      tick()
      const data = storage.items.get(AUTO_SAVE_KEY) ?? ""
      expect(Object.keys(JSON.parse(data)).sort()).toEqual([
        "midiData",
        "timestamp",
      ])
      expect(noteCount(legacyDecode(data))).toBe(3)
    })

    it("saves and restores a song larger than the old base64 limit", () => {
      const song = emptySong()
      for (let t = 0; t < 4; t++) {
        const track = emptyTrack(t)
        track.addEvents(Array.from({ length: 6000 }, (_, i) => note(i * 60)))
        song.addTrack(track)
      }
      songStore.song = song
      expect(songToMidi(song).byteLength).toBeGreaterThan(150_000)
      tick()
      expect(autoSaveWrites(storage)).toBe(1)
      expect(noteCount(restoredSong())).toBe(24_000)
    })

    it("restores an empty song", () => {
      const song = emptySong()
      song.isSaved = false
      songStore.song = song
      tick()
      const restored = restoredSong()
      expect(restored.tracks.length).toBe(2)
      expect(restored.tracks[0].isConductorTrack).toBe(true)
      expect(noteCount(restored)).toBe(0)
    })

    it("restores notes captured while recording", () => {
      const song = emptySong()
      songStore.song = song
      const track = song.tracks[1]
      const recorded = track.addEvent<NoteEvent>({
        ...note(0),
        duration: 0,
        isRecording: true,
      })
      track.updateEvent<NoteEvent>(recorded.id, { duration: 240 })
      tick()
      const restored = restoredSong()
      const notes = restored.tracks[1].events.filter(
        (e): e is NoteEvent => "subtype" in e && e.subtype === "note",
      )
      expect(notes).toHaveLength(1)
      expect(notes[0].duration).toBe(240)
    })

    it("restores to an unsaved song", () => {
      songStore.song = editedSong()
      tick()
      expect(restoredSong().isSaved).toBe(false)
    })

    it.each([
      ["invalid JSON", "{"],
      ["missing MIDI data", JSON.stringify({ timestamp: 1 })],
      ["invalid base64", JSON.stringify({ midiData: "@@@", timestamp: 1 })],
      ["not MIDI", JSON.stringify({ midiData: btoa("hello"), timestamp: 1 })],
      ["null", "null"],
    ])("returns null for corrupt data (%s)", (_, data) => {
      storage.items.set(AUTO_SAVE_KEY, data)
      expect(service.hasAutoSavedSong()).toBe(true)
      expect(service.restore()).toBeNull()
    })

    it("returns null when there is no data", () => {
      expect(service.hasAutoSavedSong()).toBe(false)
      expect(service.restore()).toBeNull()
      expect(service.getLastSaveTime()).toBeNull()
    })
  })
})
