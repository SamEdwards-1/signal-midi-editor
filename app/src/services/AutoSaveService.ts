import { Revision, Song, songFromMidi, songToMidi } from "@signal-app/core"
import { base64ToUint8Array, uint8ArrayToBase64 } from "../helpers/base64"
import { SongStore } from "../stores/SongStore"

const AUTO_SAVE_KEY = "signal_autosave"
const AUTO_SAVE_FLAG_KEY = "signal_autosave_flag"
const AUTO_SAVE_INTERVAL = 10000 // auto save every 10 seconds
// After repeated failures (e.g. storage quota), wait at most this many ticks
// (about five minutes) between attempts instead of serializing every tick.
const MAX_SKIPPED_TICKS_AFTER_FAILURE = 30

export interface AutoSaveData {
  midiData: string // base64 encoded MIDI binary data
  timestamp: number
}

/** The part of `Storage` that autosave uses (`localStorage` by default). */
export type AutoSaveStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
>

export interface AutoSaveServiceOptions {
  storage?: AutoSaveStorage
  interval?: number
}

const encodeAutoSaveData = (song: Song, timestamp: number): string => {
  const autoSaveData: AutoSaveData = {
    midiData: uint8ArrayToBase64(songToMidi(song)),
    timestamp,
  }
  return JSON.stringify(autoSaveData)
}

const decodeAutoSaveData = (data: string): Song => {
  const autoSaveData: Partial<AutoSaveData> = JSON.parse(data)
  if (typeof autoSaveData?.midiData !== "string") {
    throw new Error("Auto save data has no MIDI data")
  }
  return songFromMidi(base64ToUint8Array(autoSaveData.midiData))
}

export class AutoSaveService {
  private intervalId: ReturnType<typeof setInterval> | null = null
  private shouldOfferRestore = false
  private readonly storage: AutoSaveStorage
  private readonly interval: number

  /**
   * The song instance and revision held by the autosave slot, if this session
   * wrote it. Keyed by instance because undo/redo, opening a file etc.
   * replace the `Song`, and revisions are only comparable for one instance.
   */
  private persisted: { song: Song; revision: Revision } | null = null
  /** Consecutive failed writes for a song, used to back off retries. */
  private failure: { song: Song; count: number; ticksToSkip: number } | null =
    null
  /** Incremented when the autosave slot is cleared. */
  private generation = 0
  private isSaving = false

  constructor(
    private readonly songStore: SongStore,
    options: AutoSaveServiceOptions = {},
  ) {
    this.storage = options.storage ?? localStorage
    this.interval = options.interval ?? AUTO_SAVE_INTERVAL
    this.shouldOfferRestore = this.getShouldOfferRestore()
  }

