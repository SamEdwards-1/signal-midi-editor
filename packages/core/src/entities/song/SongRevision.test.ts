import { ControllerEvent, ProgramChangeEvent } from "midifile-ts"
import { autorun, configure, observe } from "mobx"
import { beforeEach, describe, expect, it } from "vitest"
import { CommandService } from "../../commands"
import { songFromMidi, songToMidi } from "../../midi"
import { timeSignatureMidiEvent } from "../../midi/MidiEvent"
import { nextRevision } from "../revision/Revision"
import { emptyTrack, NoteEvent, Track, TrackEventOf } from "../track"
import { Song } from "./Song"
import { emptySong } from "./SongFactory"

// Same setting as the app (app/src/index.tsx)
configure({ enforceActions: "never" })

const note = (tick: number, noteNumber = 60): Omit<NoteEvent, "id"> => ({
  type: "channel",
  subtype: "note",
  tick,
  duration: 120,
  noteNumber,
  velocity: 100,
})

/** A saved song with one note on track 1 */
const savedSong = () => {
  const song = emptySong()
  const track = song.tracks[1]
  const n = track.addEvent<NoteEvent>(note(0))
  song.isSaved = true
  return { song, track, noteId: n.id }
}

const countChanges = (track: Track) => {
  let count = 0
  observe(track, "revision", () => count++)
  return () => count
}

describe("Track revision", () => {
  let track: Track
  beforeEach(() => {
    track = emptyTrack(0)
  })

  it("changes on every kind of event mutation", () => {
    const steps: [string, () => void][] = [
      ["addEvent", () => track.addEvent(note(0))],
      ["addEvents", () => track.addEvents([note(10), note(20)])],
      [
        "updateEvent",
        () => track.updateEvent<NoteEvent>(track.events[0].id, { tick: 5 }),
      ],
      [
        "updateEvents",
        () => track.updateEvents([{ id: track.events[0].id, tick: 6 }]),
      ],
      ["removeEvent", () => track.removeEvent(track.events[0].id)],
      ["removeEvents", () => track.removeEvents([track.events[0].id])],
      [
        "createOrUpdate",
        () =>
          track.createOrUpdate<TrackEventOf<ControllerEvent>>({
            type: "channel",
            subtype: "controller",
            controllerType: 1,
            tick: 480,
            value: 10,
          }),
      ],
      ["setVolume", () => track.setVolume(90, 0)],
      ["setPan", () => track.setPan(30, 0)],
      ["setName", () => track.setName("Lead")],
      [
        "setColor",
        () => track.setColor({ red: 1, green: 2, blue: 3, alpha: 255 }),
      ],
      ["setColor(null)", () => track.setColor(null)],
      ["setTempo", () => track.setTempo(140, 0)],
      ["channel", () => (track.channel = 3)],
    ]
    for (const [name, mutate] of steps) {
      const before = track.revision
      mutate()
      expect(track.revision, name).toBeGreaterThan(before)
    }
  })

  it("does not change when nothing changes", () => {
    const { id } = track.addEvent<NoteEvent>(note(0))
    track.setVolume(90, 0)
    track.setName("Lead")
    const before = track.revision

    track.updateEvent<NoteEvent>(id, { tick: 0 }) // same value
    track.updateEvents([{ id, velocity: 100 }]) // same value
    track.removeEvent(123456) // unknown id
    track.removeEvents([])
    track.setVolume(90, 0) // same value
    track.setName("Lead") // same value
    const { channel } = track
    track.channel = channel // same channel
    track.addEvents([])
    track.updateEndOfTrack() // derived data only
    track.id = 42 as Track["id"] // identity, not content
    void track.events
    void track.name
    void track.color
    track.getEventById(id)

    expect(track.revision).toBe(before)
  })

  it("stamps a batch operation once", () => {
    const changes = countChanges(track)
    track.addEvents([note(0), note(10), note(20), note(30)])
    expect(changes()).toBe(1)
    track.updateEvents(
      track.events.map((e) => ({ id: e.id, tick: e.tick + 1 })),
    )
    expect(changes()).toBe(2)
  })

  it("is not serialized and is fresh for deserialized tracks", () => {
    track.addEvent(note(0))
    const copy = track.clone()
    expect(copy.revision).not.toBe(track.revision)
  })
})

