import {
  Beat,
  conductorTrack,
  emptyTrack,
  isEventInRange,
  noteOnMidiEvent,
  Range,
  Song,
  Track,
  TrackEvent,
} from "@signal-app/core"
import { PlayerEvent } from "@signal-app/player"
import { METRONOME_TRACK_ID } from "./EventSource"

// Test/benchmark helpers for the playback event index. Not used by the app.

/**
 * Verbatim copy of `EventSource.getEvents` before the tick index was added
 * (full filter over `song.allEvents`), used as the reference implementation.
 */
export function legacyGetEvents(
  song: Song,
  startTick: number,
  endTick: number,
): PlayerEvent[] {
  const range = Range.create(startTick, endTick)
  const beatEvents = Beat.createInRange(song.measures, song.timebase, range)
    .filter(isEventInRange(range))
    .flatMap((b) => legacyBeatToEvents(b))
  return (song.allEvents as PlayerEvent[])
    .filter(isEventInRange(range))
    .concat(beatEvents)
}

function legacyBeatToEvents(beat: Beat): PlayerEvent[] {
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

/** Deterministic PRNG (mulberry32). */
export function createRandom(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (min: number, maxExclusive: number) =>
      min + Math.floor(next() * (maxExclusive - min)),
    chance: (p: number) => next() < p,
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never
type NewTrackEvent = DistributiveOmit<TrackEvent, "id">

export interface FixtureOptions {
  /** Number of instrument tracks (the conductor track is added on top). */
  instrumentTracks: number
  measures: number
  seed: number
  /** Notes per track per measure (approximate). */
  notesPerMeasure: number
  timebase?: number
}

/**
 * Builds a realistic multi-track song:
 * - conductor track with tempo changes and time signature changes
 *   (4/4 → 3/4 → 7/8 → 4/4) that drive the metronome
 * - program changes, volume/pan/expression/modulation controllers and pitch
 *   bends, including several events at the same tick
 * - chords (simultaneous noteOns), repeated notes where a noteOff and the next
 *   noteOn of the same pitch share a tick, overlapping and zero-length notes
 * - a drum track on channel 9 with dense simultaneous hits
 * - SysEx (complete and divided) events
 * - in-progress recording events, which must never be played
 */
export function createFixtureSong(options: FixtureOptions): Song {
  const {
    instrumentTracks,
    measures,
    seed,
    notesPerMeasure,
    timebase = 480,
  } = options
  const random = createRandom(seed)
  const song = new Song()
  song.timebase = timebase

  const conductor = conductorTrack("fixture")
  const ticksPerQuarter = timebase
  const signatures: [number, number][] = [
    [4, 4],
    [3, 4],
    [7, 8],
    [4, 4],
  ]
  // time signature changes split the song into four equal parts
  const signatureEvents: NewTrackEvent[] = []
  const tempoEvents: NewTrackEvent[] = []
  let tick = 0
  const measureStarts: number[] = []
  for (let m = 0; m < measures; m++) {
    const part = Math.min(
      signatures.length - 1,
      Math.floor((m * signatures.length) / measures),
    )
    const [numerator, denominator] = signatures[part]
    if (
      m > 0 &&
      part !==
        Math.min(
          signatures.length - 1,
          Math.floor(((m - 1) * signatures.length) / measures),
        )
    ) {
      signatureEvents.push({
        type: "meta",
        subtype: "timeSignature",
        numerator,
        denominator,
        metronome: 24,
        thirtyseconds: 8,
        tick,
      })
    }
    if (m % 8 === 4) {
      tempoEvents.push({
        type: "meta",
        subtype: "setTempo",
        microsecondsPerBeat: Math.round(60000000 / random.int(70, 180)),
        tick,
      })
    }
    measureStarts.push(tick)
    tick += (ticksPerQuarter * 4 * numerator) / denominator
  }
  const songEnd = tick
  conductor.addEvents<TrackEvent>([...signatureEvents, ...tempoEvents])
  song.addTrack(conductor)

  for (let t = 0; t < instrumentTracks; t++) {
    const isDrum = t === instrumentTracks - 1 && instrumentTracks > 1
    const channel = isDrum ? 9 : t % 9
    const track = emptyTrack(channel)
    const events: NewTrackEvent[] = []

    for (let m = 0; m < measures; m++) {
      const start = measureStarts[m]
      const end = m + 1 < measures ? measureStarts[m + 1] : songEnd
      const length = end - start

      if (m % 16 === 0) {
        // program change + controllers sharing one tick
        events.push({
          type: "channel",
          subtype: "programChange",
          value: random.int(0, 128),
          tick: start,
        })
        events.push({
          type: "channel",
          subtype: "controller",
          controllerType: 7,
          value: random.int(60, 128),
          tick: start,
        })
        events.push({
          type: "channel",
          subtype: "controller",
          controllerType: 10,
          value: random.int(0, 128),
          tick: start,
        })
      }
      if (m % 4 === 1) {
        // expression / modulation ramp
        for (let i = 0; i < 4; i++) {
          events.push({
            type: "channel",
            subtype: "controller",
            controllerType: i % 2 === 0 ? 11 : 1,
            value: random.int(0, 128),
            tick: start + (length * i) / 4,
          })
        }
      }
      if (!isDrum && m % 8 === 3) {
        for (let i = 0; i < 3; i++) {
          events.push({
            type: "channel",
            subtype: "pitchBend",
            value: random.int(0, 0x4000),
            tick: start + i * 60,
          })
        }
      }
      if (t === 0 && m % 32 === 0) {
        events.push({
          type: "sysEx",
          data: [0x41, 0x10, 0x42, 0x12, 0x40, 0x00, 0x7f, 0x00, 0x41, 0xf7],
          tick: start,
        } as NewTrackEvent)
      }
      if (t === 1 && m % 64 === 2) {
        events.push({
          type: "sysEx",
          data: [0x43, 0x10, 0x4c],
          tick: start,
        } as NewTrackEvent)
        events.push({
          type: "dividedSysEx",
          data: [0x00, 0x00, 0x7e, 0x00, 0xf7],
          tick: start + 10,
        } as NewTrackEvent)
      }

      // notes on a 16th grid
      const step = timebase / 4
      if (!isDrum && m % 4 === 2) {
        // repeated note: noteOff and the next noteOn of the same pitch share
        // a tick, so their relative order matters
        const noteNumber = random.int(40, 80)
        for (let r = 0; r < 2; r++) {
          events.push({
            type: "channel",
            subtype: "note",
            noteNumber,
            velocity: random.int(1, 128),
            duration: step,
            tick: start + r * step,
          } as NewTrackEvent)
        }
      }
      const steps = Math.max(1, Math.floor(length / step))
      let placed = 0
      for (let s = 0; s < steps && placed < notesPerMeasure; s++) {
        const remaining = notesPerMeasure - placed
        const p = Math.min(1, remaining / (steps - s))
        if (!random.chance(p)) {
          continue
        }
        const noteTick = start + s * step
        const chordSize = random.int(1, 4)
        const root = isDrum ? 35 : random.int(36, 84)
        for (let c = 0; c < chordSize && placed < notesPerMeasure; c++) {
          const kind = random.next()
          // durations on the grid, so noteOffs often coincide with noteOns
          const duration =
            kind < 0.05 ? 0 : kind < 0.5 ? step : step * random.int(1, 8)
          events.push({
            type: "channel",
            subtype: "note",
            noteNumber: Math.min(127, root + c * (isDrum ? 3 : 4)),
            velocity: random.int(1, 128),
            duration,
            tick: noteTick,
          } as NewTrackEvent)
          placed++
        }
      }
    }

    // a few in-progress recording events, excluded from playback
    events.push({
      type: "channel",
      subtype: "note",
      noteNumber: 60,
      velocity: 100,
      duration: timebase,
      tick: measureStarts[Math.floor(measures / 2)],
      isRecording: true,
    } as NewTrackEvent)

    events.sort((a, b) => a.tick - b.tick)
    track.addEvents<TrackEvent>(events)
    song.addTrack(track)
  }

  song.updateEndOfSong()
  return song
}

/** Returns all instrument tracks (non-conductor). */
export function instrumentTracksOf(song: Song): Track[] {
  return song.tracks.filter((t) => !t.isConductorTrack)
}
