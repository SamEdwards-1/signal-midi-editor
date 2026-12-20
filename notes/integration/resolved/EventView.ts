import { Range } from "@signal-app/core"
import {
  action,
  computed,
  IEqualsComparer,
  makeObservable,
  observable,
} from "mobx"
import { Unsubscribe } from "../types"
import { MobxExternalStore } from "./MobxExternalStore"

/**
 * Returns the items visible in a tick range. Implementations should select
 * the visible items before copying or transforming anything (see
 * `queryTrackEvents` / `queryTrackNotes` in TrackEventIndex), so a viewport
 * change costs O(visible) rather than O(track).
 *
 * By default results are compared item by item with `===` (see `sameItems`),
 * so a query should return the stored objects rather than copies, and an
 * edited item must be a new object, as Track/OrderedArray guarantee. Queries
 * that allocate their items pass a matching `equals` to EventView.
 */
export type EventQuery<T> = (range: Range) => readonly T[]

const EMPTY: readonly never[] = Object.freeze([])

/** Whether both arrays hold the same items (`===`) in the same order. */
export const sameItems = <T>(a: readonly T[], b: readonly T[]): boolean => {
  if (a === b) {
    return true
  }
  if (a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false
    }
  }
  return true
}

/**
 * The items of a query that fall inside a tick range, as an external store
 * for `useSyncExternalStore`.
 *
 * Snapshot identity: `getEvents()` returns the same array until the windowed
 * items change according to `equals`, before and after subscribing alike
 * (see MobxExternalStore). Edits outside the range neither replace the array
 * nor notify, so consumers may memoize on it. Until a non-empty range is set
 * the snapshot is a shared frozen empty array and the query does not run.
 */
export class EventView<T> {
  private startTick: number = 0
  private endTick: number = 0
  private readonly store: MobxExternalStore<readonly T[]>

  /**
   * @param queryEvents returns the items overlapping a range
   * @param equals decides whether a new query result replaces the snapshot
   */
  constructor(
    private readonly queryEvents: EventQuery<T>,
    equals: IEqualsComparer<readonly T[]> = sameItems,
  ) {
    makeObservable<EventView<T>, "startTick" | "endTick">(this, {
      startTick: observable,
      endTick: observable,
      windowedEvents: computed({ keepAlive: false }),
      // one batch, so subscribers see a single change with both ends applied
      setRange: action,
    })
    this.store = new MobxExternalStore(() => this.windowedEvents, equals)
  }

  /** Drops all listeners and stops observing the source until the next read. */
  dispose() {
    this.store.dispose()
  }

  [Symbol.dispose]() {
    this.dispose()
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
    return this.store.getSnapshot()
  }

  subscribe = (callback: () => void): Unsubscribe => {
    return this.store.subscribe(callback)
  }
}
