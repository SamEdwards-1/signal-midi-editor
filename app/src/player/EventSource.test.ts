import {
  emptyTrack,
  NoteEvent,
  Song,
  songFromMidi,
  Track,
} from "@signal-app/core"
import { EventScheduler, PlayerEvent } from "@signal-app/player"
import * as fs from "fs"
import * as path from "path"
import { describe, expect, it } from "vitest"
import { SongStore } from "../stores/SongStore"
import { EventSource, METRONOME_TRACK_ID } from "./EventSource"
import {
  createFixtureSong,
  createRandom,
  instrumentTracksOf,
  legacyGetEvents,
} from "./playbackTestFixtures"

const loadMidi = (name: string) =>
  songFromMidi(
    new Uint8Array(
      fs.readFileSync(
        path.join(__dirname, "../../../packages/core/testdata", name),
      ),
    ),
  )

const createSource = (song: Song) => {
  const songStore = new SongStore()
  songStore.song = song
  return { songStore, eventSource: new EventSource(songStore) }
}

const smallFixture = () =>
  createFixtureSong({
    instrumentTracks: 5,
    measures: 40,
    notesPerMeasure: 6,
    seed: 632,
  })

const isMetronome = (e: PlayerEvent) => e.trackId === METRONOME_TRACK_ID

/**
 * Compares `getEvents` with the legacy full filter: the very same song event
 * objects in the same order, followed by equal metronome events. Returns a
 * mismatch description (or null) instead of asserting per element so that
 * large sweeps stay fast.
 */
function diffFromLegacy(
  eventSource: EventSource,
  song: Song,
  start: number,
  end: number,
): string | null {
  const actual = eventSource.getEvents(start, end)
  const expected = legacyGetEvents(song, start, end)
  if (actual.length !== expected.length) {
    return `[${start}, ${end}): length ${actual.length} != ${expected.length}`
  }
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i]
    const b = expected[i]
    if (isMetronome(b)) {
      if (
        !isMetronome(a) ||
        a.tick !== b.tick ||
        JSON.stringify(a) !== JSON.stringify(b)
      ) {
        return `[${start}, ${end}): metronome event ${i} differs`
      }
    } else if (a !== b) {
      return `[${start}, ${end}): event ${i} differs`
    }
  }
  return null
}

function sweepDiff(
  eventSource: EventSource,
  song: Song,
  span: number,
): string | null {
  for (let s = 0; s < song.endOfSong; s += span) {
    const diff = diffFromLegacy(eventSource, song, s, s + span)
    if (diff !== null) {
      return diff
    }
  }
  return null
}

const firstNote = (track: Track): NoteEvent => {
  const note = track.events.find(
    (e): e is NoteEvent => "subtype" in e && e.subtype === "note",
  )
  if (note === undefined) {
    throw new Error("no note")
  }
  return note
}

