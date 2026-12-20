import { useMemo } from "react"
import { Rect } from "../entities/geometry/Rect"
import { useAllNotesEventView } from "./useAllNotesEventView"
import { useArrangeView } from "./useArrangeView"

const NOTE_RECT_HEIGHT = 1

export function useArrangeNotes(): Rect[] {
  const { transform, trackTransform } = useArrangeView()
  // only rows and notes inside the viewport; rectangles are built for those alone
  const slices = useAllNotesEventView()

  return useMemo(() => {
    const rects: Rect[] = []
    for (const { trackIndex, notes } of slices) {
      const trackY = trackTransform.getY(trackIndex)
      for (const note of notes) {
        const rect = transform.getRect(note)
        rects.push({
          ...rect,
          height: NOTE_RECT_HEIGHT,
          y: trackY + rect.y,
        })
      }
    }
    return rects
  }, [slices, transform, trackTransform])
}
