import { act, renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { useSliderHistory } from "./useSliderHistory"

const setup = () => {
  const pushHistory = vi.fn()
  const { result } = renderHook(() => useSliderHistory(pushHistory))
  return { pushHistory, result }
}

describe("useSliderHistory", () => {
  it("records one entry per drag, before the first change", () => {
    const { pushHistory, result } = setup()
    act(() => {
      result.current.onPointerDown()
    })
    expect(pushHistory).not.toHaveBeenCalled()
    act(() => {
      result.current.recordChange()
      result.current.recordChange()
      result.current.recordChange()
      result.current.onPointerUp()
    })
    expect(pushHistory).toHaveBeenCalledTimes(1)
  })

  it("records one entry when the change is dispatched in the same event as pointer down", () => {
    // Radix Slider calls onValueChange synchronously after onPointerDown when
    // the track (not the thumb) is pressed, before React re-renders.
    const { pushHistory, result } = setup()
    act(() => {
      result.current.onPointerDown()
      result.current.recordChange()
    })
    act(() => {
      result.current.recordChange()
      result.current.onPointerUp()
    })
    expect(pushHistory).toHaveBeenCalledTimes(1)
  })

  it("records nothing for a press and release without a change", () => {
    const { pushHistory, result } = setup()
    act(() => {
      result.current.onPointerDown()
      result.current.onPointerUp()
    })
    expect(pushHistory).not.toHaveBeenCalled()
  })

  it("records each change outside a drag (keyboard, double-click reset)", () => {
    const { pushHistory, result } = setup()
    act(() => {
      result.current.recordChange()
      result.current.recordChange()
    })
    expect(pushHistory).toHaveBeenCalledTimes(2)

    act(() => {
      result.current.onPointerDown()
      result.current.recordChange()
      result.current.onPointerUp()
      result.current.recordChange()
    })
    expect(pushHistory).toHaveBeenCalledTimes(4)
  })
})
