/**
 * Content revisions.
 *
 * A revision is a number drawn from one session-wide, strictly increasing
 * counter. Content mutations stamp the mutated `Track` (and, for song-level
 * edits, the `Song`) with a fresh revision, so:
 *
 * - a revision value is never reused, even across different songs/tracks;
 * - for a given object, an unchanged revision means unchanged content.
 *
 * `Song.revision` is the newest revision of the song itself and all of its
 * tracks, so comparing it with a previously captured value tells whether the
 * song has been edited since — without copying or diffing any events.
 *
 * Revisions exist only at runtime. They are not written to MIDI files or
 * autosave data and start over on every page load.
 */
export type Revision = number

let lastRevision: Revision = 0

/** Returns a revision that is newer than every revision issued before it. */
export const nextRevision = (): Revision => ++lastRevision
