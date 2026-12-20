import {
  emptySong,
  emptyTrack,
  Song,
  TrackEvent,
  TrackId,
} from "@signal-app/core"
import { act, renderHook } from "@testing-library/react"
import { createStore, Provider as JotaiProvider } from "jotai"
import { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useSetSong } from "../actions/song"
import RootStore from "../stores/RootStore"
import { SongStore } from "../stores/SongStore"
import { ArrangeViewProvider, useArrangeView } from "./useArrangeView"
import { useControlPane } from "./useControlPane"
import { historyBudgetAtom, useHistory } from "./useHistory"
import { PianoRollProvider, usePianoRoll } from "./usePianoRoll"
import { StoreContext } from "./useStores"

// useSetSong also resets playback, mute and the track list; those need the
// audio stack, which is irrelevant here.
vi.mock("./usePlayer", () => ({
  usePlayer: () => ({ stop: vi.fn(), reset: vi.fn(), setPosition: vi.fn() }),
}))
vi.mock("./useTrackMute", () => ({
  useTrackMute: () => ({ reset: vi.fn() }),
}))
vi.mock("./useTrackList", () => ({
  useTrackList: () => ({ setOpen: vi.fn() }),
}))
vi.mock("./useAutoSave", () => ({
  useAutoSave: () => ({ onUserExplicitAction: vi.fn() }),
}))

const note = (tick: number, noteNumber: number) =>
  ({
    type: "channel",
    subtype: "note",
    tick,
    duration: 240,
    noteNumber,
    velocity: 100,
  }) as Omit<TrackEvent, "id">

const createSong = () => {
  const song = emptySong()
  song.addTrack(emptyTrack(1))
  song.addTrack(emptyTrack(2))
  song.tracks.slice(1).forEach((track, i) => {
    track.addEvents([note(0, 60 + i), note(480, 62 + i), note(960, 64 + i)])
  })
  song.isSaved = true
  return song
}

/** Song content that must round-trip through undo/redo. */
const content = (song: Song) => ({
  name: song.name,
  tracks: song.tracks.map((t) => ({
    id: t.id,
    channel: t.channel,
    events: t.events.map((e) => ({ ...e })),
  })),
})

const setup = () => {
  const songStore = new SongStore()
  songStore.song = createSong()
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
          <ArrangeViewProvider>{children}</ArrangeViewProvider>
        </PianoRollProvider>
      </StoreContext.Provider>
    </JotaiProvider>
  )

  const { result } = renderHook(
    () => {
      const { pushHistory, undo, redo, clear, hasUndo, hasRedo, stats } =
        useHistory()
      const {
        selection,
        selectedNoteIds,
        selectedTrackId,
        setSelection,
        setSelectedNoteIds,
        setSelectedTrackId,
      } = usePianoRoll()
      const {
        selection: controlSelection,
        selectedEventIds,
        setSelection: setControlSelection,
        setSelectedEventIds,
      } = useControlPane()
      const { selection: arrangeSelection, setSelection: setArrangeSelection } =
        useArrangeView()
      const setSong = useSetSong()
      return {
        history: { pushHistory, undo, redo, clear, hasUndo, hasRedo, stats },
        pianoRoll: {
          selection,
          selectedNoteIds,
          selectedTrackId,
          setSelection,
          setSelectedNoteIds,
          setSelectedTrackId,
        },
        controlPane: {
          selection: controlSelection,
          selectedEventIds,
          setSelection: setControlSelection,
          setSelectedEventIds,
        },
        arrangeView: {
          selection: arrangeSelection,
          setSelection: setArrangeSelection,
        },
        setSong,
      }
    },
    { wrapper },
  )

  const song = () => songStore.song
  const view = () => ({
    pianoRoll: {
      selection: result.current.pianoRoll.selection,
      selectedNoteIds: result.current.pianoRoll.selectedNoteIds,
      selectedTrackId: result.current.pianoRoll.selectedTrackId,
    },
    controlPane: {
      selection: result.current.controlPane.selection,
      selectedEventIds: result.current.controlPane.selectedEventIds,
    },
    arrangeView: { selection: result.current.arrangeView.selection },
  })
  /** Records an undo entry, then applies `edit`, like the app's actions do. */
  const edit = (fn: () => void) =>
    act(() => {
      result.current.history.pushHistory()
      fn()
    })
  const undo = () => act(() => result.current.history.undo())
  const redo = () => act(() => result.current.history.redo())

  return { result, store, song, view, edit, undo, redo }
}

