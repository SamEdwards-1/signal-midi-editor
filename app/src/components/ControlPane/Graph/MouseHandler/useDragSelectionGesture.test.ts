import { act, renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { ControlCoordTransform } from "../../../../entities/transform/ControlCoordTransform"
import { useDragSelectionGesture } from "./useDragSelectionGesture"

const mocks = vi.hoisted(() => ({
  pushHistory: vi.fn(),
  updateEvents: vi.fn(),
  removeRedundantEventsForEventIds: vi.fn(),
}))

vi.mock("../../../../hooks/useHistory", () => ({
  useHistory: () => ({ pushHistory: mocks.pushHistory }),
}))
vi.mock("../../../../hooks/usePianoRoll", () => ({
  usePianoRoll: () => ({ selectedTrackId: 1 }),
}))
vi.mock("../../../../hooks/useTrack", () => ({
  useTrack: () => ({
    getEvents: () => [
      {
        id: 7,
        type: "channel",
        subtype: "controller",
        controllerType: 10,
        tick: 0,
        value: 64,
      },
    ],
    updateEvents: mocks.updateEvents,
  }),
}))
vi.mock("../../../../hooks/useControlPane", () => ({
  useControlPane: () => ({
    selectedEventIds: [],
    setSelectedEventIds: vi.fn(),
  }),
}))
vi.mock("../../../../hooks/useQuantizer", () => ({
  useQuantizer: () => ({ quantizeRound: (tick: number) => tick }),
}))
vi.mock("../../../../hooks/useCommands", () => ({
  useCommands: () => ({
    track: {
      removeRedundantEventsForEventIds: mocks.removeRedundantEventsForEventIds,
    },
  }),
}))

const transform = {
  getTick: (x: number) => x,
  getValue: (y: number) => 127 - y,
  maxValue: 127,
} as unknown as ControlCoordTransform

const mouse = (type: string, x: number, y = 0) =>
  new MouseEvent(type, { clientX: x, clientY: y })

describe("control pane useDragSelectionGesture", () => {
  beforeEach(() => vi.clearAllMocks())

  const press = () => {
    const { result } = renderHook(() => useDragSelectionGesture())
    act(() => {
      result.current.onMouseDown(
        mouse("mousedown", 0, 63),
        7,
        { x: 0, y: 63 },
        transform,
      )
    })
  }

  it("records no undo entry and edits nothing for a click", () => {
    press()
    act(() => {
      document.dispatchEvent(mouse("mouseup", 0, 63))
    })
    expect(mocks.pushHistory).not.toHaveBeenCalled()
    expect(mocks.updateEvents).not.toHaveBeenCalled()
    expect(mocks.removeRedundantEventsForEventIds).not.toHaveBeenCalled()
  })

  it("records one undo entry before the first change of a drag", () => {
    press()
    mocks.updateEvents.mockImplementation(() => {
      expect(mocks.pushHistory).toHaveBeenCalledTimes(1)
    })
    act(() => {
      document.dispatchEvent(mouse("mousemove", 10, 60))
      document.dispatchEvent(mouse("mousemove", 20, 50))
      document.dispatchEvent(mouse("mouseup", 20, 50))
    })
    expect(mocks.pushHistory).toHaveBeenCalledTimes(1)
    expect(mocks.updateEvents).toHaveBeenCalledTimes(2)
    expect(mocks.removeRedundantEventsForEventIds).toHaveBeenCalledTimes(1)
  })
})