describe("EventSource.getEvents", () => {
  it("matches the legacy full filter on a real multi-track MIDI file", () => {
    const song = loadMidi("tracks.mid")
    const { eventSource } = createSource(song)
    expect(song.tracks.length).toBe(18)
    for (const span of [48.37, 480]) {
      expect(sweepDiff(eventSource, song, span)).toBeNull()
    }
  }, 30_000)

  it("matches the legacy full filter on a format 0 MIDI file", () => {
    const song = loadMidi("format0.mid")
    const { eventSource } = createSource(song)
    for (const span of [97.3, 480]) {
      expect(sweepDiff(eventSource, song, span)).toBeNull()
    }
  }, 30_000)

  it("matches the legacy full filter for every event category", () => {
    const song = smallFixture()
    const { eventSource } = createSource(song)
    const all = song.allEvents as PlayerEvent[]

    // the fixture really covers what the scheduler has to get right
    const has = (pred: (e: PlayerEvent) => boolean) => all.some(pred)
    const sub = (e: PlayerEvent) => ("subtype" in e ? e.subtype : undefined)
    expect(has((e) => sub(e) === "setTempo")).toBe(true)
    expect(has((e) => sub(e) === "timeSignature")).toBe(true)
    expect(has((e) => sub(e) === "programChange")).toBe(true)
    expect(has((e) => sub(e) === "controller")).toBe(true)
    expect(has((e) => sub(e) === "pitchBend")).toBe(true)
    expect(has((e) => sub(e) === "noteOn")).toBe(true)
    expect(has((e) => sub(e) === "noteOff")).toBe(true)
    expect(has((e) => e.type === "sysEx")).toBe(true)
    expect(has((e) => e.type === "dividedSysEx")).toBe(true)
    expect(new Set(all.map((e) => e.trackId)).size).toBe(song.tracks.length)
    // simultaneous events: several events per tick, and a noteOff and noteOn
    // of the same pitch on the same track sharing a tick
    const perTick = new Map<number, number>()
    all.forEach((e) => perTick.set(e.tick, (perTick.get(e.tick) ?? 0) + 1))
    expect([...perTick.values()].some((count) => count >= 8)).toBe(true)
    const noteKey = (e: PlayerEvent) =>
      "noteNumber" in e ? `${e.trackId}:${e.tick}:${e.noteNumber}` : null
    const noteOffKeys = new Set(
      all.filter((e) => sub(e) === "noteOff").map(noteKey),
    )
    expect(
      all.some((e) => sub(e) === "noteOn" && noteOffKeys.has(noteKey(e))),
    ).toBe(true)
    // flattened list is not sorted, so a plain binary search would be wrong
    expect(all.some((e, i) => i > 0 && all[i - 1].tick > e.tick)).toBe(true)
    // the fixture also holds in-progress recording events, which allEvents
    // (and therefore playback) excludes
    expect(
      song.tracks.some((t) => t.events.some((e) => e.isRecording === true)),
    ).toBe(true)

    for (const span of [11.3, 48.37, 480, 1920]) {
      expect(sweepDiff(eventSource, song, span)).toBeNull()
    }
    // metronome events are generated for 4/4, 3/4 and 7/8 sections
    expect(
      eventSource.getEvents(0, song.endOfSong).filter(isMetronome).length,
    ).toBe(legacyGetEvents(song, 0, song.endOfSong).filter(isMetronome).length)
  }, 30_000)

  it("returns each event exactly once across adjacent windows", () => {
    const song = smallFixture()
    const { eventSource } = createSource(song)
    const all = song.allEvents as PlayerEvent[]
    const end = song.endOfSong
    const totalBeats = legacyGetEvents(song, 0, end).filter(isMetronome).length
    for (const span of [1, 48.37, 333]) {
      const counts = new Map<PlayerEvent, number>()
      const beatTicks: number[] = []
      for (let s = 0; s < end; s += span) {
        // the last window is clipped so the sweep covers exactly [0, end)
        for (const e of eventSource.getEvents(s, Math.min(s + span, end))) {
          if (isMetronome(e)) {
            beatTicks.push(e.tick)
          } else {
            counts.set(e, (counts.get(e) ?? 0) + 1)
          }
        }
      }
      expect(counts.size).toBe(all.length)
      expect([...counts.values()].every((c) => c === 1)).toBe(true)
      expect(beatTicks.length).toBe(totalBeats)
      expect(new Set(beatTicks).size).toBe(totalBeats)
    }
  }, 30_000)

  it("keeps track ids and appends metronome events after song events", () => {
    const song = smallFixture()
    const { eventSource } = createSource(song)
    const events = eventSource.getEvents(0, song.timebase * 4)
    const firstBeat = events.findIndex(isMetronome)
    expect(firstBeat).toBeGreaterThan(0)
    expect(events.slice(firstBeat).every(isMetronome)).toBe(true)
    const trackIds = new Set(song.tracks.map((t) => t.id as number))
    expect(
      events.slice(0, firstBeat).every((e) => trackIds.has(e.trackId)),
    ).toBe(true)
  })
})

