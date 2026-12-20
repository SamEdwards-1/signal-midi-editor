import { action, computed, makeObservable, observable, transaction } from "mobx"
import { createModelSchema, object, primitive } from "serializr"
import { TickOrderedArray } from "../../data/OrdererdArray/TickOrderedArray"
import { Branded } from "../../types"
import { nextRevision, Revision } from "../revision/Revision"
import { isNoteEvent } from "./identify"
import {
  getPan,
  getProgramNumberEvent,
  getTempo,
  getTimeSignatureEvent,
  getTrackNameEvent,
  getVolume,
} from "./selector"
import { SignalTrackColorEvent } from "./signalEvents"
import { TrackColor } from "./TrackColor"
import { TrackEvent } from "./TrackEvent"
import { TrackEvents } from "./TrackEvents"

export type TrackId = Branded<number, "TrackId">
export const UNASSIGNED_TRACK_ID = -1 as TrackId

export class Track {
  id: TrackId = UNASSIGNED_TRACK_ID
  private readonly _events = new TickOrderedArray<TrackEvent>()
  endOfTrack: number = 0
  private _channel: number | undefined = undefined

  /**
   * Content revision of this track (see `Revision`). It changes whenever the
   * events or the channel change, and only then; selection, playback and
   * other UI state never touch it. Not serialized.
   */
  revision: Revision = nextRevision()

  private mutationDepth = 0

  getEventById = (id: number): TrackEvent | undefined => this._events.get(id)

  constructor() {
    makeObservable<Track, "_channel" | "markChanged">(this, {
      updateEvent: action,
      updateEvents: action,
      removeEvent: action,
      removeEvents: action,
      addEvent: action,
      addEvents: action,
      name: computed,
      isConductorTrack: computed,
      isRhythmTrack: computed,
      color: computed,
      events: computed,
      id: observable,
      _channel: observable,
      channel: computed,
      endOfTrack: observable,
      revision: observable,
      markChanged: action,
    })
  }

  get events(): readonly TrackEvent[] {
    return this._events.getArray()
  }

  get channel(): number | undefined {
    return this._channel
  }

  set channel(channel: number | undefined) {
    if (this._channel === channel) {
      return
    }
    this._channel = channel
    this.markChanged()
  }

  private markChanged() {
    this.revision = nextRevision()
  }

  /**
   * Mutation boundary for the event list: runs `fn` and stamps a new revision
   * if it changed any event. Nested calls stamp once, at the outermost call.
   */
  private mutateEvents<T>(fn: () => T): T {
    const events = this._events
    const mutationCount = events.mutationCount
    this.mutationDepth++
    try {
      return fn()
    } finally {
      this.mutationDepth--
      if (this.mutationDepth === 0 && events.mutationCount !== mutationCount) {
        this.markChanged()
      }
    }
  }

  updateEvent<T extends TrackEvent>(id: number, obj: Partial<T>): T | null {
    return this.mutateEvents(() => {
      const newObj = TrackEvents.updateEvent(id, obj)(this._events)
      if (newObj !== null) {
        this.extendEndOfTrack(newObj)
      }
      return newObj
    })
  }

  /**
   * Update several events in one pass. Same result as calling `updateEvent`
   * for each event (with an id) in order, but stamps at most one revision.
   */
  updateEvents<T extends TrackEvent>(events: Partial<T>[]) {
    this.mutateEvents(() =>
      transaction(() => {
        const changed = TrackEvents.updateEvents(events)(this._events)
        this.extendEndOfTrackWith(changed)
      }),
    )
  }

  removeEvent(id: number) {
    this.removeEvents([id])
  }

  removeEvents(ids: number[]) {
    this.mutateEvents(() => {
      this._events.removeMany(ids)
    })
  }

  addEvent<T extends TrackEvent>(e: Omit<T, "id"> & { subtype?: string }): T {
    return this.mutateEvents(() => {
      const newEvent = TrackEvents.addEvent(e)(this._events)
      this.extendEndOfTrack(newEvent)
      return newEvent
    })
  }