describe("Song revision and saved state", () => {
  it("starts saved", () => {
    expect(new Song().isSaved).toBe(true)
    expect(emptySong().isSaved).toBe(true)
  })

  it("is dirtied by every supported content mutation", () => {
    const commands = new CommandService({
      get song() {
        return current
      },
    })
    let current: Song
    const mutations: [
      string,
      (song: Song, track: Track, noteId: number) => void,
    ][] = [
      ["add note", (_s, t) => t.addEvent(note(480))],
      ["move note", (_s, t, id) => t.updateEvent<NoteEvent>(id, { tick: 240 })],
      ["remove note", (_s, t, id) => t.removeEvent(id)],
      [
        "change velocity (command)",
        (_s, t, id) =>
          commands.track.batchUpdateNotesVelocity(t.id, [id], {
            type: "set",
            value: 1,
          }),
      ],
      [
        "transpose (command)",
        (_s, t, id) => commands.track.transposeNotes(t.id, [id], 12),
      ],
      ["volume", (_s, t) => t.setVolume(10, 0)],
      ["pan", (_s, t) => t.setPan(10, 0)],
      [
        "control change",
        (_s, t) =>
          t.createOrUpdate<TrackEventOf<ControllerEvent>>({
            type: "channel",
            subtype: "controller",
            controllerType: 11,
            tick: 0,
            value: 1,
          }),
      ],
      [
        "program change",
        (_s, t) =>
          t.createOrUpdate<TrackEventOf<ProgramChangeEvent>>({
            type: "channel",
            subtype: "programChange",
            tick: 0,
            value: 5,
          }),
      ],
      ["track name", (_s, t) => t.setName("Bass")],
      [
        "track color",
        (_s, t) => t.setColor({ red: 1, green: 1, blue: 1, alpha: 1 }),
      ],
      ["track channel", (_s, t) => (t.channel = 5)],
      ["tempo", (s) => s.conductorTrack?.setTempo(90, 0)],
      [
        "time signature",
        (s) =>
          s.conductorTrack?.addEvent({
            ...timeSignatureMidiEvent(0, 3, 4),
            tick: 1920,
          }),
      ],
      ["song name", (s) => (s.name = "My Song")],
      ["timebase", (s) => (s.timebase = 960)],
      ["add track", (s) => s.addTrack(emptyTrack(1))],
      ["insert track", (s) => s.insertTrack(emptyTrack(1), 1)],
      ["remove track", (s, t) => s.removeTrack(t.id)],
      [
        "reorder tracks",
        (s) => {
          s.addTrack(emptyTrack(1))
          s.isSaved = true
          s.moveTrack(1, 2)
        },
      ],
      [
        "recording",
        (_s, t) => {
          const n = t.addEvent<NoteEvent>({ ...note(960), isRecording: true })
          t.updateEvent<NoteEvent>(n.id, { duration: 480 })
          t.updateEvents([{ id: n.id, isRecording: false }])
        },
      ],
    ]
    for (const [name, mutate] of mutations) {
      const { song, track, noteId } = savedSong()
      current = song
      expect(song.isSaved, name).toBe(true)
      const before = song.revision
      mutate(song, track, noteId)
      expect(song.revision, name).toBeGreaterThan(before)
      expect(song.isSaved, name).toBe(false)
    }
  })

  it("is dirtied by each step of a recording session", () => {
    const { song, track } = savedSong()
    const revisions = [song.revision]
    const n = track.addEvent<NoteEvent>({
      ...note(0),
      duration: 0,
      isRecording: true,
    })
    revisions.push(song.revision)
    track.updateEvent<NoteEvent>(n.id, { duration: 10 })
    revisions.push(song.revision)
    track.updateEvents([{ id: n.id, isRecording: false }])
    revisions.push(song.revision)
    for (let i = 1; i < revisions.length; i++) {
      expect(revisions[i]).toBeGreaterThan(revisions[i - 1])
    }
    expect(song.isSaved).toBe(false)
  })

  it("is not dirtied by UI-only or no-op changes", () => {
    const { song, track, noteId } = savedSong()
    const before = song.revision

    song.filepath = "/tmp/a.mid"
    song.cloudSongId = "id"
    song.cloudSongDataId = "data"
    song.fileHandle = null
    const { name, timebase } = song
    song.name = name
    song.timebase = timebase
    song.moveTrack(1, 1)
    song.removeTrack(999 as Track["id"])
    song.updateEndOfSong()
    track.updateEvent<NoteEvent>(noteId, { tick: 0 })
    void song.measures
    void song.allEvents
    void song.endOfSong
    void song.timeSignatures
    void song.conductorTrack

    expect(song.revision).toBe(before)
    expect(song.isSaved).toBe(true)
  })

  it("strictly increases on each edit and notifies observers", () => {
    const { song, track } = savedSong()
    const seen: number[] = []
    const dispose = autorun(() => seen.push(song.revision))
    track.addEvent(note(10))
    song.name = "x"
    song.addTrack(emptyTrack(2))
    song.tracks[2].addEvent(note(20))
    song.filepath = "ui-only"
    dispose()
    expect(seen).toHaveLength(5)
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]).toBeGreaterThan(seen[i - 1])
    }
  })

  it("does not reuse revisions after a track is removed", () => {
    const { song, track } = savedSong()
    song.addTrack(emptyTrack(1))
    const newest = song.tracks[2]
    newest.addEvent(note(0))
    const beforeRemoval = song.revision
    song.removeTrack(newest.id)
    expect(song.revision).toBeGreaterThan(beforeRemoval)
    track.addEvent(note(1))
    expect(song.revision).toBeGreaterThan(beforeRemoval)
  })

  it("isSaved assignment and markSaved", () => {
    const { song, track } = savedSong()
    song.isSaved = false
    expect(song.isSaved).toBe(false)
    song.isSaved = true
    expect(song.isSaved).toBe(true)

    // a save whose data was captured before a later edit stays unsaved
    const captured = song.revision
    track.addEvent(note(100))
    song.markSaved(captured)
    expect(song.isSaved).toBe(false)
    song.markSaved()
    expect(song.isSaved).toBe(true)
  })

  it("keeps the saved flag through undo/redo snapshots", () => {
    const { song, track } = savedSong()
    const savedSnapshot = Song.deserialize(song.serialize())
    expect(savedSnapshot.isSaved).toBe(true)

    track.addEvent(note(480))
    const dirtySnapshot = Song.deserialize(song.serialize())
    expect(dirtySnapshot.isSaved).toBe(false)
    expect(dirtySnapshot.tracks[1].events.length).toBe(track.events.length)

    // restored songs only change on real edits
    const revision = savedSnapshot.revision
    void savedSnapshot.allEvents
    expect(savedSnapshot.revision).toBe(revision)
    savedSnapshot.tracks[1].addEvent(note(960))
    expect(savedSnapshot.isSaved).toBe(false)
  })

  it("leaves imported songs unsaved until the caller marks them saved", () => {
    const { song } = savedSong()
    const imported = songFromMidi(songToMidi(song))
    expect(imported.isSaved).toBe(false)
    imported.isSaved = true
    expect(imported.isSaved).toBe(true)
  })

  it("issues globally unique revisions", () => {
    const a = new Song()
    const b = new Song()
    expect(a.revision).not.toBe(b.revision)
    const r = nextRevision()
    expect(nextRevision()).toBe(r + 1)
  })
})
