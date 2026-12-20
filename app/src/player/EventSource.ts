import {
  Beat,
  convertTrackEvents,
  getStatusEvents,
  isEventInRange,
  noteOnMidiEvent,
  Range,
  TrackId,
} from "@signal-app/core"
import { IEventSource, PlayerEvent, SendableEvent } from "@signal-app/player"
import { SongStore } from "../stores/SongStore"
import { PlaybackEventIndex } from "./PlaybackEventIndex"

export const METRONOME_TRACK_ID = 99999 as TrackId

export class EventSource implements IEventSource {
  // Weakly keyed so a replaced song's events are not kept alive by the cache.
  private readonly playbackIndexes = new WeakMap<
    readonly PlayerEvent[],
    PlaybackEventIndex<PlayerEvent>
  >()

  constructor(private readonly songStore: SongStore) {}

  get timebase(): number {
    return this.songStore.song.timebase
  }

  get endOfSong(): number {
    return this.songStore.song.endOfSong
  }

  /**
   * Tick index over the current song's `allEvents`.
   *
   * `Song.allEvents` is a keepAlive MobX computed: reading it returns the
   * cached array until the song's tracks, their events or channels change,
   * and then synchronously recomputes a new array. Keying the index on that
   * array's identity therefore rebuilds it lazily on the first scheduling read
   * after any edit, recording update or song replacement, and never serves
   * stale events. The lookup is stateless, so seeks and loops need no reset.
   */
  private getPlaybackIndex(): PlaybackEventIndex<PlayerEvent> {
    const allEvents = this.songStore.song.allEvents as PlayerEvent[]
    let index = this.playbackIndexes.get(allEvents)
    if (index === undefined) {
      index = new PlaybackEventIndex(allEvents)
      this.playbackIndexes.set(allEvents, index)
    }
    return index
  }

  getEvents(startTick: number, endTick: number): PlayerEvent[] {
    const { song } = this.songStore
    const range = Range.create(startTick, endTick)
    const beatEvents = Beat.createInRange(song.measures, song.timebase, range)
      .filter(isEventInRange(range))
      .flatMap((b) => beatToEvents(b))
    return this.getPlaybackIndex()
      .getEventsInRange(startTick, endTick)
      .concat(beatEvents)
  }

  getCurrentStateEvents(tick: number): SendableEvent[] {
    return this.songStore.song.tracks.flatMap((t) => {
      const statusEvents = getStatusEvents(t.events, tick)
      return convertTrackEvents(
        statusEvents,
        t.channel,
        t.id,
      ) as SendableEvent[]
    })
  }
}

function beatToEvents(beat: Beat): PlayerEvent[] {
  const velocity = beat.beat === 0 ? 100 : 70
  const noteNumber = beat.beat === 0 ? 76 : 77
  return [
    {
      ...noteOnMidiEvent(0, 9, noteNumber, velocity),
      tick: beat.tick,
      trackId: METRONOME_TRACK_ID,
    },
  ]
}
