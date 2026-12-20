import { action, computed, makeObservable, observable } from "mobx"
import {
  createModelSchema,
  deserialize,
  list,
  object,
  primitive,
  serialize,
} from "serializr"
import { Measure } from "../measure/Measure"
import { nextRevision, Revision } from "../revision/Revision"
import { isTimeSignatureEvent, Track, TrackId } from "../track"
import { collectAllEvents } from "./collectAllEvents"

const END_MARGIN = 480 * 30
const DEFAULT_TIME_BASE = 480
const UNSAVED_REVISION: Revision = -1

export class Song {
  tracks: readonly Track[] = []
  filepath: string = ""
  fileHandle: FileSystemFileHandle | null = null
  cloudSongId: string | null = null
  cloudSongDataId: string | null = null

  private _timebase: number = DEFAULT_TIME_BASE
  private _name: string = ""
  private lastTrackId = 0

  /** Revision of song-level content: track list, name and timebase. */
  private ownRevision: Revision = nextRevision()

  /**
   * `revision` at the last manual save (file, download or cloud) or load.
   * Autosave never changes it.
   */
  savedRevision: Revision = this.ownRevision

  constructor() {
    makeObservable<Song, "_timebase" | "_name" | "ownRevision" | "markChanged">(
      this,
      {
        addTrack: action,
        removeTrack: action,
        insertTrack: action,
        moveTrack: action,
        conductorTrack: computed,
        measures: computed,
        timeSignatures: computed,
        endOfSong: computed,
        allEvents: computed({ keepAlive: true }),
        tracks: observable.ref,
        filepath: observable,
        _timebase: observable,
        timebase: computed,
        _name: observable,
        name: computed,
        ownRevision: observable,
        savedRevision: observable,
        revision: computed,
        isSaved: computed,
        markSaved: action,
        markChanged: action,
      },
    )
  }

  get name(): string {
    return this._name
  }

  set name(name: string) {
    if (this._name === name) {
      return
    }
    this._name = name
    this.markChanged()
  }

  get timebase(): number {
    return this._timebase
  }

  set timebase(timebase: number) {
    if (this._timebase === timebase) {
      return
    }
    this._timebase = timebase
    this.markChanged()
  }

  /**
   * Content revision of the song: the newest revision of the song-level
   * content and of every track (see `Revision`). It changes on every content
   * edit — events, channels, track names, track add/remove/reorder, song
   * name, timebase — and never on UI-only changes. Undo/redo replaces the
   * whole `Song`, so compare revisions only for the same `Song` instance.
   */
  get revision(): Revision {
    let revision = this.ownRevision
    for (const track of this.tracks) {
      if (track.revision > revision) {
        revision = track.revision
      }
    }
    return revision
  }

  /** True while the content matches the last manual save (or load). */
  get isSaved(): boolean {
    return this.savedRevision === this.revision
  }

  /**
   * `true` marks the current revision as manually saved; `false` marks the
   * song as unsaved until the next save. Kept assignable for existing callers
   * and for undo/redo snapshots, which serialize this flag.
   */
  set isSaved(isSaved: boolean) {
    if (isSaved) {
      this.markSaved()
    } else {
      this.savedRevision = UNSAVED_REVISION
    }
  }

  /**
   * Records a manual save of `revision`. Pass the revision captured when the
   * data was serialized so that edits made while an asynchronous save was in
   * flight keep the song unsaved.
   */
  markSaved(revision: Revision = this.revision) {
    this.savedRevision = revision
  }

  private markChanged() {
    this.ownRevision = nextRevision()
  }

  private generateTrackId(): TrackId {
    return this.lastTrackId++ as TrackId
  }

  insertTrack(t: Track, index: number) {
    // 最初のトラックは Conductor Track なので channel を設定しない
    if (t.channel === undefined && this.tracks.length > 0) {
      t.channel = t.channel || this.tracks.length - 1
    }
    t.id = this.generateTrackId()
    const tracks = [...this.tracks]
    tracks.splice(index, 0, t)
    this.tracks = tracks
    this.markChanged()
  }

  addTrack(t: Track) {
    this.insertTrack(t, this.tracks.length)
  }

  removeTrack(id: TrackId) {
    const tracks = this.tracks.filter((t) => t.id !== id)
    if (tracks.length === this.tracks.length) {
      return
    }
    this.tracks = tracks
    this.markChanged()
  }

  moveTrack(from: number, to: number) {
    if (from === to) {
      return
    }
    const tracks = [...this.tracks]
    const [track] = tracks.splice(from, 1)
    tracks.splice(to, 0, track)
    this.tracks = tracks
    this.markChanged()
  }

  get conductorTrack(): Track | undefined {
    return this.tracks.find((t) => t.isConductorTrack)
  }

  getTrack(id: TrackId): Track | undefined {
    return this.tracks.find((t) => t.id === id)
  }

  get measures(): Measure[] {
    const { timeSignatures, timebase } = this
    return Measure.fromTimeSignatures(timeSignatures, timebase)
  }

  get timeSignatures() {
    const { conductorTrack } = this
    if (conductorTrack === undefined) {
      return []
    }
    return conductorTrack.events
      .filter(isTimeSignatureEvent)
      .slice()
      .sort((a, b) => a.tick - b.tick)
  }

  get endOfSong(): number {
    const eos = Math.max(...this.tracks.map((t) => t.endOfTrack))
    return (eos ?? 0) + END_MARGIN
  }

  updateEndOfSong() {
    this.tracks.forEach((t) => t.updateEndOfTrack())
  }

  get allEvents() {
    return collectAllEvents(this.tracks)
  }

  serialize() {
    return serialize(this)
  }

  static deserialize(json: any): Song {
    return deserialize(Song, json)
  }
}

createModelSchema(Song, {
  tracks: list(object(Track)),
  name: primitive(),
  filepath: primitive(),
  timebase: primitive(),
  lastTrackId: primitive(),
  isSaved: primitive(),
})
