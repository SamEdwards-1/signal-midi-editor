import { NoteEvent, TrackEvent } from "@signal-app/core"
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { KeyTransform } from "../entities/transform/KeyTransform"
import { NoteCoordTransform } from "../entities/transform/NoteCoordTransform"
import { TickTransform } from "../entities/transform/TickTransform"
import { PianoNoteItemCache } from "../helpers/PianoNoteItemCache"
import { useNotes } from "./useNotes"

// A tiny external store standing in for the jotai/mobx stores so that the
// mocked hooks subscribe (and re-render) like the real ones do.
const mock = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const state = {
    events: [] as unknown[],
    selectedNoteIds: [] as number[],
    transform: null as unknown,
    isRhythmTrack: false,
  }
  return {
    state,
    set(patch: Partial<typeof state>) {
      Object.assign(state, patch)
      for (const l of listeners) l()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
})

vi.mock("./usePianoRoll", async () => {
  const { useSyncExternalStore } =
    await vi.importActual<typeof import("react")>("react")
  const use = <T,>(get: () => T) => useSyncExternalStore(mock.subscribe, get)
  return {
    usePianoRoll: () => ({
      get selectedNoteIds() {
        return use(() => mock.state.selectedNoteIds)
      },
      get selectedTrackId() {
        return 1
      },
      get transform() {
        return use(() => mock.state.transform)
      },
    }),
  }
})

vi.mock("./useTrack", async () => {
  const { useSyncExternalStore } =
    await vi.importActual<typeof import("react")>("react")
  return {
    useTrack: () => ({
      get isRhythmTrack() {
        return useSyncExternalStore(
          mock.subscribe,
          () => mock.state.isRhythmTrack,
        )
      },
    }),
  }
})

vi.mock("./useEventView", async () => {
  const { useSyncExternalStore } =
    await vi.importActual<typeof import("react")>("react")
  return {
    useEventView: () =>
      useSyncExternalStore(mock.subscribe, () => mock.state.events),
  }
})

const createTransform = (pixelsPerTick = 0.1, pixelsPerKey = 10) =>
  new NoteCoordTransform(
    new TickTransform(pixelsPerTick),
    new KeyTransform(pixelsPerKey, 127),
  )

const createNote = (id: number): NoteEvent => ({
  id,
  type: "channel",
  subtype: "note",
  tick: id * 120,
  duration: 100,
  noteNumber: 40 + id,
  velocity: 100,
})

// Mimics EventView: every recomputation clones the events (toJS)
const cloneEvents = () =>
  (mock.state.events as TrackEvent[]).map((e) => ({ ...e }))

const editNote = (id: number, patch: Partial<NoteEvent>) =>
  cloneEvents().map((e) => (e.id === id ? { ...e, ...patch } : e))

const update = (patch: Partial<typeof mock.state>) => act(() => mock.set(patch))

const transformOf = () => mock.state.transform as NoteCoordTransform

