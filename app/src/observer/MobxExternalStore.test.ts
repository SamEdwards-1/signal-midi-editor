import { isEqual } from "lodash"
import { getObserverTree, observable, runInAction } from "mobx"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  MobxExternalStore,
  UNSUBSCRIBED_TRACKING_MS,
} from "./MobxExternalStore"

const observerCount = (thing: object, property?: string) =>
  getObserverTree(thing, property).observers?.length ?? 0

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

// Allocates a new array on every evaluation and uses Object.is equality, the
// hardest case for snapshot identity.
function setup() {
  const source = observable({ items: [1, 2, 3], other: 0 })
  const derive = vi.fn(() => source.items.map((x) => x * 10))
  const store = new MobxExternalStore(derive)
  return { source, derive, store }
}

describe("MobxExternalStore", () => {
  it("keeps an allocating snapshot stable before, during and after subscription", () => {
    const { source, derive, store } = setup()
    const first = store.getSnapshot()
    expect(store.getSnapshot()).toBe(first)
    runInAction(() => source.other++)
    expect(store.getSnapshot()).toBe(first)

    const unsubscribe = store.subscribe(() => {})
    expect(store.getSnapshot()).toBe(first)
    unsubscribe()
    const resubscribe = store.subscribe(() => {})
    expect(store.getSnapshot()).toBe(first)
    resubscribe()
    expect(derive).toHaveBeenCalledTimes(1)
  })

  it("stores the new snapshot before notifying listeners", () => {
    const { source, store } = setup()
    const seen: number[][] = []
    store.subscribe(() => seen.push(store.getSnapshot()))
    runInAction(() => source.items.push(4))
    expect(seen).toEqual([[10, 20, 30, 40]])
    store.dispose()
  })

  it("does not notify when the comparer reports an equal value", () => {
    const source = observable({ items: [1, 2] })
    const store = new MobxExternalStore(
      () => source.items.filter((x) => x > 1),
      isEqual,
    )
    const listener = vi.fn()
    store.subscribe(listener)
    const before = store.getSnapshot()
    runInAction(() => source.items.unshift(0))
    expect(listener).not.toHaveBeenCalled()
    expect(store.getSnapshot()).toBe(before)
    store.dispose()
  })

  it("does not call a listener that was unsubscribed during notification", () => {
    const { source, store } = setup()
    const second = vi.fn()
    let unsubscribeSecond = () => {}
    store.subscribe(() => unsubscribeSecond())
    unsubscribeSecond = store.subscribe(second)
    runInAction(() => source.items.push(4))
    expect(second).not.toHaveBeenCalled()
    store.dispose()
  })

  it("stops tracking a read that is never subscribed after the grace period", () => {
    const { source, store } = setup()
    const first = store.getSnapshot()
    vi.advanceTimersByTime(UNSUBSCRIBED_TRACKING_MS - 1)
    expect(observerCount(source, "items")).toBeGreaterThan(0)
    vi.advanceTimersByTime(1)
    expect(observerCount(source, "items")).toBe(0)
    // Without tracking, Object.is cannot prove the new array is unchanged
    expect(store.getSnapshot()).not.toBe(first)
    expect(store.getSnapshot()).toEqual(first)
  })

  it("keeps a read's snapshot when a subscriber arrives within the grace period", () => {
    const { source, store } = setup()
    const first = store.getSnapshot()
    vi.advanceTimersByTime(UNSUBSCRIBED_TRACKING_MS / 2)
    store.subscribe(() => {})
    vi.advanceTimersByTime(UNSUBSCRIBED_TRACKING_MS)
    expect(store.getSnapshot()).toBe(first)
    expect(observerCount(source, "items")).toBeGreaterThan(0)
    store.dispose()
    expect(observerCount(source, "items")).toBe(0)
  })

  it("reuses a previous value that equals the first derived value", () => {
    const source = observable({ items: [1, 2] })
    const previous = [1, 2]
    const reused = new MobxExternalStore(() => source.items.slice(), isEqual, {
      value: previous,
    })
    expect(reused.getSnapshot()).toBe(previous)

    const replaced = new MobxExternalStore(
      () => source.items.slice(),
      isEqual,
      {
        value: [9],
      },
    )
    expect(replaced.getSnapshot()).toEqual([1, 2])
    reused.dispose()
    replaced.dispose()
  })

  it("rethrows derivation errors from getSnapshot and recovers", () => {
    const source = observable({ fail: true, value: 1 })
    const store = new MobxExternalStore(() => {
      if (source.fail) {
        throw new Error("boom")
      }
      return source.value
    })
    expect(() => store.getSnapshot()).toThrow("boom")
    const listener = vi.fn()
    store.subscribe(listener)
    runInAction(() => (source.fail = false))
    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot()).toBe(1)

    runInAction(() => (source.fail = true))
    expect(listener).toHaveBeenCalledTimes(2)
    expect(() => store.getSnapshot()).toThrow("boom")
    store.dispose()
  })
})
