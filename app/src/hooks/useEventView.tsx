import { NoteEvent, TrackEvent, TrackId } from "@signal-app/core"
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useSyncExternalStore,
} from "react"
import { EventView } from "../observer/EventView"
import { queryTrackEvents, queryTrackNotes } from "../observer/TrackEventIndex"
import { useDisposable } from "./useDisposable"
import { useStores } from "./useStores"
import { useTickScroll } from "./useTickScroll"

const EventViewContext = createContext<EventView<TrackEvent>>(null!)

export function useSyncEventViewWithScroll<T>(eventView: EventView<T>) {
  const { canvasWidth, scrollLeft, transform: tickTransform } = useTickScroll()
  const startTick = tickTransform.getTick(scrollLeft)
  const endTick = tickTransform.getTick(scrollLeft + canvasWidth)

  useEffect(() => {
    eventView.setRange(startTick, endTick)
  }, [eventView, startTick, endTick])
}

// All events of a track overlapping the viewport (notes, controllers, ...)
export function useEventViewForTrack(trackId: TrackId) {
  const { songStore } = useStores()
  const createEventView = useCallback(
    () =>
      new EventView((range) => {
        const track = songStore.song.getTrack(trackId)
        return track === undefined ? [] : queryTrackEvents(track, range)
      }),
    [songStore, trackId],
  )
  return useDisposable(createEventView)
}

// Only the note events of a track overlapping the viewport
export function useNoteEventViewForTrack(trackId: TrackId) {
  const { songStore } = useStores()
  const createEventView = useCallback(
    () =>
      new EventView<NoteEvent>((range) => {
        const track = songStore.song.getTrack(trackId)
        return track === undefined ? [] : queryTrackNotes(track, range)
      }),
    [songStore, trackId],
  )
  return useDisposable(createEventView)
}

export function EventViewProvider({
  trackId,
  children,
}: {
  trackId: TrackId
  children: React.ReactNode
}) {
  const eventView = useEventViewForTrack(trackId)

  useSyncEventViewWithScroll(eventView)

  return (
    <EventViewContext.Provider value={eventView}>
      {children}
    </EventViewContext.Provider>
  )
}

export function useEventView(): readonly TrackEvent[]
export function useEventView<T>(eventView: EventView<T>): readonly T[]
export function useEventView(eventView?: EventView<unknown>) {
  const contextEventView = useContext(EventViewContext)
  const view = eventView ?? contextEventView
  return useSyncExternalStore(view.subscribe, view.getEvents)
}
