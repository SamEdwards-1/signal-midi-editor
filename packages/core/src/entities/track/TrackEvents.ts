import { omit } from "lodash"
import { ControllerEvent, SetTempoEvent, TrackNameEvent } from "midifile-ts"
import { transaction } from "mobx"
import { TickOrderedArray } from "../../data/OrdererdArray/TickOrderedArray"
import { bpmToUSecPerBeat } from "../../helpers/bpm"
import { setTempoMidiEvent, trackNameMidiEvent } from "../../midi/MidiEvent"
import { isControllerEventWithType, isNoteEvent } from "./identify"
import { isNoopUpdate } from "./isNoopUpdate"
import {
  getLast,
  getTempoEvent,
  getTrackNameEvent,
  isTickBefore,
} from "./selector"
import { isSignalTrackColorEvent, SignalTrackColorEvent } from "./signalEvents"
import { TrackColor } from "./TrackColor"
import { TrackEvent, TrackEventOf } from "./TrackEvent"
import { validateMidiEvent } from "./validate"

export namespace TrackEvents {
  // array mutation

  export const updateEvent =
    <T extends TrackEvent>(id: number, obj: Partial<T>) =>
    (events: TickOrderedArray<TrackEvent>): T | null => {
      const anObj = events.get(id)
      if (anObj === undefined) {
        console.warn(`unknown id: ${id}`)
        return null
      }
      if (isNoopUpdate(anObj, obj)) {
        return null
      }
      const newObj = { ...anObj, ...obj }
      events.update(id, newObj)

      if (process.env.NODE_ENV !== "production") {
        validateMidiEvent(newObj)
      }

      return newObj as T
    }

  /**
   * Batched version of `updateEvent`. The result is the same as calling
   * `updateEvent` for each object in order (unknown ids are reported and
   * skipped, no-op edits are skipped, repeated ids are applied in order), but
   * the array is updated in a single pass.
   *
   * Returns every new event object in application order (including the
   * intermediate states of repeated ids).
   */
  export const updateEvents =
    <T extends TrackEvent>(objs: readonly Partial<T>[]) =>
    (events: TickOrderedArray<TrackEvent>): T[] => {
      const pending = new Map<number, TrackEvent>()
      const changed: T[] = []
      const validate = process.env.NODE_ENV !== "production"
      for (const obj of objs) {
        const id = obj.id
        if (id === undefined) {
          continue
        }
        const anObj = pending.get(id) ?? events.get(id)
        if (anObj === undefined) {
          console.warn(`unknown id: ${id}`)
          continue
        }
        if (isNoopUpdate(anObj, obj)) {
          continue
        }
        const newObj = { ...anObj, ...obj } as TrackEvent
        if (validate) {
          validateMidiEvent(newObj)
        }
        pending.set(id, newObj)
        changed.push(newObj as T)
      }
      if (pending.size > 0) {
        events.updateMany(Array.from(pending.values()))
      }
      return changed
    }

  /**
   * Validate an event before it is added and strip the properties that are
   * not stored in tracks.
   */
  export const toAddableEvent = <T extends TrackEvent>(
    e: Omit<T, "id"> & { subtype?: string },
  ): Omit<T, "id"> => {
    if (!("tick" in e) || isNaN(e.tick)) {
      throw new Error("invalid event is added")
    }
    if ("subtype" in e && e.subtype === "endOfTrack") {
      throw new Error("endOfTrack event is added")
    }
    return omit(e, ["deltaTime", "channel"]) as Omit<T, "id">
  }

  export const addEvent =
    <T extends TrackEvent>(e: Omit<T, "id"> & { subtype?: string }) =>
    (events: TickOrderedArray<TrackEvent>): T => {
      return events.create(toAddableEvent(e) as T) as T
    }

  export const getRedundantEvents =
    <T extends TrackEvent>(
      event: Omit<T, "id"> & { subtype?: string; controllerType?: number },
    ) =>
    (events: readonly TrackEvent[]): TrackEvent[] => {
      return events.filter(
        (e) =>
          e.type === event.type &&
          e.tick === event.tick &&
          ("subtype" in e && "subtype" in event
            ? e.subtype === event.subtype
            : true) &&
          ("controllerType" in e && "controllerType" in event
            ? e.controllerType === event.controllerType
            : true),
      )
    }

