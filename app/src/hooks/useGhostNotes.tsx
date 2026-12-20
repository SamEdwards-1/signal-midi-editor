import { NoteEvent, TrackId } from "@signal-app/core"
import { useCallback, useMemo } from "react"
import {
  useEventView,
  useNoteEventViewForTrack,
  useSyncEventViewWithScroll,
} from "./useEventView"
import { usePianoRoll } from "./usePianoRoll"
import { useTrack } from "./useTrack"

export function useGhostNotes(trackId: TrackId) {
  const { transform } = usePianoRoll()
  const { isRhythmTrack } = useTrack(trackId)
  const eventView = useNoteEventViewForTrack(trackId)
  const noteEvents = useEventView(eventView)

  useSyncEventViewWithScroll(eventView)

  const getRect = useCallback(
    (e: NoteEvent) =>
      isRhythmTrack ? transform.getDrumRect(e) : transform.getRect(e),
    [transform, isRhythmTrack],
  )

  const notes = useMemo(
    () =>
      noteEvents.map((e) => {
        const rect = getRect(e)
        return {
          ...rect,
          id: e.id,
          velocity: 127, // draw opaque when ghost
          noteNumber: e.noteNumber,
          isSelected: false,
        }
      }),
    [noteEvents, getRect],
  )

  return { notes, isRhythmTrack }
}
