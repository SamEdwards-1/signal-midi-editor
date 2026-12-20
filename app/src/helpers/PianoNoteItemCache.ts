import { NoteEvent } from "@signal-app/core"
import { Rect } from "../entities/geometry/Rect"
import { NoteCoordTransform } from "../entities/transform/NoteCoordTransform"

export type PianoNoteItem = Rect & {
  id: number
  velocity: number
  noteNumber: number
  isSelected: boolean
}

interface Entry {
  readonly id: number
  // Inputs `item` was derived from
  tick: number
  duration: number
  noteNumber: number
  velocity: number
  isSelected: boolean
  geometryVersion: number
  item: PianoNoteItem
  // Last derivation that saw this note, used to prune invisible notes
  generation: number
}

/**
 * Derives the piano roll's note items while reusing everything that did not
 * change since the previous derivation:
 *
 * - An item object is reused when its note's tick, duration, noteNumber,
 *   velocity and selection state are unchanged (compared by note ID, because
 *   event snapshots are cloned and event identity is not stable).
 * - Geometry (`getRect`/`getDrumRect`) is only recomputed when tick, duration
 *   or noteNumber change, or when the transform or drum mode changes. A
 *   selection or velocity change only re-wraps the cached bounds.
 * - The previous array is returned when every item is reused in the same
 *   order, so downstream React.memo / GLNode buffer checks see no change.
 *
 * Selection membership is checked against a Set, so a derivation is
 * O(visible notes) rather than O(visible notes * selected notes).
 */
export class PianoNoteItemCache {
  private readonly entries = new Map<number, Entry>()
  private generation = 0
  private transform: NoteCoordTransform | null = null
  private isRhythmTrack = false
  private geometryVersion = 0
  private items: PianoNoteItem[] = []
  // entryList[i] is the entry of items[i]
  private entryList: Entry[] = []

  // Number of notes currently cached (only the latest derivation's notes)
  get size(): number {
    return this.entries.size
  }

  derive(
    noteEvents: readonly NoteEvent[],
    transform: NoteCoordTransform,
    isRhythmTrack: boolean,
    selectedNoteIds: ReadonlySet<number>,
  ): PianoNoteItem[] {
    if (transform !== this.transform || isRhythmTrack !== this.isRhythmTrack) {
      // Every note's geometry depends on these
      this.transform = transform
      this.isRhythmTrack = isRhythmTrack
      this.geometryVersion++
    }

    const entries = this.entries
    const geometryVersion = this.geometryVersion
    const generation = ++this.generation
    const prevItems = this.items
    const prevEntries = this.entryList
    // Allocated lazily, once an item differs from the previous output
    let items: PianoNoteItem[] | null = null
    let entryList: Entry[] | null = null
    if (noteEvents.length !== prevItems.length) {
      items = []
      entryList = []
    }

    for (let i = 0; i < noteEvents.length; i++) {
      const e = noteEvents[i]
      const isSelected = selectedNoteIds.has(e.id)

      // Snapshots usually keep their order, so try the same index first
      let entry: Entry | undefined = prevEntries[i]
      if (entry === undefined || entry.id !== e.id) {
        entry = entries.get(e.id)
      }

      if (entry === undefined) {
        entry = {
          id: e.id,
          tick: e.tick,
          duration: e.duration,
          noteNumber: e.noteNumber,
          velocity: e.velocity,
          isSelected,
          geometryVersion,
          item: createItem(e, getRect(e, transform, isRhythmTrack), isSelected),
          generation,
        }
        entries.set(e.id, entry)
      } else {
        entry.generation = generation
        if (
          entry.geometryVersion !== geometryVersion ||
          entry.tick !== e.tick ||
          entry.duration !== e.duration ||
          entry.noteNumber !== e.noteNumber
        ) {
          entry.tick = e.tick
          entry.duration = e.duration
          entry.noteNumber = e.noteNumber
          entry.velocity = e.velocity
          entry.isSelected = isSelected
          entry.geometryVersion = geometryVersion
          entry.item = createItem(
            e,
            getRect(e, transform, isRhythmTrack),
            isSelected,
          )
        } else if (
          entry.velocity !== e.velocity ||
          entry.isSelected !== isSelected
        ) {
          entry.velocity = e.velocity
          entry.isSelected = isSelected
          entry.item = createItem(e, entry.item, isSelected)
        }
      }

      if (items === null || entryList === null) {
        if (entry.item === prevItems[i]) {
          continue
        }
        // Positions before i hold the same items, hence the same entries.
        // Copy everything (same length) and overwrite from here on.
        items = prevItems.slice()
        entryList = prevEntries.slice()
      }
      items[i] = entry.item
      entryList[i] = entry
    }

    // Forget notes that are no longer visible
    if (entries.size > noteEvents.length) {
      for (const [id, entry] of entries) {
        if (entry.generation !== generation) {
          entries.delete(id)
        }
      }
    }

    if (items === null || entryList === null) {
      return prevItems
    }
    this.items = items
    this.entryList = entryList
    return items
  }
}

function getRect(
  e: NoteEvent,
  transform: NoteCoordTransform,
  isRhythmTrack: boolean,
): Rect {
  return isRhythmTrack ? transform.getDrumRect(e) : transform.getRect(e)
}

function createItem(
  e: NoteEvent,
  bounds: Rect,
  isSelected: boolean,
): PianoNoteItem {
  return {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    id: e.id,
    velocity: e.velocity,
    noteNumber: e.noteNumber,
    isSelected,
  }
}
