import { useCallback, useRef } from "react"

/**
 * Undo grouping for slider controls.
 *
 * - A pointer drag records exactly one undo entry, right before its first
 *   value change. Pressing and releasing without changing the value records
 *   nothing.
 * - Each change outside a drag (keyboard, double-click reset) records its own
 *   entry.
 *
 * The drag state lives in a ref rather than React state: the slider can
 * dispatch a value change in the same pointer event as `onPointerDown`, before
 * React re-renders, and a stale state value would record a second entry.
 */
export function useSliderHistory(pushHistory: () => void) {
  const dragRef = useRef<{ isRecorded: boolean } | null>(null)

  const recordChange = useCallback(() => {
    const drag = dragRef.current
    if (drag === null) {
      pushHistory()
    } else if (!drag.isRecorded) {
      drag.isRecorded = true
      pushHistory()
    }
  }, [pushHistory])

  const onPointerDown = useCallback(() => {
    dragRef.current = { isRecorded: false }
  }, [])

  const onPointerUp = useCallback(() => {
    dragRef.current = null
  }, [])

  return { recordChange, onPointerDown, onPointerUp }
}
