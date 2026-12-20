import { HistoryBudget } from "./HistoryStack"

const MiB = 1024 * 1024

/**
 * Retention budget for the editor's undo/redo history (undo and redo
 * combined). See `HistoryStack.ts` for the eviction policy.
 *
 * User-facing behaviour:
 * - Up to `maxEntries` (200) undo steps are kept on typical songs.
 * - On very large songs fewer steps are kept, so that the estimated memory
 *   held by history stays under `maxBytes`; the oldest steps are dropped
 *   first. At least one undo step (and one redo step after undoing) is always
 *   kept, however large the song.
 * - Opening, creating or replacing a song clears the history.
 *
 * Sizing (see `history.bench.test.ts`): event objects are shared by
 * reference between the live song and the snapshots, so a step mostly costs
 * its two reference arrays per track (~16 bytes per event on 64-bit V8
 * without pointer compression, about half that in Chrome) plus any event
 * versions only it still references. On a 104k-event song a small edit
 * costs ~1.7 MiB and 128 MiB kept 79 steps of a mixed workload (unbounded
 * history retained 649 MiB after 400 edits). A 16k-event song costs ~0.26 MiB
 * per step, so 200 steps stay around 50 MiB and the entry limit applies.
 */
export const HISTORY_BUDGET: HistoryBudget = {
  maxEntries: 200,
  maxBytes: 128 * MiB,
}
