import { IEqualsComparer, Reaction, untracked } from "mobx"
import { Unsubscribe } from "../types"

/**
 * How long a store that has been read but never subscribed keeps tracking
 * its dependencies. React reads snapshots while rendering and subscribes
 * later, in a passive effect that can run a few tasks after the render; the
 * cached snapshot is only guaranteed to stay identical across that gap while
 * it is being tracked.
 */
export const UNSUBSCRIBED_TRACKING_MS = 1000

/**
 * A `useSyncExternalStore` source over a MobX derivation.
 *
 * Snapshot identity contract:
 * - `getSnapshot()` returns the same reference (`Object.is`) until the
 *   derived value changes according to `equals`. This holds before the first
 *   subscriber, while subscribed, and across unsubscribe/resubscribe.
 *   After the store stops tracking (see below) a read derives again and keeps
 *   the cached reference only if `equals` says the value is unchanged.
 * - Listeners run after the new snapshot is stored, so reading it inside a
 *   listener returns the new value. A change that `equals` the current
 *   snapshot does not notify.
 * - A read inside a MobX batch that has changed a dependency derives a fresh
 *   value; listeners are notified when the batch ends.
 *
 * Lifecycle: a MobX `Reaction` tracks `derive` from the first read or
 * subscription. It is disposed
 * - right away when a dependency changes while there are no listeners,
 * - in a microtask after the last listener unsubscribes, unless one
 *   subscribes again first (React Strict Mode resubscribes synchronously),
 * - UNSUBSCRIBED_TRACKING_MS after a read if nobody has subscribed by then,
 * - on `dispose()`, which also drops all listeners.
 * The store stays usable after any of these; the next read or subscription
 * starts tracking again.
 */
export class MobxExternalStore<T> {
  private snapshot: T
  private failure: { error: unknown } | null = null
  private hasSnapshot: boolean
  private revision = 0
  private notifiedRevision = 0
  private readonly listeners = new Set<() => void>()
  private reaction: Reaction | null = null
  private releaseTimer: ReturnType<typeof setTimeout> | null = null
  private releaseToken = 0

  /**
   * @param derive reads MobX observables and returns the snapshot value
   * @param equals decides whether a newly derived value replaces the snapshot
   * @param previous a value to reuse as the snapshot if the first derived
   *   value `equals` it (e.g. the snapshot of the store this one replaces)
   */
  constructor(
    private readonly derive: () => T,
    private readonly equals: IEqualsComparer<T> = Object.is,
    previous?: { value: T },
  ) {
    this.hasSnapshot = previous !== undefined
    this.snapshot = previous?.value as T
  }

  getSnapshot = (): T => {
    if (this.reaction === null) {
      this.track()
      if (this.listeners.size === 0) {
        this.scheduleRelease(UNSUBSCRIBED_TRACKING_MS)
      }
    } else if (this.reaction.isScheduled) {
      // A dependency changed in a batch whose reactions have not run yet.
      this.accept(untracked(this.derive))
    }
    if (this.failure !== null) {
      throw this.failure.error
    }
    return this.snapshot
  }

  subscribe = (listener: () => void): Unsubscribe => {
    if (this.listeners.size === 0) {
      this.cancelRelease()
      if (this.reaction === null) {
        // React compares snapshots right after subscribing, so a value that
        // changed while nobody was tracking needs no notification here.
        this.track()
      }
      this.notifiedRevision = this.revision
    }
    this.listeners.add(listener)
    return () => {
      if (this.listeners.delete(listener) && this.listeners.size === 0) {
        this.scheduleRelease("microtask")
      }
    }
  }

  dispose() {
    this.listeners.clear()
    this.release()
  }

  private track() {
    this.reaction ??= new Reaction("MobxExternalStore", this.onInvalidate)
    const result: { value?: T; failure?: { error: unknown } } = {}
    this.reaction.track(() => {
      try {
        result.value = this.derive()
      } catch (error) {
        result.failure = { error }
      }
    })
    if (result.failure !== undefined) {
      this.failure = result.failure
      this.revision++
    } else {
      this.accept(result.value as T)
    }
  }

  private accept(value: T) {
    if (
      this.failure === null &&
      this.hasSnapshot &&
      this.equals(this.snapshot, value)
    ) {
      return
    }
    this.snapshot = value
    this.hasSnapshot = true
    this.failure = null
    this.revision++
  }

  private onInvalidate = () => {
    if (this.listeners.size === 0) {
      // Nobody to notify: stop tracking rather than derive eagerly.
      this.release()
      return
    }
    this.track()
    if (this.revision !== this.notifiedRevision) {
      this.notifiedRevision = this.revision
      this.listeners.forEach((listener) => listener())
    }
  }

  private scheduleRelease(delay: number | "microtask") {
    this.cancelRelease()
    const token = this.releaseToken
    const releaseIfIdle = () => {
      if (token === this.releaseToken && this.listeners.size === 0) {
        this.release()
      }
    }
    if (delay === "microtask") {
      queueMicrotask(releaseIfIdle)
    } else {
      this.releaseTimer = setTimeout(releaseIfIdle, delay)
    }
  }

  private cancelRelease() {
    this.releaseToken++
    if (this.releaseTimer !== null) {
      clearTimeout(this.releaseTimer)
      this.releaseTimer = null
    }
  }

  private release() {
    this.cancelRelease()
    this.reaction?.dispose()
    this.reaction = null
  }
}