  /**
   * Start periodic auto save, plus a final save when the page is hidden or
   * closed so that an edit made just before closing is not lost.
   */
  startAutoSave = () => {
    this.stopAutoSave()
    this.intervalId = setInterval(this.onTick, this.interval)
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", this.onPageHide)
      document.addEventListener("visibilitychange", this.onVisibilityChange)
    }
  }

  /**
   * Stop auto save
   */
  stopAutoSave = () => {
    if (this.intervalId) {
      clearInterval(this.intervalId)
      this.intervalId = null
    }
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.onPageHide)
      document.removeEventListener("visibilitychange", this.onVisibilityChange)
    }
  }

  private onTick = () => {
    const { failure } = this
    if (
      failure !== null &&
      failure.song === this.songStore.song &&
      failure.ticksToSkip > 0
    ) {
      failure.ticksToSkip--
      return
    }
    this.saveIfNeeded()
  }

  private onPageHide = () => {
    this.saveIfNeeded()
  }

  private onVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      this.saveIfNeeded()
    }
  }

  /**
   * Whether the current song has edits that are neither manually saved nor
   * already in the autosave slot.
   */
  needsAutoSave = (): boolean => {
    const { song } = this.songStore
    if (song.isSaved) {
      return false
    }
    const persisted = this.persisted
    return !(
      persisted !== null &&
      persisted.song === song &&
      persisted.revision === song.revision
    )
  }

  /**
   * Write the current song to the autosave slot unless its revision is
   * already persisted. Never changes the song's manual-save state.
   * Returns true if the song was written.
   */
  saveIfNeeded = (): boolean => {
    if (this.isSaving || !this.needsAutoSave()) {
      return false
    }
    const { song } = this.songStore
    // Capture the revision before serializing: anything edited after this
    // point is newer than the data being written and stays unpersisted.
    const revision = song.revision
    const generation = this.generation
    this.isSaving = true
    try {
      this.storage.setItem(AUTO_SAVE_KEY, encodeAutoSaveData(song, Date.now()))
    } catch (error) {
      // Keep the previous persisted state so the next tick retries.
      this.recordFailure(song)
      console.warn("Failed to auto save song:", error)
      return false
    } finally {
      this.isSaving = false
    }
    if (generation !== this.generation) {
      // The slot was cleared (explicit save, discard, new song) while this
      // write was in progress: the clear wins, so drop the stale data.
      this.storage.removeItem(AUTO_SAVE_KEY)
      return false
    }
    this.persisted = { song, revision }
    this.failure = null
    console.debug("Auto saved song")
    return true
  }

  private recordFailure(song: Song) {
    const count = this.failure?.song === song ? this.failure.count + 1 : 1
    // Retry on the next tick after one failure, then skip 1, 3, 7, ... ticks.
    this.failure = {
      song,
      count,
      ticksToSkip: Math.min(
        2 ** (count - 1) - 1,
        MAX_SKIPPED_TICKS_AFTER_FAILURE,
      ),
    }
  }

  /**
   * Check if there is an auto saved song
   */
  hasAutoSavedSong = (): boolean => {
    const data = this.storage.getItem(AUTO_SAVE_KEY)
    return data !== null
  }

  /**
   * Restore auto saved song
   */
  restore = (): Song | null => {
    try {
      const data = this.storage.getItem(AUTO_SAVE_KEY)
      if (!data) {
        return null
      }
      return decodeAutoSaveData(data)
    } catch (error) {
      console.warn("Failed to restore auto saved song:", error)
      return null
    }
  }

  /**
   * Get the last save time of auto saved data
   */
  getLastSaveTime = (): Date | null => {
    try {
      const data = this.storage.getItem(AUTO_SAVE_KEY)
      if (!data) {
        return null
      }

      const autoSaveData: AutoSaveData = JSON.parse(data)
      return new Date(autoSaveData.timestamp)
    } catch {
      return null
    }
  }

  /**
   * Clear auto save data
   */
  clearAutoSave = () => {
    this.generation++
    this.persisted = null
    this.failure = null
    this.storage.removeItem(AUTO_SAVE_KEY)
  }

  /**
   * Get flag indicating whether to offer restore
   */
  getShouldOfferRestore = (): boolean => {
    return this.storage.getItem(AUTO_SAVE_FLAG_KEY) === "true"
  }

  /**
   * Set flag for restore confirmation
   */
  setShouldOfferRestore = (should: boolean) => {
    this.shouldOfferRestore = should
    if (should) {
      this.storage.setItem(AUTO_SAVE_FLAG_KEY, "true")
    } else {
      this.storage.removeItem(AUTO_SAVE_FLAG_KEY)
    }
  }

  /**
   * Called when user performs explicit save/export/upload/discard actions
   * Reset restore flag and clear auto save data
   */
  onUserExplicitAction = () => {
    this.setShouldOfferRestore(false)
    this.clearAutoSave()
  }

  /**
   * Set restore flag when song is changed
   */
  onSongChanged = () => {
    if (!this.shouldOfferRestore) {
      this.setShouldOfferRestore(true)
    }
  }
}
