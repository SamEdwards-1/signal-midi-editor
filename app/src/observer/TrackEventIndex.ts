import {
  isNoteEvent,
  NoteEvent,
  Range,
  Track,
  TrackEvent,
  TrackId,
} from "@signal-app/core"
import { computed, IComputedValue } from "mobx"
import { EventIntervalIndex, IntervalQueryStats } from "./EventIntervalIndex"
import { sameItems } from "./EventView"

/**
 * One track's events at a single content revision, with interval indexes that
 * are built lazily on first use and then shared by every consumer of that
 * revision (piano roll, ghost tracks, arrange view).
 */
export class TrackEventSnapshot {
  private _notes: readonly NoteEvent[] | undefined
  private _eventIndex: EventIntervalIndex<TrackEvent> | undefined
  private _noteIndex: EventIntervalIndex<NoteEvent> | undefined

  /** @param events plain copy of the track's (tick-ordered) events */
  constructor(readonly events: readonly TrackEvent[]) {}

  get notes(): readonly NoteEvent[] {
    this._notes ??= this.events.filter(isNoteEvent)
    return this._notes
  }

  get eventIndex(): EventIntervalIndex<TrackEvent> {
    this._eventIndex ??= new EventIntervalIndex(this.events)
    return this._eventIndex
  }

  get noteIndex(): EventIntervalIndex<NoteEvent> {
    this._noteIndex ??= new EventIntervalIndex(this.notes)
    return this._noteIndex
  }
}

// Keyed by Track object rather than TrackId: ids are reused when a song is
// replaced (undo/redo, file open), track objects are not.
const snapshots = new WeakMap<Track, IComputedValue<TrackEventSnapshot>>()

/**
 * MobX computed snapshot of a track's events, created on first use.
 *
 * - It depends only on that track's event array: any write through
 *   Track/OrderedArray (add/remove/update/re-sort, recording) invalidates this
 *   track's snapshot and no other.
 * - It is lazy: an invalidated snapshot is rebuilt on the next read, so edits
 *   to tracks nobody is looking at cost nothing here.
 * - It is kept alive between reads (like `Song.allEvents`) so viewport
 *   changes, vertical scrolling in the arrange view and remounting a view
 *   reuse it instead of copying and indexing the track again.
 * - Nothing outside the track references it (the WeakMap is weak and the
 *   computed is only registered as an observer of the track's own array), so
 *   it is garbage collected together with the Track when the track is removed
 *   or the song is replaced.
 */
export function trackEventSnapshot(
  track: Track,
): IComputedValue<TrackEventSnapshot> {
  let snapshot = snapshots.get(track)
  if (snapshot === undefined) {
    // `slice()` reads the observable array itself (not only the `events`
    // getter, which keeps returning the same array instance)
    snapshot = computed(() => new TrackEventSnapshot(track.events.slice()), {
      name: "TrackEventSnapshot",
      keepAlive: true,
    })
    snapshots.set(track, snapshot)
  }
  return snapshot
}

export const getTrackEventSnapshot = (track: Track): TrackEventSnapshot =>
  trackEventSnapshot(track).get()

/** All events of `track` overlapping `range`, in track order. */
export function queryTrackEvents(
  track: Track,
  range: Range,
  stats?: IntervalQueryStats,
): TrackEvent[] {
  return getTrackEventSnapshot(track).eventIndex.query(range, stats)
}

/** Note events of `track` overlapping `range`, in track order. */
export function queryTrackNotes(
  track: Track,
  range: Range,
  stats?: IntervalQueryStats,
): NoteEvent[] {
  return getTrackEventSnapshot(track).noteIndex.query(range, stats)
}

export interface TrackNotesSlice {
  readonly trackId: TrackId
  /** position of the track in `song.tracks` when the slice was computed */
  readonly trackIndex: number
  readonly notes: readonly NoteEvent[]
}

/**
 * Whether two `queryNotesInTracks` results show the same notes in the same
 * rows. Slices are allocated on every query, so EventView compares them by
 * row and note identity instead of by reference.
 */
export const sameNoteSlices = (
  a: readonly TrackNotesSlice[],
  b: readonly TrackNotesSlice[],
): boolean =>
  sameItems(a, b) ||
  (a.length === b.length &&
    a.every(
      (slice, i) =>
        slice.trackId === b[i].trackId &&
        slice.trackIndex === b[i].trackIndex &&
        sameItems(slice.notes, b[i].notes),
    ))

/**
 * Visible notes per track row. Rows outside `rows` (a half-open range of
 * track indices; `null` = all rows) are skipped before their notes or indexes
 * are touched. Tracks without visible notes are omitted.
 */
export function queryNotesInTracks(
  tracks: readonly Track[],
  range: Range,
  rows: Range | null,
  stats?: IntervalQueryStats,
): TrackNotesSlice[] {
  const first = rows === null ? 0 : Math.max(0, Math.floor(rows[0]))
  const end =
    rows === null ? tracks.length : Math.min(tracks.length, Math.ceil(rows[1]))
  const slices: TrackNotesSlice[] = []
  for (let trackIndex = first; trackIndex < end; trackIndex++) {
    const track = tracks[trackIndex]
    const notes = queryTrackNotes(track, range, stats)
    if (notes.length > 0) {
      slices.push({ trackId: track.id, trackIndex, notes })
    }
  }
  return slices
}

/**
 * Half-open range of row indices intersecting a vertical viewport, or `null`
 * (no culling) while the viewport has not been measured yet.
 */
export function visibleRowRange(
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
): Range | null {
  if (!(viewportHeight > 0) || !(rowHeight > 0)) {
    return null
  }
  return Range.create(
    Math.max(0, Math.floor(scrollTop / rowHeight)),
    Math.max(0, Math.ceil((scrollTop + viewportHeight) / rowHeight)),
  )
}
