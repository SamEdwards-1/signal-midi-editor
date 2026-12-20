import { Range } from "@signal-app/core"
import {
  comparer,
  computed,
  makeObservable,
  observable,
  runInAction,
} from "mobx"
import { Unsubscribe } from "../types"
import { MobxExternalStore } from "./MobxExternalStore"

interface TrackEvent {
  tick: number
}

/**
 * The events of a source that fall inside a tick range, as an external store
 * for `useSyncExternalStore`.
 *
 * Snapshot identity: `getEvents()` returns the same array until the windowed
 * events change structurally, before and after subscribing alike (see
 * MobxExternalStore). Edits outside the range, or that restore equal events,
 * neither replace the array nor notify, so consumers may memoize on it.
 */
export class EventView<T extends TrackEvent> {
  private startTick: number = 0
  private endTick: number = 0
  // Loaders clone events on every evaluation, so compare structurally
  private readonly store = new MobxExternalStore<readonly T[]>(
    () => this.windowedEvents,
    comparer.structural,
  )

  constructor(private readonly loadEvents: () => readonly T[]) {
    makeObservable<EventView<T>, "startTick" | "endTick">(this, {
      startTick: observable,
      endTick: observable,
      windowedEvents: computed({ keepAlive: false }),
    })
  }

  /** Drops all listeners and stops observing the source until the next read. */
  dispose() {
    this.store.dispose()
  }

  [Symbol.dispose]() {
    this.dispose()
  }

  get windowedEvents(): readonly T[] {
    const range = Range.create(this.startTick, this.endTick)

    return this.loadEvents().filter((e) => {
      if ("duration" in e && typeof e.duration === "number") {
        return Range.intersects(
          range,
          Range.fromLength(e.tick, e.tick + e.duration),
        )
      }
      return Range.contains(range, e.tick)
    })
  }

  setRange = (startTick: number, endTick: number) => {
    if (this.startTick === startTick && this.endTick === endTick) {
      return
    }
    // One batch, so subscribers see a single change with both ends applied
    runInAction(() => {
      this.startTick = startTick
      this.endTick = endTick
    })
  }

  getEvents = (): readonly T[] => {
    return this.store.getSnapshot()
  }

  subscribe = (callback: () => void): Unsubscribe => {
    return this.store.subscribe(callback)
  }
}