describe("useNotes", () => {
  let getRect: ReturnType<typeof vi.spyOn>
  let getDrumRect: ReturnType<typeof vi.spyOn>
  let derive: ReturnType<typeof vi.spyOn>
  const rectCalls = () =>
    getRect.mock.calls.length + getDrumRect.mock.calls.length

  beforeEach(() => {
    mock.state.events = [
      createNote(0),
      createNote(1),
      // non-note events are filtered out
      {
        id: 100,
        tick: 0,
        type: "channel",
        subtype: "controller",
        controllerType: 7,
        value: 100,
      },
      createNote(2),
      createNote(3),
    ]
    mock.state.selectedNoteIds = []
    mock.state.transform = createTransform()
    mock.state.isRhythmTrack = false
    getRect = vi.spyOn(NoteCoordTransform.prototype, "getRect")
    getDrumRect = vi.spyOn(NoteCoordTransform.prototype, "getDrumRect")
    derive = vi.spyOn(PianoNoteItemCache.prototype, "derive")
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("derives note items from the note events", () => {
    const { result } = renderHook(() => useNotes())
    expect(result.current.map((n) => n.id)).toEqual([0, 1, 2, 3])
    expect(result.current[2]).toEqual({
      ...transformOf().getRect(createNote(2)),
      id: 2,
      velocity: 100,
      noteNumber: 42,
      isSelected: false,
    })
  })

  it("reuses the derived array across unrelated re-renders", () => {
    const { result, rerender } = renderHook(() => useNotes())
    const first = result.current
    const derivations = derive.mock.calls.length
    const rects = rectCalls()

    rerender()
    rerender()
    expect(result.current).toBe(first)
    expect(derive.mock.calls.length).toBe(derivations)
    expect(rectCalls()).toBe(rects)
  })

  it("reuses the derived array for a snapshot with the same notes", () => {
    const { result } = renderHook(() => useNotes())
    const first = result.current
    const rects = rectCalls()

    update({ events: cloneEvents() })
    expect(result.current).toBe(first)

    // a non-note event changed
    update({
      events: cloneEvents().map((e) => (e.id === 100 ? { ...e, value: 1 } : e)),
    })
    expect(result.current).toBe(first)
    expect(rectCalls()).toBe(rects)
  })

  it("looks up the selection in a Set rebuilt only when it changes", () => {
    const selectedNoteIds = [1, 3]
    const includes = vi.spyOn(selectedNoteIds, "includes")
    mock.state.selectedNoteIds = selectedNoteIds
    const { result, rerender } = renderHook(() => useNotes())

    expect(result.current.map((n) => n.isSelected)).toEqual([
      false,
      true,
      false,
      true,
    ])
    expect(includes).not.toHaveBeenCalled()
    const set = derive.mock.lastCall?.[3]
    expect(set).toBeInstanceOf(Set)
    expect([...(set as Set<number>)]).toEqual([1, 3])

    // An unrelated change derives again with the same Set
    update({ events: editNote(0, { velocity: 1 }) })
    rerender()
    expect(derive.mock.lastCall?.[3]).toBe(set)

    update({ selectedNoteIds: [2] })
    const nextSet = derive.mock.lastCall?.[3]
    expect(nextSet).not.toBe(set)
    expect([...(nextSet as Set<number>)]).toEqual([2])
  })

  it("updates only toggled notes on selection change, without geometry work", () => {
    const { result } = renderHook(() => useNotes())
    const first = result.current
    const rects = rectCalls()

    update({ selectedNoteIds: [2] })
    const next = result.current
    expect(next).not.toBe(first)
    expect(next[2]).toEqual({ ...first[2], isSelected: true })
    expect([next[0], next[1], next[3]]).toEqual([first[0], first[1], first[3]])
    expect(next[0]).toBe(first[0])
    expect(next[1]).toBe(first[1])
    expect(next[3]).toBe(first[3])
    expect(rectCalls()).toBe(rects)

    update({ selectedNoteIds: [] })
    expect(result.current[2].isSelected).toBe(false)
    expect(rectCalls()).toBe(rects)
  })

  it("updates velocity without geometry work", () => {
    const { result } = renderHook(() => useNotes())
    const first = result.current
    const rects = rectCalls()

    update({ events: editNote(1, { velocity: 12 }) })
    expect(result.current[1]).toEqual({ ...first[1], velocity: 12 })
    expect(result.current[0]).toBe(first[0])
    expect(rectCalls()).toBe(rects)
  })

  it.each([
    ["pitch", { noteNumber: 100 }],
    ["duration", { duration: 960 }],
    ["position", { tick: 4800 }],
  ] as const)("recomputes the geometry of a note on %s change", (_, patch) => {
    const { result } = renderHook(() => useNotes())
    const first = result.current
    const edited = { ...createNote(1), ...patch }
    const expected = {
      ...transformOf().getRect(edited),
      id: 1,
      velocity: 100,
      noteNumber: edited.noteNumber,
      isSelected: false,
    }
    const rects = rectCalls()

    update({ events: editNote(1, patch) })
    expect(result.current[1]).toEqual(expected)
    expect(result.current[0]).toBe(first[0])
    expect(result.current[2]).toBe(first[2])
    expect(rectCalls()).toBe(rects + 1)
  })

  it("recomputes every note when the transform changes", () => {
    const { result } = renderHook(() => useNotes())
    const first = result.current

    const zoomed = createTransform(0.4, 16)
    update({ transform: zoomed })
    result.current.forEach((item, i) => {
      expect(item).not.toBe(first[i])
      expect(item).toMatchObject(zoomed.getRect(createNote(item.id)))
    })
  })

  it("switches geometry immediately when drum mode changes", () => {
    const { result } = renderHook(() => useNotes())

    update({ isRhythmTrack: true })
    for (const item of result.current) {
      expect(item).toMatchObject(transformOf().getDrumRect(createNote(item.id)))
    }

    update({ isRhythmTrack: false })
    for (const item of result.current) {
      expect(item).toMatchObject(transformOf().getRect(createNote(item.id)))
    }
  })

  it("adds and removes notes", () => {
    const { result } = renderHook(() => useNotes())
    const first = result.current

    update({
      events: [...cloneEvents().filter((e) => e.id !== 1), createNote(4)],
    })
    expect(result.current.map((n) => n.id)).toEqual([0, 2, 3, 4])
    expect(result.current[0]).toBe(first[0])
    expect(result.current[1]).toBe(first[2])
  })
})