describe("EventSource with EventScheduler", () => {
  type Step = { seek?: number; loop?: { begin: number; end: number } | null }

  /**
   * Drives two schedulers — one on the legacy filter, one on the index — with
   * identical jittery (sometimes late) timer timestamps, tempo changes,
   * seeks and loop changes, and asserts identical output at every step.
   */
  function runSideBySide(song: Song, steps: Map<number, Step>, total: number) {
    const { eventSource } = createSource(song)
    const notesOff = () =>
      [0, 1, 2].map((ch) => ({
        type: "channel" as const,
        subtype: "controller" as const,
        controllerType: 123,
        value: 0,
        channel: ch,
        trackId: -1,
      }))
    const legacy = new EventScheduler<PlayerEvent>(
      (s, e) => legacyGetEvents(song, s, e),
      notesOff,
      0,
      song.timebase,
      100,
    )
    const indexed = new EventScheduler<PlayerEvent>(
      (s, e) => eventSource.getEvents(s, e),
      notesOff,
      0,
      song.timebase,
      100,
    )
    const random = createRandom(42)
    let bpm = 120
    let timestamp = 0
    let emitted = 0
    for (let i = 0; i < total; i++) {
      const step = steps.get(i)
      if (step?.seek !== undefined) {
        legacy.seek(step.seek)
        indexed.seek(step.seek)
      }
      if (step?.loop !== undefined) {
        legacy.loop = step.loop
        indexed.loop = step.loop
      }
      // 50 ms timer with jitter; every 25th callback is late by 300 ms
      timestamp += 40 + random.next() * 20 + (i % 25 === 24 ? 300 : 0)
      const a = legacy.readNextEvents(bpm, timestamp)
      const b = indexed.readNextEvents(bpm, timestamp)
      expect(b.length).toBe(a.length)
      for (let j = 0; j < a.length; j++) {
        expect(b[j].timestamp).toBe(a[j].timestamp)
        if (a[j].event.trackId === -1 || isMetronome(a[j].event)) {
          expect(b[j].event).toEqual(a[j].event)
        } else {
          expect(b[j].event).toBe(a[j].event)
        }
      }
      expect(indexed.scheduledTick).toBe(legacy.scheduledTick)
      // apply tempo changes like Player does
      for (const { event } of a) {
        if ("subtype" in event && event.subtype === "setTempo") {
          bpm = 60000000 / event.microsecondsPerBeat
        }
      }
      emitted += a.length
    }
    return emitted
  }

  it("schedules identically through playback, seeks and loop transitions", () => {
    const song = smallFixture()
    const bar = song.timebase * 4
    const steps = new Map<number, Step>([
      [60, { seek: bar * 20 + 17 }], // forward seek
      [120, { seek: bar * 3 }], // backward seek
      [140, { loop: { begin: bar * 4, end: bar * 6 + 240 } }],
      [400, { loop: null }],
      [430, { seek: bar * 30 }],
      [450, { loop: { begin: bar * 31, end: bar * 31 + 100 } }], // tiny loop
      [600, { loop: null, seek: 0 }],
    ])
    expect(runSideBySide(song, steps, 700)).toBeGreaterThan(1000)
  }, 30_000)

  it("schedules identically on a real MIDI file with tempo changes", () => {
    const song = loadMidi("tracks.mid")
    const bar = song.timebase * 4
    const steps = new Map<number, Step>([
      [100, { loop: { begin: bar * 2, end: bar * 4 } }],
      [300, { loop: null, seek: bar * 8 }],
    ])
    expect(runSideBySide(song, steps, 500)).toBeGreaterThan(100)
  }, 30_000)

  it("delivers every looped event once per pass", () => {
    const song = smallFixture()
    const { eventSource } = createSource(song)
    const bar = song.timebase * 4
    const loop = { begin: bar * 5 + 30, end: bar * 7 + 200 }
    const scheduler = new EventScheduler<PlayerEvent>(
      (s, e) => eventSource.getEvents(s, e),
      () => [],
      loop.begin,
      song.timebase,
      100,
    )
    scheduler.loop = loop
    const counts = new Map<PlayerEvent, number>()
    let timestamp = 0
    let passes = 0
    let prev = scheduler.scheduledTick
    while (passes < 3) {
      timestamp += 50
      for (const { event } of scheduler.readNextEvents(140, timestamp)) {
        if (!isMetronome(event)) {
          counts.set(event, (counts.get(event) ?? 0) + 1)
        }
      }
      if (scheduler.scheduledTick < prev) {
        passes++
      }
      prev = scheduler.scheduledTick
    }
    // after the 3rd wrap, [loop.begin, scheduledTick) was read a 4th time
    const all = song.allEvents as PlayerEvent[]
    for (const e of all) {
      const inLoop = loop.begin <= e.tick && e.tick < loop.end
      const expected = !inLoop ? 0 : e.tick < scheduler.scheduledTick ? 4 : 3
      expect(counts.get(e) ?? 0).toBe(expected)
    }
  })
})