describe("useHistory", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("round-trips note edits together with selections and view state", () => {
    const { result, song, view, edit, undo, redo } = setup()
    const track = song().tracks[1]
    const [n1, n2] = track.events.filter((e) => e.type === "channel")

    act(() => {
      result.current.pianoRoll.setSelectedTrackId(track.id)
    })
    act(() => {
      result.current.pianoRoll.setSelection({
        fromTick: 0,
        toTick: 480,
        fromNoteNumber: 70,
        toNoteNumber: 50,
      })
      result.current.pianoRoll.setSelectedNoteIds([n1.id])
      result.current.controlPane.setSelection({ fromTick: 0, toTick: 960 })
      result.current.controlPane.setSelectedEventIds([n2.id])
      result.current.arrangeView.setSelection({
        fromTick: 0,
        toTick: 1920,
        fromTrackIndex: 1,
        toTrackIndex: 2,
      })
    })
    const beforeContent = content(song())
    const beforeView = view()

    edit(() => {
      track.updateEvent(n1.id, { tick: 120, velocity: 1 })
      track.removeEvent(n2.id)
      track.addEvent(note(1440, 72))
      result.current.pianoRoll.setSelectedNoteIds([])
      result.current.controlPane.setSelectedEventIds([])
      result.current.arrangeView.setSelection(null)
    })
    const afterContent = content(song())
    const afterView = view()
    expect(afterContent).not.toEqual(beforeContent)

    undo()
    expect(content(song())).toEqual(beforeContent)
    expect(view()).toEqual(beforeView)
    expect(result.current.history.hasUndo).toBe(false)
    expect(result.current.history.hasRedo).toBe(true)

    redo()
    expect(content(song())).toEqual(afterContent)
    expect(view()).toEqual(afterView)
    expect(result.current.history.hasUndo).toBe(true)
    expect(result.current.history.hasRedo).toBe(false)
  })

  it("restores the selection of a different track", () => {
    const { result, song, view, edit, undo } = setup()
    const [, track1, track2] = song().tracks
    const [n1] = track1.events.filter((e) => e.type === "channel")

    act(() => {
      result.current.pianoRoll.setSelectedTrackId(track1.id)
    })
    act(() => {
      result.current.pianoRoll.setSelectedNoteIds([n1.id])
    })
    edit(() => track1.updateEvent(n1.id, { velocity: 10 }))
    const beforeSwitch = view()

    // switch tracks (not an undoable action) and edit there
    act(() => {
      result.current.pianoRoll.setSelectedTrackId(track2.id)
    })
    edit(() => track2.addEvent(note(0, 30)))
    undo()
    undo()
    expect(view().pianoRoll.selectedTrackId).toBe(track1.id)
    expect(view().pianoRoll.selectedNoteIds).toEqual(
      beforeSwitch.pianoRoll.selectedNoteIds,
    )
  })

  it("round-trips control changes", () => {
    const { song, edit, undo, redo } = setup()
    const track = song().tracks[1]
    const before = content(song())

    edit(() => {
      track.setPan(10, 0)
      track.setVolume(20, 480)
      track.addEvent({
        type: "channel",
        subtype: "controller",
        controllerType: 1,
        value: 64,
        tick: 240,
      } as Omit<TrackEvent, "id">)
    })
    const after = content(song())

    undo()
    expect(content(song())).toEqual(before)
    redo()
    expect(content(song())).toEqual(after)
  })

  it("round-trips track deletion, reordering and channel changes", () => {
    const { song, edit, undo, redo } = setup()
    const states = [content(song())]

    edit(() => song().removeTrack(song().tracks[1].id))
    states.push(content(song()))
    edit(() => song().addTrack(emptyTrack(5)))
    states.push(content(song()))
    edit(() => song().moveTrack(1, 2))
    states.push(content(song()))
    edit(() => {
      song().tracks[1].channel = 9
    })
    states.push(content(song()))

    for (let i = states.length - 2; i >= 0; i--) {
      undo()
      expect(content(song())).toEqual(states[i])
    }
    for (let i = 1; i < states.length; i++) {
      redo()
      expect(content(song())).toEqual(states[i])
    }
    // track ids keep increasing after a restore, so new tracks never reuse
    // the id of a track that may be restored later
    const maxId = Math.max(...song().tracks.map((t) => t.id))
    act(() => song().addTrack(emptyTrack(6)))
    expect(song().tracks[song().tracks.length - 1].id).toBeGreaterThan(maxId)
  })

  it("clears the redo branch when a new edit follows an undo", () => {
    const { result, song, edit, undo, redo } = setup()
    const track = song().tracks[1]

    edit(() => track.addEvent(note(0, 40)))
    const afterFirst = content(song())
    edit(() => track.addEvent(note(0, 41)))
    undo()
    expect(content(song())).toEqual(afterFirst)
    expect(result.current.history.hasRedo).toBe(true)

    edit(() => track.addEvent(note(0, 42)))
    const afterBranch = content(song())
    expect(result.current.history.hasRedo).toBe(false)
    redo()
    expect(content(song())).toEqual(afterBranch)

    undo()
    expect(content(song())).toEqual(afterFirst)
  })

  it("enforces the configured budget and evicts the oldest entries", () => {
    const { result, store, song, edit, undo } = setup()
    act(() => {
      store.set(historyBudgetAtom, { maxEntries: 3, maxBytes: Infinity })
    })
    const track = song().tracks[1]
    const states = [content(song())]
    for (let i = 0; i < 6; i++) {
      edit(() => track.addEvent(note(i * 10, 30 + i)))
      states.push(content(song()))
    }
    expect(result.current.history.stats).toMatchObject({
      undoCount: 3,
      redoCount: 0,
      evicted: 3,
    })

    undo()
    undo()
    undo()
    // the oldest retained snapshot is the state before the 4th edit
    expect(content(song())).toEqual(states[3])
    expect(result.current.history.hasUndo).toBe(false)
    undo()
    expect(content(song())).toEqual(states[3])
    expect(result.current.history.stats.redoCount).toBe(3)
  })

  it("reports estimated retained bytes", () => {
    const { result, song, edit } = setup()
    const track = song().tracks[1]
    expect(result.current.history.stats.bytes).toBe(0)
    edit(() => track.addEvent(note(0, 40)))
    edit(() => track.addEvent(note(0, 41)))
    expect(result.current.history.stats.bytes).toBeGreaterThan(0)
  })

  it("keeps the document's file and cloud binding across undo and redo", () => {
    const { song, edit, undo, redo } = setup()
    const fileHandle = { name: "song.mid" } as FileSystemFileHandle
    song().fileHandle = fileHandle
    song().cloudSongId = "song-id"
    song().cloudSongDataId = "song-data-id"
    const original = song()

    edit(() => song().tracks[1].addEvent(note(0, 40)))
    undo()
    expect(song()).not.toBe(original)
    expect(song().fileHandle).toBe(fileHandle)
    expect(song().cloudSongId).toBe("song-id")
    expect(song().cloudSongDataId).toBe("song-data-id")
    redo()
    expect(song().fileHandle).toBe(fileHandle)
    expect(song().cloudSongId).toBe("song-id")
  })

  it("restores the revision-based saved state with the content", () => {
    const { song, edit, undo, redo } = setup()
    expect(song().isSaved).toBe(true)

    edit(() => song().tracks[1].addEvent(note(0, 40)))
    expect(song().isSaved).toBe(false)

    undo()
    expect(song().isSaved).toBe(true)
    redo()
    expect(song().isSaved).toBe(false)
    undo()
    expect(song().isSaved).toBe(true)

    // the restored song tracks revisions itself: no-op batches keep it
    // saved, real edits dirty it
    const track = song().tracks[1]
    act(() => {
      track.updateEvents(track.events.map((e) => ({ id: e.id, tick: e.tick })))
      track.removeEvents([123_456])
      track.addEvents([])
    })
    expect(song().isSaved).toBe(true)
    act(() => {
      track.addEvents([note(10, 41)])
    })
    expect(song().isSaved).toBe(false)
  })

  it("ignores undo and redo when there is nothing to restore", () => {
    const { result, song, undo, redo } = setup()
    const original = song()
    undo()
    redo()
    expect(song()).toBe(original)
    expect(result.current.history.stats).toMatchObject({
      undoCount: 0,
      redoCount: 0,
    })
  })

  it("clears undo and redo when the song is replaced", () => {
    const { result, song, edit, undo } = setup()
    edit(() => song().tracks[1].addEvent(note(0, 40)))
    edit(() => song().tracks[1].addEvent(note(0, 41)))
    undo()
    expect(result.current.history.hasUndo).toBe(true)
    expect(result.current.history.hasRedo).toBe(true)

    const newSong = createSong()
    act(() => result.current.setSong(newSong))
    expect(song()).toBe(newSong)
    expect(result.current.history.stats).toEqual({
      undoCount: 0,
      redoCount: 0,
      bytes: 0,
      evicted: 0,
    })
    undo()
    expect(song()).toBe(newSong)
  })

  it("restores selected track ids that exist in the restored song", () => {
    const { result, song, edit, undo } = setup()
    const removed = song().tracks[2]
    act(() => {
      result.current.pianoRoll.setSelectedTrackId(removed.id)
    })
    edit(() => {
      song().removeTrack(removed.id)
      result.current.pianoRoll.setSelectedTrackId(song().tracks[1].id)
    })
    undo()
    expect(result.current.pianoRoll.selectedTrackId).toBe(removed.id as TrackId)
    expect(song().getTrack(removed.id)).toBeDefined()
  })
})
