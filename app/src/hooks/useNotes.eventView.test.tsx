import { emptySong, NoteEvent, TrackEvent } from "@signal-app/core"
import { act, renderHook } from "@testing-library/react"
import { createStore, Provider as JotaiProvider } from "jotai"
import { configure } from "mobx"
import { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import RootStore from "../stores/RootStore"
import { SongStore } from "../stores/SongStore"
import { useNotes } from "./useNotes"
import { PianoRollProvider, PianoRollScope, usePianoRoll } from "./usePianoRoll"
import { StoreContext } from "./useStores"
import { useTickScroll } from "./useTickScroll"

// useNotes (#634) on the real piano roll EventView: the per-track interval
// index (#633) behind a snapshot-caching external store (#631).

// same MobX mode as the app (src/index.tsx)
configure({ enforceActions: "never" })

vi.mock("./usePlayer", () => ({
  usePlayer: () => ({
    isPlaying: false,
    position: 0,
    stop: vi.fn(),
    reset: vi.fn(),
    setPosition: vi.fn(),
  }),
}))

const note = (tick: number, noteNumber = 60) =>
  ({
    type: "channel",
    subtype: "note",
    tick,
    duration: 50,
    noteNumber,
    velocity: 100,
  }) as Omit<TrackEvent, "id">

const setup = () => {
  const song = emptySong()
  const track = song.tracks[1]
  // one note every 100 ticks up to tick 99_900
  track.addEvents(Array.from({ length: 1000 }, (_, i) => note(i * 100)))
  const songStore = new SongStore()
  songStore.song = song
  const rootStore = {
    songStore,
    midiInput: { on: () => () => {} },
    midiMonitor: { channel: 0 },
    midiRecorder: { trackId: 0 },
  } as unknown as RootStore
  const store = createStore()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <JotaiProvider store={store}>
      <StoreContext.Provider value={rootStore}>
        <PianoRollProvider>
          <PianoRollScope>{children}</PianoRollScope>
        </PianoRollProvider>
      </StoreContext.Provider>
    </JotaiProvider>
  )
  const { result } = renderHook(
    () => {
      const notes = useNotes()
      const { setSelectedTrackId } = usePianoRoll()
      const { setCanvasWidth, transform } = useTickScroll()
      return { notes, setSelectedTrackId, setCanvasWidth, transform }
    },
    { wrapper },
  )
  act(() => {
    result.current.setSelectedTrackId(track.id)
    result.current.setCanvasWidth(1000)
  })
  const endTick = result.current.transform.getTick(1000)
  return { result, track, endTick }
}

describe("useNotes over the piano roll EventView", () => {
  it("derives only the visible notes and keeps them across off-screen edits", () => {
    const { result, track, endTick } = setup()
    const visible = track.events.filter(
      (e): e is NoteEvent => "noteNumber" in e && e.tick < endTick,
    )
    expect(visible.length).toBeGreaterThan(0)
    expect(visible.length).toBeLessThan(1000)
    expect(result.current.notes.map((n) => n.id)).toStrictEqual(
      visible.map((e) => e.id),
    )

    const before = result.current.notes
    act(() => {
      track.addEvent(note(500_000))
      track.updateEvents(
        track.events
          .filter((e) => e.tick > endTick + 1000 && "noteNumber" in e)
          .slice(0, 100)
          .map((e) => ({ id: e.id, velocity: 1 })),
      )
    })
    expect(result.current.notes).toBe(before)
  })

  it("replaces only the item of an edited note", () => {
    const { result, track } = setup()
    const before = result.current.notes
    const target = before[1]
    act(() => {
      track.updateEvent<NoteEvent>(target.id, { velocity: 1 })
    })
    const after = result.current.notes
    expect(after).not.toBe(before)
    expect(after).toHaveLength(before.length)
    after.forEach((item, i) => {
      if (item.id === target.id) {
        expect(item).not.toBe(before[i])
        expect(item.velocity).toBe(1)
      } else {
        expect(item).toBe(before[i])
      }
    })
  })
})