describe("EventSource index invalidation", () => {
  const indexOf = (eventSource: EventSource, song: Song) =>
    // biome-ignore lint/complexity/useLiteralKeys: reads a private field
    eventSource["playbackIndexes"].get(song.allEvents as PlayerEvent[])

  it("reuses the index until the song changes", () => {
    const song = smallFixture()
    const { eventSource } = createSource(song)
    expect(indexOf(eventSource, song)).toBeUndefined()
    eventSource.getEvents(0, 100)
    const index = indexOf(eventSource, song)
    expect(index?.source).toBe(song.allEvents)
    eventSource.getEvents(100, 200)
    eventSource.getEvents(5000, 6000)
    expect(indexOf(eventSource, song)).toBe(index)

    // an edit invalidates allEvents, so the next read builds a new index
    const track = instrumentTracksOf(song)[0]
    track.updateEvent<NoteEvent>(firstNote(track).id, { velocity: 1 })
    expect(indexOf(eventSource, song)).toBeUndefined()
    eventSource.getEvents(0, 100)
    expect(indexOf(eventSource, song)).not.toBe(index)
    expect(indexOf(eventSource, song)?.source).toBe(song.allEvents)
  })

  it("reflects every kind of edit on the next read", () => {
    const song = smallFixture()
    const { eventSource } = createSource(song)
    const bar = song.timebase * 4
    const window: [number, number] = [bar * 10, bar * 10 + 48]
    const check = () => {
      expect(diffFromLegacy(eventSource, song, ...window)).toBeNull()
      expect(sweepDiff(eventSource, song, 480)).toBeNull()
    }
    eventSource.getEvents(...window)
    const track = instrumentTracksOf(song)[1]

    // add a note inside the window
    const added = track.addEvent<NoteEvent>({
      type: "channel",
      subtype: "note",
      noteNumber: 64,
      velocity: 99,
      duration: 10,
      tick: window[0] + 5,
    })
    let events = eventSource.getEvents(...window)
    expect(
      events.some(
        (e) =>
          e.trackId === track.id &&
          "subtype" in e &&
          e.subtype === "noteOn" &&
          e.noteNumber === 64 &&
          e.velocity === 99,
      ),
    ).toBe(true)
    check()

    // move it out of the window
    track.updateEvent<NoteEvent>(added.id, { tick: window[0] + bar })
    events = eventSource.getEvents(...window)
    expect(events.some((e) => "velocity" in e && e.velocity === 99)).toBe(false)
    check()

    // change velocity of an existing note
    const note = firstNote(track)
    track.updateEvent<NoteEvent>(note.id, { velocity: 3 })
    expect(
      eventSource
        .getEvents(note.tick, note.tick + 1)
        .some((e) => "velocity" in e && e.velocity === 3),
    ).toBe(true)
    check()

    // remove events
    track.removeEvents([added.id, note.id])
    check()

    // channel change, tempo edit, add/remove/move tracks
    track.channel = 7
    check()
    song.conductorTrack?.setTempo(90, window[0] + 10)
    check()
    const extra = emptyTrack(3)
    song.addTrack(extra)
    extra.addEvent<NoteEvent>({
      type: "channel",
      subtype: "note",
      noteNumber: 70,
      velocity: 50,
      duration: 100,
      tick: window[0],
    })
    expect(
      eventSource.getEvents(...window).some((e) => e.trackId === extra.id),
    ).toBe(true)
    check()
    song.moveTrack(1, 3)
    check()
    song.removeTrack(extra.id)
    expect(
      eventSource.getEvents(...window).some((e) => e.trackId === extra.id),
    ).toBe(false)
    check()
  }, 30_000)

  it("reflects batched edits on the next read", () => {
    const song = smallFixture()
    const { eventSource } = createSource(song)
    const check = () => expect(sweepDiff(eventSource, song, 480)).toBeNull()
    eventSource.getEvents(0, 480)
    const track = instrumentTracksOf(song)[0]
    const notes = () => track.events.filter((e) => "noteNumber" in e)
    const expectNewIndex = (write: () => void) => {
      const before = indexOf(eventSource, song)
      write()
      check()
      expect(indexOf(eventSource, song)).not.toBe(before)
    }

    // in-place replacement (a few key-preserving updates)
    expectNewIndex(() =>
      track.updateEvents(
        notes()
          .slice(0, 3)
          .map((e) => ({ id: e.id, velocity: 1 })),
      ),
    )
    // spliced segments (many key-preserving updates, then moves)
    expectNewIndex(() =>
      track.updateEvents(notes().map((e) => ({ id: e.id, velocity: 2 }))),
    )
    expectNewIndex(() =>
      track.updateEvents(
        notes()
          .slice(0, 40)
          .map((e) => ({ id: e.id, tick: e.tick + 7 })),
      ),
    )
    // batch removal and insertion
    expectNewIndex(() =>
      track.removeEvents(
        notes()
          .slice(0, 40)
          .map((e) => e.id),
      ),
    )
    expectNewIndex(() =>
      track.addEvents<NoteEvent>(
        Array.from({ length: 40 }, (_, i) => ({
          type: "channel" as const,
          subtype: "note" as const,
          noteNumber: 40 + i,
          velocity: 77,
          duration: 30,
          tick: 480 * i + 3,
        })),
      ),
    )
  }, 30_000)

  it("plays recorded events only once recording finishes", () => {
    const song = smallFixture()
    const { eventSource } = createSource(song)
    const track = instrumentTracksOf(song)[0]
    const tick = song.timebase * 4 * 12 + 7
    eventSource.getEvents(tick, tick + 48)

    // MIDIRecorder: noteOn adds an isRecording note, position updates
    // extend its duration, stopping clears the flag
    const note = track.addEvent<NoteEvent>({
      type: "channel",
      subtype: "note",
      noteNumber: 61,
      velocity: 77,
      duration: 0,
      tick,
      isRecording: true,
    })
    const recorded = (events: PlayerEvent[]) =>
      events.filter((e) => "velocity" in e && e.velocity === 77)
    expect(recorded(eventSource.getEvents(tick, tick + 48))).toEqual([])
    for (let d = 10; d <= 240; d += 10) {
      track.updateEvent<NoteEvent>(note.id, { duration: d })
      expect(recorded(eventSource.getEvents(tick, tick + 300))).toEqual([])
    }
    expect(diffFromLegacy(eventSource, song, tick, tick + 300)).toBeNull()

    track.updateEvents([{ id: note.id, isRecording: false }])
    const events = eventSource.getEvents(tick, tick + 300)
    expect(recorded(events).length).toBe(1)
    expect(
      events.some(
        (e) =>
          "subtype" in e &&
          e.subtype === "noteOff" &&
          e.noteNumber === 61 &&
          e.tick === tick + 240,
      ),
    ).toBe(true)
    expect(diffFromLegacy(eventSource, song, tick, tick + 300)).toBeNull()
  })

  it("follows song replacement", () => {
    const first = smallFixture()
    const { songStore, eventSource } = createSource(first)
    eventSource.getEvents(0, 480)
    const firstIndex = indexOf(eventSource, first)
    expect(firstIndex).toBeDefined()

    const second = loadMidi("tracks.mid")
    songStore.song = second
    expect(diffFromLegacy(eventSource, second, 0, 480)).toBeNull()
    expect(indexOf(eventSource, second)).toBeDefined()
    expect(indexOf(eventSource, second)).not.toBe(firstIndex)
    expect(sweepDiff(eventSource, second, 480)).toBeNull()

    // switching back to the unchanged song reuses its index
    songStore.song = first
    expect(sweepDiff(eventSource, first, 480)).toBeNull()
    expect(indexOf(eventSource, first)).toBe(firstIndex)
  }, 30_000)
})
