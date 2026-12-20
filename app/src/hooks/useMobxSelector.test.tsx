import { emptySong, emptyTrack } from "@signal-app/core"
import { act, render } from "@testing-library/react"
import { isEqual } from "lodash"
import {
  computed,
  getObserverTree,
  IEqualsComparer,
  makeObservable,
  observable,
  runInAction,
} from "mobx"
import { Profiler, ReactNode, StrictMode } from "react"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  MockInstance,
  vi,
} from "vitest"
import { SongStore } from "../stores/SongStore"
import { useMobxGetter, useMobxSelector } from "./useMobxSelector"

const observerCount = (thing: object, property?: string) =>
  getObserverTree(thing, property).observers?.length ?? 0

const CACHE_WARNING = "getSnapshot should be cached"

// Renders `ui` inside <StrictMode> and a <Profiler> that counts React commits.
function renderCounting(ui: ReactNode) {
  const stats = { commits: 0 }
  const wrap = (node: ReactNode) => (
    <StrictMode>
      <Profiler id="probe" onRender={() => stats.commits++}>
        {node}
      </Profiler>
    </StrictMode>
  )
  const result = render(wrap(ui))
  return {
    stats,
    container: result.container,
    rerender: (node: ReactNode) => result.rerender(wrap(node)),
    unmount: result.unmount,
  }
}

let consoleError: MockInstance<typeof console.error>

beforeEach(() => {
  consoleError = vi.spyOn(console, "error")
})

afterEach(() => {
  const cacheWarnings = consoleError.mock.calls.filter((args) =>
    String(args[0]).includes(CACHE_WARNING),
  )
  consoleError.mockRestore()
  expect(cacheWarnings).toEqual([])
})

