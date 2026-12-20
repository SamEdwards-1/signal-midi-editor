import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useDragSelectionGesture } from "./useDragSelectionGesture"

const mocks = vi.hoisted(() => ({
  pushHistory: vi.fn(),
  moveTempoEvents: vi.fn(),
  removeRedundantEventsForEventIds: vi.fn(),
}))

vi.mock("../../../hooks/useHistory", () => ({
  useHistory: () => ({ pushHistory: mocks.pushHistory }),
}))
vi.mock("../../../hooks/useConductorTrack", () => ({
  useConductorTrack: () => ({
    getEventById: (id: number) => ({
      id,
      type: "meta",
      subtype: "setTempo",
      microsecondsPerBeat: 500000,
      tick: 0,
    }),
  }),
}))
vi.mock("../../../hooks/useTempoEditor", () => ({
  useTempoEditor: () => ({
    selectedEventIds: [],
    setSelectedEventIds: vi.fn(),
    getLocal: (e: MouseEvent) => ({ x: e.clientX, y: e.clientY }),
    transform: {
      fromPosition: (p: { x: number; y: number }) => ({
        tick: p.x,
        bpm: 300 - p.y,
      }),
      maxBPM: 300,
    },
  }),
}))
vi.mock("../../../hooks/useQuantizer", () => ({
  useQuantizer: () => ({ quantizeRound: (tick: number) => tick }),
}))
vi.mock("../../../hooks/useCommands", () => ({
  useCommands: () => ({
    conductorTrack: {
      moveTempoEvents: mocks.moveTempoEvents,
      removeRedundantEventsForEventIds: mocks.removeRedundantEventsForEventIds,
    },
  }),
}))

const mouse = (type: string, x: number, y = 0) =>
  new MouseEvent(type, { clientX: x, clientY: y })

describe("tempo graph useDragSelectionGesture", () => {
  beforeEach(() => vi.clearAllMocks())

  const press = () => {
    const { result } = renderHook(() => useDragSelectionGesture())
    act(() => {
      result.current.onMouseDown(mouse("mousedown", 0, 180), 3)
    })
  }

  it("records no undo entry and edits nothing for a click", () => {
    press()
    act(() => {
      document.dispatchEvent(mouse("mouseup", 0, 180))
    })
    expect(mocks.pushHistory).not.toHaveBeenCalled()
    expect(mocks.moveTempoEvents).not.toHaveBeenCalled()
    expect(mocks.removeRedundantEventsForEventIds).not.toHaveBeenCalled()
  })

  it("records one undo entry before the first change of a drag", () => {
    press()
    mocks.moveTempoEvents.mockImplementation(() => {
      expect(mocks.pushHistory).toHaveBeenCalledTimes(1)
    })
    act(() => {
      document.dispatchEvent(mouse("mousemove", 10, 170))
      document.dispatchEvent(mouse("mousemove", 20, 160))
      document.dispatchEvent(mouse("mouseup", 20, 160))
    })
    expect(mocks.pushHistory).toHaveBeenCalledTimes(1)
    expect(mocks.moveTempoEvents).toHaveBeenCalledTimes(2)
    expect(mocks.removeRedundantEventsForEventIds).toHaveBeenCalledTimes(1)
  })
})
