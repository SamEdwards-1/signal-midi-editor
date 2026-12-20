import { isNoteEvent } from "@signal-app/core"
import { useMemo, useState } from "react"
import {
  PianoNoteItem,
  PianoNoteItemCache,
} from "../helpers/PianoNoteItemCache"
import { useEventView } from "./useEventView"
import { usePianoRoll } from "./usePianoRoll"
import { useTrack } from "./useTrack"

export type { PianoNoteItem }

export function useNotes(): PianoNoteItem[] {
  const { transform, selectedTrackId, selectedNoteIds } = usePianoRoll()
  // Subscribes to drum mode so toggling it immediately updates the geometry
  const { isRhythmTrack } = useTrack(selectedTrackId)
  const events = useEventView()

  // Only re-filter when the windowed snapshot changes
  const noteEvents = useMemo(() => events.filter(isNoteEvent), [events])

  // Rebuilt only when the selection changes, for O(1) membership checks
  const selectedNoteIdSet = useMemo(
    () => new Set(selectedNoteIds),
    [selectedNoteIds],
  )

  // Reuses unchanged items (and the whole array) across derivations
  const [cache] = useState(() => new PianoNoteItemCache())

  return useMemo(
    () => cache.derive(noteEvents, transform, isRhythmTrack, selectedNoteIdSet),
    [cache, noteEvents, transform, isRhythmTrack, selectedNoteIdSet],
  )
}