describe("useMobxSelector", () => {
  it("returns a cached snapshot for an allocating selector with default equality", () => {
    const source = observable({ items: [1, 2, 3], other: 0 })
    const seen: number[][] = []
    function Ids() {
      const ids = useMobxSelector(() => source.items.map((x) => x * 10), [])
      seen.push(ids)
      return <span>{ids.join(",")}</span>
    }

    const { stats, container } = renderCounting(<Ids />)
    expect(container.textContent).toBe("10,20,30")
    expect(stats.commits).toBe(1)
    // Strict Mode renders twice; both renders and the commit see one snapshot
    expect(new Set(seen).size).toBe(1)

    act(() => runInAction(() => source.other++))
    expect(stats.commits).toBe(1)

    act(() => runInAction(() => source.items.push(4)))
    expect(container.textContent).toBe("10,20,30,40")
    expect(stats.commits).toBe(2)
  })

  it("returns a cached snapshot for a computed getter read before subscription", () => {
    class Store {
      items = [1, 2]
      constructor() {
        makeObservable(this, { items: observable, doubled: computed })
      }
      get doubled() {
        return this.items.map((x) => x * 2)
      }
    }
    const store = new Store()
    function Doubled() {
      const doubled = useMobxGetter(store, "doubled")
      return <span>{doubled.join(",")}</span>
    }

    const { stats, container } = renderCounting(<Doubled />)
    expect(container.textContent).toBe("2,4")
    expect(stats.commits).toBe(1)

    act(() => runInAction(() => store.items.push(3)))
    expect(container.textContent).toBe("2,4,6")
    expect(stats.commits).toBe(2)
  })

  it("uses the custom equality function to decide snapshot identity", () => {
    const source = observable({ items: [1, 2, 3] })
    const seen: number[][] = []
    function Big() {
      const big = useMobxSelector(
        () => source.items.filter((x) => x > 1),
        [],
        isEqual,
      )
      seen.push(big)
      return <span>{big.join(",")}</span>
    }

    const { stats, container } = renderCounting(<Big />)
    const first = seen[seen.length - 1]
    expect(stats.commits).toBe(1)

    // The filtered result is deep-equal, so the snapshot and UI stay put
    act(() => runInAction(() => source.items.unshift(0)))
    expect(stats.commits).toBe(1)
    expect(seen[seen.length - 1]).toBe(first)

    act(() => runInAction(() => source.items.push(5)))
    expect(container.textContent).toBe("2,3,5")
    expect(stats.commits).toBe(2)
  })

  it("keeps the previous snapshot while a coarse comparer reports equality", () => {
    const source = observable({ items: ["a", "b"] })
    const sameLength: IEqualsComparer<string[]> = (a, b) =>
      a.length === b.length
    function Items() {
      const items = useMobxSelector(() => source.items.slice(), [], sameLength)
      return <span>{items.join(",")}</span>
    }

    const { stats, container } = renderCounting(<Items />)
    act(() => runInAction(() => (source.items[0] = "z")))
    expect(container.textContent).toBe("a,b")
    expect(stats.commits).toBe(1)

    act(() => runInAction(() => source.items.push("c")))
    expect(container.textContent).toBe("z,b,c")
    expect(stats.commits).toBe(2)
  })

  it("re-selects when dependencies change and drops the old selector", async () => {
    vi.useFakeTimers()
    try {
      const a = observable({ values: [1] })
      const b = observable({ values: [2] })
      function Values({ store }: { store: typeof a }) {
        const values = useMobxSelector(() => store.values.slice(), [store])
        return <span>{values.join(",")}</span>
      }

      const { stats, container, rerender } = renderCounting(
        <Values store={a} />,
      )
      expect(container.textContent).toBe("1")

      rerender(<Values store={b} />)
      expect(container.textContent).toBe("2")
      const commitsAfterSwitch = stats.commits

      await Promise.resolve()
      expect(observerCount(a, "values")).toBe(0)
      act(() => runInAction(() => a.values.push(9)))
      expect(stats.commits).toBe(commitsAfterSwitch)
      expect(container.textContent).toBe("2")

      act(() => runInAction(() => b.values.push(3)))
      expect(container.textContent).toBe("2,3")
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps the previous snapshot when new dependencies select an equal value", () => {
    const source = observable({ items: [1, 2, 3] })
    const seen: number[][] = []
    function Above({ min }: { min: number }) {
      const above = useMobxSelector(
        () => source.items.filter((x) => x > min),
        [min],
        isEqual,
      )
      seen.push(above)
      return <span>{above.join(",")}</span>
    }

    const { container, rerender } = renderCounting(<Above min={1} />)
    const first = seen[seen.length - 1]
    rerender(<Above min={1.5} />)
    expect(seen[seen.length - 1]).toBe(first)
    rerender(<Above min={2} />)
    expect(container.textContent).toBe("3")
  })

  it("follows song replacement", () => {
    const songStore = new SongStore()
    function TrackIds() {
      const trackIds = useMobxSelector(
        () => songStore.song.tracks.map((track) => track.id),
        [songStore],
        isEqual,
      )
      return <span>{trackIds.join(",")}</span>
    }

    const { stats, container } = renderCounting(<TrackIds />)
    expect(container.textContent).toBe("0,1")
    expect(stats.commits).toBe(1)

    const nextSong = emptySong()
    nextSong.addTrack(emptyTrack(1))
    act(() => runInAction(() => (songStore.song = nextSong)))
    expect(container.textContent).toBe("0,1,2")
    expect(stats.commits).toBe(2)

    // A new song with the same track ids yields an equal snapshot: no commit
    act(() => runInAction(() => (songStore.song = emptySong())))
    act(() => runInAction(() => (songStore.song = emptySong())))
    expect(container.textContent).toBe("0,1")
    expect(stats.commits).toBe(3)
  })

  it("updates every subscriber in a single commit", () => {
    const source = observable({ items: [1] })
    function Sum() {
      const sum = useMobxSelector(
        () => source.items.reduce((a, b) => a + b, 0),
        [],
      )
      return <span>{sum}</span>
    }
    function List() {
      const list = useMobxSelector(() => source.items.slice(), [])
      return <span>{list.join(",")}</span>
    }

    const { stats, container } = renderCounting(
      <>
        <Sum />
        <List />
        <List />
      </>,
    )
    expect(container.textContent).toBe("111")
    expect(stats.commits).toBe(1)

    act(() => runInAction(() => source.items.push(2)))
    expect(container.textContent).toBe("31,21,2")
    expect(stats.commits).toBe(2)
  })

  it("releases reactions on Strict Mode unmount and sends no updates afterwards", async () => {
    vi.useFakeTimers()
    try {
      const source = observable({ items: [1] })
      let renders = 0
      function List() {
        renders++
        const list = useMobxSelector(() => source.items.slice(), [])
        return <span>{list.join(",")}</span>
      }

      const { unmount } = renderCounting(<List />)
      expect(observerCount(source, "items")).toBeGreaterThan(0)
      unmount()
      await Promise.resolve()
      expect(observerCount(source, "items")).toBe(0)

      const rendersAtUnmount = renders
      act(() => runInAction(() => source.items.push(2)))
      expect(renders).toBe(rendersAtUnmount)
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
