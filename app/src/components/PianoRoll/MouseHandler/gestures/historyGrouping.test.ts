import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NotePoint } from "../../../../entities/transform/NotePoint"
import { useCreateNoteGesture } from "./useCreateNoteGesture"
import { useMoveDraggableGesture } from "./useMoveDraggableGesture"

const { pushHistory } = vi.hoisted(() => ({ pushHistory: vi.fn() }))
let notePosition: NotePoint = { tick: 0, noteNumber: 60 }

vi.mock("../../../../hooks/useHistory", () => ({
  useHistory: () => ({ pushHistory }),
}))

vi.mock("../../../../hooks/usePianoRoll", () => ({
  usePianoRoll: () => ({
    // 1px = 1 tick horizontally, 1px = 1 key vertically
    transform: {
      getNotePoint: (p: { x: number; y: number }) => ({
        tick: p.x,
        noteNumber: 60 - p.y,
      }),
    },
    getLocal: (e: MouseEvent) => ({ x: e.clientX, y: e.clientY }),
    selectedTrackId: 1,
    selectedNoteIds: [],
    newNoteVelocity: 100,
    lastNoteDuration: null,
    setLastNoteDuration: vi.fn(),
  }),
}))

vi.mock("../../../../hooks/useQuantizer", () => ({
  useQuantizer: () => ({
    isQuantizeEnabled: false,
    quantize: 1,
    quantizeUnit: 120,
    quantizeRound: (tick: number) => tick,
    quantizeFloor: (tick: number) => tick,
  }),
}))

vi.mock("../../../../hooks/usePianoRollDraggable", () => ({
  usePianoRollDraggable: () => ({
    getDraggablePosition: () => notePosition,
    getDraggableArea: () => ({}),
    updateDraggable: (_draggable: unknown, position: NotePoint) => {
      notePosition = position
    },
  }),
}))

vi.mock("../../../../hooks/useTrack", () => ({
  useTrack: () => ({
    channel: 0,
    isRhythmTrack: false,
    addEvent: (e: object) => ({ ...e, id: 1 }),
    getEventById: () => ({
      id: 1,
      type: "channel",
      subtype: "note",
      ...notePosition,
      duration: 120,
      velocity: 100,
    }),
  }),
}))

vi.mock("../../../../hooks/useSong", () => ({
  useSong: () => ({ timebase: 480 }),
}))

vi.mock("../../../../hooks/usePreviewNote", () => ({
  usePreviewNote: () => ({ previewNoteOn: vi.fn(), previewNoteOff: vi.fn() }),
}))

vi.mock("../../../../actions", () => ({
  useSelectNote: () => vi.fn(),
}))

const mouse = (type: string, x: number, y = 0) =>
  new MouseEvent(type, { clientX: x, clientY: y, button: 0 })

const drag = (moves: number[]) => {
  for (const x of moves) {
    document.dispatchEvent(mouse("mousemove", x))
  }
  document.dispatchEvent(mouse("mouseup", moves[moves.length - 1] ?? 0))
}

describe("history grouping of piano roll gestures", () => {
  beforeEach(() => {
    pushHistory.mockClear()
    notePosition = { tick: 0, noteNumber: 60 }
  })

  describe("useMoveDraggableGesture", () => {
    const start = (callback = {}) => {
      const { result } = renderHook(() => useMoveDraggableGesture())
      act(() => {
        result.current.onMouseDown(
          mouse("mousedown", 0),
          { type: "note", position: "center", noteId: 1 },
          [],
          callback,
        )
      })
    }

    it("records one entry for a continuous drag", () => {
      start()
      act(() => drag([5, 10, 20, 40, 80]))
      expect(notePosition.tick).toBe(80)
      expect(pushHistory).toHaveBeenCalledTimes(1)
    })

    it("records nothing for a click or a drag that does not change anything", () => {
      start()
      act(() => drag([]))
      start()
      act(() => drag([0, 0]))
      expect(pushHistory).not.toHaveBeenCalled()
    })

    it("does not record again when the caller already recorded the gesture", () => {
      start({ isHistoryRecorded: true })
      act(() => drag([5, 10, 20]))
      expect(notePosition.tick).toBe(20)
      expect(pushHistory).not.toHaveBeenCalled()
    })
  })

  describe("useCreateNoteGesture", () => {
    it("records one entry for creating a note and dragging it", () => {
      const { result } = renderHook(() => useCreateNoteGesture())
      act(() => {
        result.current.onMouseDown(mouse("mousedown", 0))
      })
      act(() => drag([10, 20, 30]))
      expect(notePosition.tick).toBe(30)
      expect(pushHistory).toHaveBeenCalledTimes(1)
    })
  })
})