  /**
   * Add several events with a single sorted merge. Same result as calling
   * `addEvent` for each event in order (channel events are skipped on the
   * conductor track).
   */
  addEvents<T extends TrackEvent>(events: Omit<T, "id">[]): T[] {
    return this.mutateEvents(() =>
      transaction(() => {
        const dontMoveChannelEvent = this.isConductorTrack
        const addable: Omit<T, "id">[] = []
        let failure: { error: unknown } | undefined
        for (const e of events) {
          if (dontMoveChannelEvent && e.type === "channel") {
            continue
          }
          try {
            addable.push(TrackEvents.toAddableEvent<T>(e))
          } catch (error) {
            // like sequential addEvent calls, keep the events before the invalid one
            failure = { error }
            break
          }
        }
        const added = this._events.createMany(
          addable as unknown as Omit<TrackEvent, "id">[],
        ) as T[]
        this.extendEndOfTrackWith(added)
        if (failure !== undefined) {
          throw failure.error
        }
        return added
      }),
    )
  }

  transaction<T>(func: (track: Track) => T) {
    return transaction(() => func(this))
  }

  /* helper */

  createOrUpdate<T extends TrackEvent>(
    newEvent: Omit<T, "id"> & { subtype?: string; controllerType?: number },
  ): T {
    return this.mutateEvents(() =>
      TrackEvents.createOrUpdate(newEvent)(this._events),
    )
  }

  updateEndOfTrack() {
    this.endOfTrack = TrackEvents.getMaxTick(this.events)
  }

  private extendEndOfTrack(newEvent: TrackEvent) {
    if (isNoteEvent(newEvent)) {
      this.endOfTrack = Math.max(
        this.endOfTrack,
        newEvent.tick + newEvent.duration,
      )
    }
  }

  private extendEndOfTrackWith(newEvents: readonly TrackEvent[]) {
    let endOfTrack = this.endOfTrack
    for (const e of newEvents) {
      if (isNoteEvent(e)) {
        endOfTrack = Math.max(endOfTrack, e.tick + e.duration)
      }
    }
    if (endOfTrack !== this.endOfTrack) {
      this.endOfTrack = endOfTrack
    }
  }

  get name() {
    return getTrackNameEvent(this.events)?.text
  }

  get color(): SignalTrackColorEvent | undefined {
    return TrackEvents.getColorEvent(this.events)
  }

  setColor(color: TrackColor | null) {
    this.mutateEvents(() => TrackEvents.setColor(color)(this._events))
  }

  getProgramNumber = (tick: number) =>
    getProgramNumberEvent(this.events, tick)?.value
  getPan = (tick: number) => getPan(this.events, tick)
  getVolume = (tick: number) => getVolume(this.events, tick)
  getTempo = (tick: number) => getTempo(this.events, tick)
  getTimeSignatureEvent = (tick: number) =>
    getTimeSignatureEvent(this.events, tick)

  setVolume(value: number, tick: number) {
    this.mutateEvents(() => TrackEvents.setVolume(value, tick)(this._events))
  }
  setPan(value: number, tick: number) {
    this.mutateEvents(() => TrackEvents.setPan(value, tick)(this._events))
  }
  setTempo = (bpm: number, tick: number) => {
    this.mutateEvents(() => TrackEvents.setTempo(bpm, tick)(this._events))
  }
  setName(text: string) {
    this.mutateEvents(() => TrackEvents.setName(text)(this._events))
  }

  get isConductorTrack() {
    return this.channel === undefined
  }

  get isRhythmTrack() {
    return this.channel === 9
  }

  clone() {
    const track = new Track()
    track.channel = this.channel
    track.addEvents(this.events.map((e) => ({ ...e })))
    return track
  }
}

createModelSchema(Track, {
  id: primitive(),
  _events: object(TickOrderedArray),
  channel: primitive(),
  endOfTrack: primitive(),
})