  export const createOrUpdate =
    <T extends TrackEvent>(
      newEvent: Omit<T, "id"> & { subtype?: string; controllerType?: number },
    ) =>
    (anEvents: TickOrderedArray<TrackEvent>): T => {
      const events = getRedundantEvents(newEvent)(anEvents.getArray())

      if (events.length > 0) {
        transaction(() => {
          events.forEach((e) => {
            updateEvent(e.id, { ...newEvent, id: e.id } as Partial<T>)(anEvents)
          })
        })
        return events[0] as T
      } else {
        return addEvent(newEvent)(anEvents)
      }
    }

  export const getMaxTick = (events: readonly TrackEvent[]) => {
    let maxTick = 0
    // Use for loop instead of map/filter to avoid the error `Maximum call stack size exceeded`
    for (const e of events) {
      const tick = isNoteEvent(e) ? e.tick + e.duration : e.tick
      maxTick = Math.max(maxTick, tick)
    }
    return maxTick
  }

  const setControllerValue =
    (controllerType: number, tick: number, value: number) =>
    (events: TickOrderedArray<TrackEvent>) => {
      const e = getLast(
        events
          .getArray()
          .filter(isControllerEventWithType(controllerType))
          .filter(isTickBefore(tick)),
      )
      if (e !== undefined) {
        updateEvent<TrackEventOf<ControllerEvent>>(e.id, {
          value,
        })(events)
      } else {
        // If there are no controller events, we insert new event at the head of the track
        addEvent<TrackEventOf<ControllerEvent>>({
          type: "channel",
          subtype: "controller",
          controllerType,
          tick: 0,
          value,
        })(events)
      }
    }

  export const setVolume =
    (value: number, tick: number) => (events: TickOrderedArray<TrackEvent>) =>
      setControllerValue(7, tick, value)(events)

  export const setPan =
    (value: number, tick: number) => (events: TickOrderedArray<TrackEvent>) =>
      setControllerValue(10, tick, value)(events)

  export const setTempo =
    (bpm: number, tick: number) => (events: TickOrderedArray<TrackEvent>) => {
      const e = getTempoEvent(events.getArray(), tick)
      const microsecondsPerBeat = Math.floor(bpmToUSecPerBeat(bpm))
      if (e !== undefined) {
        updateEvent<TrackEventOf<SetTempoEvent>>(e.id, {
          microsecondsPerBeat,
        })(events)
      } else {
        addEvent<TrackEventOf<SetTempoEvent>>({
          ...setTempoMidiEvent(0, microsecondsPerBeat),
          tick: 0,
        })(events)
      }
    }

  export const setName =
    (text: string) => (events: TickOrderedArray<TrackEvent>) => {
      const e = getTrackNameEvent(events.getArray())
      if (e !== undefined) {
        updateEvent<TrackEventOf<TrackNameEvent>>(e.id, { text })(events)
      } else {
        addEvent<TrackEventOf<TrackNameEvent>>({
          ...trackNameMidiEvent(0, text),
          tick: 0,
        })(events)
      }
    }

  export const getColorEvent = (
    events: readonly TrackEvent[],
  ): SignalTrackColorEvent | undefined => {
    return events.filter(isSignalTrackColorEvent)[0]
  }

  export const setColor =
    (color: TrackColor | null) => (events: TickOrderedArray<TrackEvent>) => {
      const e = getColorEvent(events.getArray())
      if (color === null) {
        if (e !== undefined) {
          events.remove(e.id)
        }
        return
      }
      if (e !== undefined) {
        updateEvent<SignalTrackColorEvent>(e.id, color)(events)
      } else {
        addEvent<TrackEventOf<SignalTrackColorEvent>>({
          tick: 0,
          type: "channel",
          subtype: "signal",
          signalEventType: "trackColor",
          ...color,
        })(events)
      }
    }
}
