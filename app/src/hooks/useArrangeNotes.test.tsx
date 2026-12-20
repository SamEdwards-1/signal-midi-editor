import { emptyTrack, Song, Track } from "@signal-app/core"
import { act, renderHook } from "@testing-library/react"
import { configure } from "mobx"
import { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { ArrangeCoordTransform } from "../entities/transform/ArrangeCoordTransform"
import { KeyTransform } from "../entities/transform/KeyTransform"
import { NoteCoordTransform } from "../entities/transform/NoteCoordTransform"
import { TickTransform } from "../entities/transform/TickTransform"
import { TrackTransform } from "../entities/transform/TrackTransform"
import RootStore from "../stores/RootStore"
import { SongStore } from "../stores/SongStore"
import { useArrangeNotes } from "./useArrangeNotes"
import { StoreContext } from "./useStores"

// same MobX mode as the app (src/index.tsx)
configure({ enforceActions: "never" })

const TRACK_HEIGHT = 64

// viewport state read by the mocked scroll hooks
const viewport = {
  scrollLeft: 0,
  canvasWidth: 1000,
  scrollTop: 0,
  canvasHeight: 0,
}
const tickTransform = new TickTransform(1)

vi.mock("./useTickScroll", () => ({
  useTickScroll: () => ({
    canvasWidth: viewport.canvasWidth,
    scrollLeft: viewport.scrollLeft,
    transform: tickTransform,
  }),
}))

vi.mock("./useTrackScroll", () => ({
  useTrackScroll: () => ({
    scrollTop: viewport.scrollTop,
    canvasHeight: viewport.canvasHeight,
    trackHeight: TRACK_HEIGHT,
  }),
}))

const noteTransform = new NoteCoordTransform(
  tickTransform,
  new KeyTransform(TRACK_HEIGHT / 128, 127),
)
const trackTransform = new ArrangeCoordTransform(
  tickTransform,
  new TrackTransform(TRACK_HEIGHT),
)

vi.mock("./useArrangeView", () => ({
  useArrangeView: () => ({ transform: noteTransform, trackTransform }),
}))

const note = (tick: number, duration: number) => ({
  type: "channel" as const,
  subtype: "note" as const,
  tick,
  duration,
  noteNumber: 64,
  velocity: 100,
})

// conductor + 8 tracks; track i has one note per 100 ticks of duration 50
const createSong = () => {
  const song = new Song()
  song.addTrack(new Track())
  for (let i = 0; i < 8; i++) {
    const track = emptyTrack(i)
    track.addEvents(Array.from({ length: 100 }, (_, n) => note(n * 100, 50)))
    song.addTrack(track)
  }
  return song
}

let songStore: SongStore

const wrapper = ({ children }: { children: ReactNode }) => (
  <StoreContext.Provider value={{ songStore } as unknown as RootStore}>
    {children}
  </StoreContext.Provider>
)

const rowsOf = (rects: { y: number }[]) => [
  ...new Set(rects.map((r) => Math.floor(r.y / TRACK_HEIGHT))),
]

describe("useArrangeNotes", () => {
  beforeEach(() => {
    songStore = new SongStore()
    songStore.song = createSong()
    Object.assign(viewport, {
      scrollLeft: 0,
      canvasWidth: 1000,
      scrollTop: 0,
      canvasHeight: 0,
    })
  })

  it("builds rectangles only for visible notes and rows", () => {
    viewport.canvasHeight = 3 * TRACK_HEIGHT // rows 0..2
    const { result, rerender } = renderHook(() => useArrangeNotes(), {
      wrapper,
    })
    // rows 1 and 2 have notes (row 0 is the conductor), 10 notes per row
    expect(rowsOf(result.current)).toStrictEqual([1, 2])
    expect(result.current).toHaveLength(20)

    // scroll down by 4 rows and right by 5000 ticks
    viewport.scrollTop = 4 * TRACK_HEIGHT
    viewport.scrollLeft = 5000
    act(() => rerender())
    expect(rowsOf(result.current)).toStrictEqual([4, 5, 6])
    expect(result.current).toHaveLength(30)
    expect(Math.min(...result.current.map((r) => r.x))).toBe(5000)
  })

  it("does not cull rows before the viewport is measured", () => {
    const { result } = renderHook(() => useArrangeNotes(), { wrapper })
    expect(rowsOf(result.current)).toStrictEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })

  it("keeps notes in the right rows across reorder, removal and song replacement", () => {
    viewport.canvasHeight = 10 * TRACK_HEIGHT
    const { result } = renderHook(() => useArrangeNotes(), { wrapper })
    const song = songStore.song
    const last = song.tracks[8]
    act(() => {
      last.addEvent(note(10, 990)) // marks the last track: longest note
    })
    const widestRow = () =>
      Math.floor(
        result.current.reduce((a, b) => (b.width > a.width ? b : a)).y /
          TRACK_HEIGHT,
      )
    expect(widestRow()).toBe(8)

    act(() => song.moveTrack(8, 1))
    expect(widestRow()).toBe(1)

    act(() => song.removeTrack(song.tracks[2].id))
    expect(widestRow()).toBe(1)
    expect(rowsOf(result.current)).toHaveLength(7)

    act(() => {
      songStore.song = new Song()
    })
    expect(result.current).toStrictEqual([])
  })
})
