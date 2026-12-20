import { Range } from "@signal-app/core"
import { action, computed, makeObservable, observable, observe } from "mobx"
import { Unsubscribe } from "../types"

/**
 * Returns the items visible in a tick range. Implementations should select
 * the visible items before copying or transforming anything (see
 * `queryTrackEvents` / `queryTrackNotes` in TrackEventIndex), so a viewport
 * change costs O(visible) rather than O(track).
 */
export type EventQuery<T> = (range: Range) => readonly T[]

const EMPTY: readonly never[] = Object.freeze([])

export class EventView<T> {
  private startTick: number = 0
  private endTick: number = 0
  private listeners: Set<() => void> = new Set()
  private unregisterReaction: Unsubscribe | null = null

  constructor(private readonly queryEvents: EventQuery<T>) {
    makeObservable<EventView<T>, "startTick" | "endTick">(this, {
      startTick: observable,
      endTick: observable,
      windowedEvents: computed({ keepAlive: false }),
      // one re-query per range change instead of one per bound
      setRange: action,
    })
  }

  dispose() {
    this.unregisterReaction?.()
    this.unregisterReaction = null
    this.listeners.clear()
  }

  [Symbol.dispose]() {
    this.dispose()
  }

  private registerReaction = () => {
    this.unregisterReaction?.()
    this.unregisterReaction = observe(
      this,
      "windowedEvents",
      this.notifyListeners,
    )
  }

  get windowedEvents(): readonly T[] {
    // An empty viewport (e.g. before the first setRange) shows nothing; skip
    // the query so mounting a view does not index tracks it never displays.
    if (!(this.startTick < this.endTick)) {
      return EMPTY
    }
    return this.queryEvents(Range.create(this.startTick, this.endTick))
  }

  setRange = (startTick: number, endTick: number) => {
    if (this.startTick === startTick && this.endTick === endTick) {
      return
    }
    this.startTick = startTick
    this.endTick = endTick
  }

  getEvents = (): readonly T[] => {
    return this.windowedEvents
  }

  subscribe = (callback: () => void): Unsubscribe => {
    this.listeners.add(callback)
    if (this.listeners.size === 1) {
      this.registerReaction()
    }
    return () => {
      this.listeners.delete(callback)
      if (this.listeners.size === 0) {
        this.unregisterReaction?.()
        this.unregisterReaction = null
      }
    }
  }

  private notifyListeners = () => {
    this.listeners.forEach((listener) => listener())
  }
}
