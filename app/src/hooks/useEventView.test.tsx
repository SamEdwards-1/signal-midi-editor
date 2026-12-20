import {
  isEventOverlapRange,
  NoteEvent,
  Track,
  TrackEvent,
  TrackId,
} from "@signal-app/core"
import { act, render } from "@testing-library/react"
import { getObserverTree, observable, runInAction } from "mobx"
import { Profiler, ReactNode, StrictMode, useLayoutEffect } from "react"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  MockInstance,
  vi,
} from "vitest"
import { EventView } from "../observer/EventView"
import { trackEventSnapshot } from "../observer/TrackEventIndex"
import RootStore from "../stores/RootStore"
import { SongStore } from "../stores/SongStore"
import { useEventView, useEventViewForTrack } from "./useEventView"
import { StoreContext } from "./useStores"

// whether any view still reads the track's (shared, cached) event index
const isObserved = (track: Track) =>
  (getObserverTree(trackEventSnapshot(track)).observers?.length ?? 0) > 0

const CACHE_WARNING = "getSnapshot should be cached"

function renderCounting(ui: ReactNode, songStore?: SongStore) {
  const stats = { commits: 0 }
  const wrap = (node: ReactNode) => (
    <StrictMode>
      <StoreContext.Provider value={{ songStore } as unknown as RootStore}>
        <Profiler id="probe" onRender={() => stats.commits++}>
          {node}
        </Profiler>
      </StoreContext.Provider>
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

const note = (id: number, tick: number): NoteEvent => ({
  id,
  type: "channel",
  subtype: "note",
  tick,
  duration: 10,
  noteNumber: 60,
  velocity: 100,
})

// Like a track: immutable events in a shallow observable array, and a query
// that returns the stored events
function setupView() {
  const source = observable(
    { events: [note(1, 0), note(2, 480), note(3, 5000)] as TrackEvent[] },
    { events: observable.shallow },
  )
  const view = new EventView<TrackEvent>((range) =>
    source.events.filter(isEventOverlapRange(range)),
  )
  view.setRange(0, 1000)
  return { source, view }
}

describe("useEventView", () => {
  it("mounts with one commit and one stable snapshot under Strict Mode", () => {
    const { view } = setupView()
    const seen: (readonly TrackEvent[])[] = []
    function Notes() {
      const events = useEventView(view)
      seen.push(events)
      return <span>{events.map((e) => e.id).join(",")}</span>
    }

    const { stats, container } = renderCounting(<Notes />)
    expect(container.textContent).toBe("1,2")
    expect(stats.commits).toBe(1)
    expect(new Set(seen).size).toBe(1)
  })

  it("commits once per real change and not for off-screen edits", () => {
    const { source, view } = setupView()
    function Notes() {
      const events = useEventView(view)
      return <span>{events.map((e) => e.id).join(",")}</span>
    }

    const { stats, container } = renderCounting(<Notes />)
    act(() => view.setRange(400, 6000))
    expect(container.textContent).toBe("2,3")
    expect(stats.commits).toBe(2)

    act(() => runInAction(() => source.events.push(note(4, 9000))))
    expect(stats.commits).toBe(2)

    act(() => runInAction(() => source.events.push(note(5, 600))))
    expect(container.textContent).toBe("2,3,5")
    expect(stats.commits).toBe(3)
  })

  it("updates several consumers of one view in a single commit", () => {
    const { source, view } = setupView()
    function Count() {
      return <span>{useEventView(view).length}</span>
    }

    const { stats, container } = renderCounting(
      <>
        <Count />
        <Count />
      </>,
    )
    expect(container.textContent).toBe("22")
    act(() => runInAction(() => source.events.push(note(4, 600))))
    expect(container.textContent).toBe("33")
    expect(stats.commits).toBe(2)
  })
})

describe("useEventViewForTrack", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function TrackNotes({ trackId }: { trackId: TrackId }) {
    const view = useEventViewForTrack(trackId)
    useLayoutEffect(() => view.setRange(0, 10000), [view])
    const events = useEventView(view as EventView<TrackEvent>)
    return <span>{events.filter((e) => "noteNumber" in e).length}</span>
  }

  const addNote = (songStore: SongStore, trackId: TrackId, tick: number) =>
    songStore.song.getTrack(trackId)?.addEvent<NoteEvent>({
      type: "channel",
      subtype: "note",
      tick,
      duration: 10,
      noteNumber: 60,
      velocity: 100,
    })

  it("keeps updating after the Strict Mode remount and releases the view on unmount", () => {
    const songStore = new SongStore()
    const track = songStore.song.tracks[1]
    const trackId = track.id

    const { container, unmount } = renderCounting(
      <TrackNotes trackId={trackId} />,
      songStore,
    )
    expect(container.textContent).toBe("0")
    act(() => addNote(songStore, trackId, 100))
    expect(container.textContent).toBe("1")

    expect(isObserved(track)).toBe(true)
    unmount()
    vi.runOnlyPendingTimers()
    expect(isObserved(track)).toBe(false)
  })

  it("switches tracks and releases the previous track's view", () => {
    const songStore = new SongStore()
    const conductorId = songStore.song.tracks[0].id
    const track = songStore.song.tracks[1]
    const trackId = track.id
    addNote(songStore, trackId, 100)

    const { stats, container, rerender } = renderCounting(
      <TrackNotes trackId={trackId} />,
      songStore,
    )
    expect(container.textContent).toBe("1")

    rerender(<TrackNotes trackId={conductorId} />)
    expect(container.textContent).toBe("0")
    vi.runOnlyPendingTimers()
    expect(isObserved(track)).toBe(false)

    const commits = stats.commits
    act(() => addNote(songStore, trackId, 200))
    expect(stats.commits).toBe(commits)
  })
})
