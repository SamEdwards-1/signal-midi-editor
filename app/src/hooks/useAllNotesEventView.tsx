import { Range } from "@signal-app/core"
import { comparer, IObservableValue, observable, runInAction } from "mobx"
import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import { EventView } from "../observer/EventView"
import {
  queryNotesInTracks,
  sameNoteSlices,
  TrackNotesSlice,
  visibleRowRange,
} from "../observer/TrackEventIndex"
import { useDisposable } from "./useDisposable"
import { useSyncEventViewWithScroll } from "./useEventView"
import { useStores } from "./useStores"
import { useTrackScroll } from "./useTrackScroll"

type RowWindow = IObservableValue<Range | null>

/**
 * Visible notes of every track row that intersects `rowWindow` (all rows
 * while it is `null`). Track indices/ids are read from `song.tracks` on each
 * evaluation, so reordering/removing tracks or replacing the song never
 * leaves notes assigned to the wrong row.
 */
export function useEventViewForAllTracks(rowWindow: RowWindow) {
  const { songStore } = useStores()
  const createEventView = useCallback(
    () =>
      new EventView<TrackNotesSlice>(
        (range) =>
          queryNotesInTracks(songStore.song.tracks, range, rowWindow.get()),
        // slices are new objects on every query; compare their notes
        sameNoteSlices,
      ),
    [songStore, rowWindow],
  )
  return useDisposable(createEventView)
}

function useRowWindowSyncedWithTrackScroll(): RowWindow {
  const { scrollTop, canvasHeight, trackHeight } = useTrackScroll()
  const rows = visibleRowRange(scrollTop, canvasHeight, trackHeight)
  const startRow = rows?.[0]
  const endRow = rows?.[1]

  // Initialized with the current rows so the first query is already culled
  const [rowWindow] = useState<RowWindow>(() =>
    observable.box(rows, { deep: false, equals: comparer.structural }),
  )

  useEffect(() => {
    runInAction(() =>
      rowWindow.set(
        startRow === undefined || endRow === undefined
          ? null
          : Range.create(startRow, endRow),
      ),
    )
  }, [rowWindow, startRow, endRow])

  return rowWindow
}

// Visible note slices per track row, synchronized with horizontal and vertical scroll
export function useAllNotesEventView(): readonly TrackNotesSlice[] {
  const rowWindow = useRowWindowSyncedWithTrackScroll()
  const eventView = useEventViewForAllTracks(rowWindow)

  useSyncEventViewWithScroll(eventView)

  return useSyncExternalStore(eventView.subscribe, eventView.getEvents)
}
