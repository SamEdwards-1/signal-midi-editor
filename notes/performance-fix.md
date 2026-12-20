# Performance fixes for ryohey/signal#629: report

- **Date:** 2026-10-03
- **Base:** `main` @ `632de968` (the same commit the issue investigation used)
- **Method:** each of the 10 sub-issues (#630–#639) went to its own sub-agent, working in parallel in its own git worktree off the same base. Every agent first checked the issue's diagnosis against the code, then implemented the fix, added tests and a reproducible benchmark, and reported back. A final integration pass applied all 10 patches to one tree to check they combine (see [Integration check](#integration-check)).
- **State:** nothing is committed or pushed. Each fix sits uncommitted in its worktree on a branch named `<issue>/<slug>`. Commit, push and PR commands are at the end.

> **Measurement caveat (applies to every number below).** Unless a row says "browser", numbers come from Node/vitest (sometimes jsdom) micro-benchmarks or exact operation counts. They don't come from production-build frame timings on a real device. All ten agents ran at the same time on one machine (i7-10750H, Windows 11, Node 22.23.2), so absolute times are noisy; the before/after ratios and the exact counts are the reliable part. Every issue's acceptance criteria ask for production-build frame or scheduler percentiles, and none of those have been collected yet. That is the main remaining work across the set.

---

## Summary

| # | Proposal | Branch | PR keyword | Headline result (before → after) | Tests after (before) |
|---|---|---|---|---|---|
| [630](https://github.com/ryohey/signal/issues/630) | Correct note overlap bounds | `630/note-overlap-bounds` | Fixes | Notes retained, 100k-note song, late viewport: **45,100 → 100** (exact) | app 46 (28), core 40 (40) |
| [631](https://github.com/ryohey/signal/issues/631) | Cache external-store snapshots | `631/stable-store-snapshots` | Fixes | Commits for 20 offscreen edits **20 → 0**. Loader runs per 50 scroll steps **100 → 50**. Snapshot-cache warnings (headless Chrome) **1 → 0** | app 67 (28) |
| [632](https://github.com/ryohey/signal/issues/632) | Index playback events by tick | `632/playback-tick-index` | Fixes | Range lookup on 100,930 events, p50 **~8–10 ms → ~0.5 µs**. Allocation per lookup **3.2 MB → 239 B** | app 49 + 1 skipped bench (28) |
| [633](https://github.com/ryohey/signal/issues/633) | Query visible events before copying | `633/visible-event-queries` | Fixes | Per viewport update at 100k notes, p50: piano roll + 15 ghost tracks **73.0 → 0.38 ms**; arrange **75.4 → 0.14 ms** | app 56 + 5 skipped (28) |
| [634](https://github.com/ryohey/signal/issues/634) | Reuse note derivations and selection sets | `634/memoize-note-derivations` | Fixes | 10 playback re-renders at 200 notes: hit-area renders **6,000 → 0**, GL buffer uploads **20 → 0** | app 63 (28) |
| [635](https://github.com/ryohey/signal/issues/635) | Edit revisions, skip unchanged autosaves | `635/edit-revisions-autosave` | Fixes | One note edit on a 16×10k-note song **18–25 ms → 0.05 ms**. 30 idle autosave ticks: **30 writes → 1** | core 54 (40), app 66 (28) |
| [636](https://github.com/ryohey/signal/issues/636) | Batch event mutations | `636/batch-ordered-mutations` | Fixes | 10k-event batch on a 50k-note track: transpose **3,286 → 37 ms**, remove **434 → 24 ms**, paste **747 → 47 ms** | core 125 + 1 skipped (40), app 28 (28) |
| [637](https://github.com/ryohey/signal/issues/637) | Bound undo history | `637/bounded-undo-history` | **Part of** | Retained history heap after 400 edits, 104k events: **649 MiB → 128 MiB** | app 75 + 1 skipped (28) |
| [638](https://github.com/ryohey/signal/issues/638) | MP3 encoding in a worker | `638/mp3-worker-encoding` | Fixes | 5-min stereo export (browser harness): main-thread long task **28–34 s → none**. Conversion temporaries **152 MiB → 0.3 MiB**. Output byte-identical | app 88 (28), player 3 (1) |
| [639](https://github.com/ryohey/signal/issues/639) | Minify production bundles | `639/minify-production-bundle` | Fixes | Editor startup JS **5,042 → 2,412 KiB raw** (−52%), **1,091 → 762 KiB gzip** (−30%). Editor ready (browser) p50 **907 → 808 ms** | app 28 (28) |

`npm run typecheck -w app` passes on every branch. No test failures exist on `main` at the base commit; the "before" counts above are main's passing totals.

### Worktree locations

All are under `C:\Users\sedwa\code\signal_ryohey\.claude\worktrees\`:

| # | Worktree folder |
|---|---|
| 630 | `agent-a2db43d60e5965a1e` |
| 631 | `agent-a46e3995b2306a874` |
| 632 | `agent-a2638677161bd4fa8` |
| 633 | `agent-abb2141e4a1373f80` |
| 634 | `agent-acd1fd86329d60763` |
| 635 | `agent-a1a87f9a5071e317e` |
| 636 | `agent-a23410d98251653a7` |
| 637 | `agent-a54e7d5dd7e1b4bbc` |
| 638 | `agent-aefb867eb794c536a` |
| 639 | `agent-a2bc59de7817ee12e` |
| all 10 combined | `perf-629-integration` (branch `629/perf-integration`, reference only, not for a PR) |

---

## Bugs found beyond the issues' scope

Several agents found real defects while checking the diagnoses. Most were fixed in the relevant branch.

| Found in | Defect | Status |
|---|---|---|
| #635 | **Autosave has never worked for large songs.** `uint8ArrayToBase64` used `String.fromCharCode(...bytes)`, which throws `RangeError` once the MIDI exceeds about 120–150 KB. Every 10 s tick redid the full MIDI serialization and then failed (about 1.6 s per tick on a 160k-event song). | Fixed (base64 is now encoded in 32 KB chunks; output is byte-identical) |
| #639 | **Sentry is inactive in production.** `define: {"process.env": env}` only loads `FIREBASE_*` variables, so `SENTRY_DSN` and `VERCEL_ENV` are never injected. No source maps are uploaded either. | **Not fixed**; follow-up |
| #636, #633 | `OrderedArray.remove/update` check `index !== undefined`, which is always true. When `indexOf` returns −1, `splice(-1, 1)` deletes the **last** event and leaves a duplicate id. This can happen after a JSON round-trip of a Track. | Fixed in #636 |
| #637 | Undo/redo dropped `fileHandle`, `cloudSongId` and `cloudSongDataId`, so after an undo "Save" lost its target and a cloud save would create a new song. | Fixed in #637 |
| #637 | Undo across a track switch lost the piano-roll selection. | Fixed in #637 |
| #637 | Pan/volume slider drags recorded 2 undo entries, so the first undo did nothing visible. Create-note-then-drag also recorded 2. TrackDialog name/channel edits and right-click instrument-mark deletes were not undoable on their own. | Fixed in #637 |
| #634 | `useNotes` read `isRhythmTrack` without subscribing to it, which can leave stale (non-drum) geometry. webgl-react's `<Transform>` allocates a new matrix on every render, so every playback cursor move re-registered every hit area and re-uploaded the note buffers. | Fixed in #634 (`StableTransform`); upstream webgl-react fix is a follow-up |
| #631 | `useDisposable` disposed during render, so an abandoned render could dispose the live instance, and under Strict Mode it never disposed on the real unmount. | Fixed in #631 |
| #631, #633 | `EventView.setRange` set two observables outside a batch, so each scroll step recomputed twice. | Fixed in both (made atomic) |
| #638 | Export cancellation: a global `isCanceled` flag raced with the next export. Cancel during MP3 encoding never worked, because encode, Blob and download ran in one synchronous task. Errors left the progress dialog open. | Fixed in #638 |
| #635 | Async manual saves (file, cloud, Electron) set `isSaved = true` after an `await`, so edits made during the save are marked saved. | Not fixed; follow-up (use `song.markSaved(capturedRevision)`) |
| #639 | Service worker: `font-atlas-*.png` is not precached, so offline boot shows an image decode error. The runtime-caching regex `/^\/.*$/` can never match, because Workbox matches absolute URLs. | Not fixed; follow-up |
| #639 | `biome.json` only includes `*.ts/tsx/js/jsx`, so `.mts` config files are never linted. | Not fixed; follow-up |

---

## Per-issue detail

### #630: Correct note overlap bounds

- **Diagnosis:** confirmed. `Range.fromLength(e.tick, e.tick + e.duration)` produced `[t, 2t + d)`, so any note with `t > startTick / 2` was retained. The old code reproduced the issue's numbers exactly.
- **Change:**
  - `EventView.windowedEvents` now reuses core `isEventOverlapRange` (it already had the right half-open interval, and its only caller was a test).
  - That predicate now treats zero- and negative-duration notes as point events (`start <= tick < end`). Before, a zero-length note exactly at `startTick` was hidden.
- **Results:** retained notes, notes every 10 ticks with duration 5:

  | Notes | Viewport | Before | After |
  |---|---|---|---|
  | 100k | [100000, 101000) | 5,100 | 100 |
  | 100k | [500000, 501000) | 25,100 | 100 |
  | 100k | [900000, 901000) | 45,100 | 100 |
  | 10k | [90000, 91000) | 4,600 | 100 |

  In pencil mode that is about 135,300 → 300 hit areas at the late viewport (derived from 3 hit areas per note).
- **Acceptance:**
  - Regression case, edge-case tests and exact-100 dense fixtures: Met.
  - Scroll/drag/resize/zoom behaviour: Partial (verified by reading the code, not in a browser).
  - Frame-time percentiles: not measured.
- **Watch:** short drum notes are drawn as fixed-size circles centred on their tick, so they can now vanish slightly early at the left edge. This was hidden by the old bug; the mirror case at the right edge already exists on main. Suggested follow-up: a pixel margin for duration events.

### #631: Cache external-store snapshots before subscription

- **Diagnosis:** confirmed, and worse than described.
  - An allocating selector using default `Object.is` equality in `useMobxSelector` throws "Maximum update depth exceeded". Current call sites only avoid it by passing lodash `isEqual`.
  - `useMobxGetter` on allocating computed getters such as `song.timeSignatures` gives a cache warning plus an extra mount commit.
- **Change:**
  - New `app/src/observer/MobxExternalStore.ts`: a `useSyncExternalStore` source backed by a MobX `Reaction`. Its snapshot stays `Object.is`-stable before the first subscriber, while subscribed, and across unsubscribe/resubscribe. It notifies only after the new snapshot is stored, and never for an unchanged value.
  - It releases its reaction on: a dependency change while unsubscribed, one microtask after the last unsubscribe, 1 s after a read with no subscriber, or `dispose()`. No `keepAlive`.
  - `EventView` uses it with structural comparison, and `setRange` is atomic.
  - `useMobxSelector` uses one store per deps list. `useDisposable` now disposes in effect cleanup instead of during render.
- **Results** (jsdom, React dev build, Strict Mode):

  | Scenario | Before | After |
  |---|---|---|
  | 50 scroll steps, loader runs | 100 | 50 |
  | 20 offscreen edits, commits | 20 | 0 |
  | Track switch and back, commits / loads | 4 / 6 | 2 / 3 |
  | `useEventView` mount, commits | 2 | 1 |
  | Browser (headless Chrome, `/edit` load): "getSnapshot should be cached" warnings | 1 | 0 |

- **Acceptance:**
  - Snapshot-identity, update, coverage and Strict-Mode/disposal criteria: Met.
  - Browser warnings: Partial (page load only, no interaction).
  - Browser commit counts: Partial (jsdom only).
- **Follow-ups:** `use-sync-external-store` is now unused by app source (left in `package.json` to avoid lockfile churn).

### #632: Index playback events by tick

- **Diagnosis:** confirmed. Extra findings:
  - The old filter also allocates about 3.2 MB per call, roughly 65 MB/s of garbage at 20 Hz.
  - Emission order matters for divided SysEx, because the synth has one shared `syxBuffer`. So the original order was preserved exactly rather than emitting in tick order.
- **Change:**
  - New `app/src/player/PlaybackEventIndex.ts`: sorted tick keys (stable radix sort for integer ticks, comparator fallback otherwise) plus original positions. Two lower-bound searches over `[start, end)`, then the K matches are restored to original order. The result is the same objects in the same order as the old filter.
  - `EventSource` caches the index in a `WeakMap` keyed by the MobX-cached `song.allEvents` array, so any edit, recording update or song replacement invalidates it automatically. There is no cursor state, so seek and loop need no reset.
  - `@signal-app/player` now exports `EventScheduler` (for tests).
- **Results** (Node, 100,930-event 17-track fixture, `SIGNAL_PERF=1 npx vitest run src/player/EventSource.perf.test.ts` from `app/`):

  | Metric | Before | After |
  |---|---|---|
  | Range lookup p50 / p95 / p99 | 8.3–10.2 / 13.5–16.2 / 19.5–23.0 ms | 0.5–0.6 / 1.7–2.4 / 2.5–3.5 µs |
  | `Player._onTimer` p50 / p99 (no-op synth output) | 9.8–16.6 / 14.5–41.8 ms | 0.10–0.15 / 0.27–0.93 ms |
  | Events read per lookup | 100,930 | about 10 plus at most 34 probes |
  | Index build cost / retained memory | none | 4–9 ms / 1.18 MB |

  Both players sent the identical 3,167 events.
- **Acceptance:**
  - Semantics, boundaries, invalidation, operation counts, rebuild/allocation: Met (mutation-tested).
  - Browser callback lateness while scrolling or autosaving: not measured.
- **Follow-ups:**
  - Recomputing `allEvents` after an edit (50–100 ms at 100k events) is now the dominant editing cost; per-track incremental conversion is the fix.
  - Make `song.measures` keepAlive.
  - `getCurrentStateEvents` is still O(N) on every seek.

### #633: Query visible events before copying and transforming

- **Diagnosis:** confirmed. The arrange view had no vertical row culling at all. A write-path audit found every Track write goes through OrderedArray, with no in-place event mutation.
- **Change:**
  - New `EventIntervalIndex`: start-sorted events plus a max-end segment tree. Overlap queries cost O((k+1) log n) and still find long notes that start before the viewport.
  - New `TrackEventIndex`: one lazy, kept-alive MobX computed per Track (a `WeakMap` keyed by the Track object), shared by piano roll, ghost tracks and arrange. It is invalidated only by that track's own writes and garbage-collected with the Track.
  - `EventView` takes a range query instead of a loader. That removes the full `toJS` and filter on every scroll, and fixes the #630 bug as a side effect.
  - The arrange view culls offscreen rows before building rectangles.
- **Results:** per update, p50 in µs, 100k notes (`SIGNAL_PERF=1 npx vitest run src/observer/visibleEventQueries.perf.test.ts` from `app/`):

  | Scenario | Before | Before + #630 only | After |
  |---|---|---|---|
  | Piano roll, 0 ghosts | 3,064 | 2,898 | 46 |
  | Piano roll, 15 ghosts | 73,041 | 52,218 | 384 |
  | Arrange (9 of 17 rows visible) | 75,403 | 58,127 | 144 |
  | Single 125k-event track | 56,767 | 39,506 | 39 |

  - Events copied per update (piano roll + 15 ghosts): 125,296 → 3,029.
  - GC in the arrange sweep: 908 collections / 5.5 s → 8 / 3.5 ms.
  - Edit vs scroll on one 100k track: index rebuild 6.1 ms vs scroll query 11 µs. The old loader paid 35.9 ms for either.
- **Acceptance:**
  - Correctness against the naive filter, long notes, stale/misassigned checks, instrumentation and disposal: Met.
  - Frame intervals and allocation bytes: Partial (Node only).
- **Watch:** the index copies core `isEventOverlapRange` inline as it was on main. Combined with #630's zero-duration change, the copy must be updated to match (see [Integration check](#integration-check)).

### #634: Reuse note derivations and selection sets

- **Diagnosis:** confirmed. Two more causes turned up: the unstable webgl-react `Transform` matrix, and drum mode not being subscribed.
- **Change:**
  - New `PianoNoteItemCache`: reuses note objects by id plus tick/duration/pitch/velocity/selection, and recomputes geometry only when position, transform or drum mode change.
  - `useNotes` memoizes the note filter and builds the selected-id `Set` only when the selection changes.
  - `Notes`, `NotesContent` and `NoteHitAreas` are memoized, with stable hit-area handlers.
  - New `StableTransform` replaces `<Transform>` in `PianoRollCanvas`.
- **Results:**
  - Render-work harness, 200 notes (`PERF_REPORT=1 npx vitest run src/components/PianoRoll/PianoRollCanvas/Notes.test.tsx`):

    | Scenario | Geometry calls | Hit-area renders | GL uploads |
    |---|---|---|---|
    | 10 parent re-renders (playback cursor) | 2,000 → 0 | 6,000 → 0 | 20 → 0 |
    | Select / select all / clear | 200 → 0 | 600 → 0 | 2 → 2 |
    | Edit 1 pitch | 200 → 1 | 600 → 3 | 2 → 2 |

  - Derivation benchmark at 10k visible notes and 5k selected: about 42–69 ms → 0.6–1.2 ms. Allocation per derivation at 10k notes: about 3,064 KB → 0–408 KB.
- **Acceptance:**
  - Reuse, Set membership, no stale geometry, identical gestures (behaviour tests pass on both main and the branch), CPU/allocation: Met.
  - Hover and browser profiling: Partial.
- **Follow-ups:**
  - In webgl-react: memoize `Transform`, and stop `GLNodeInternal` re-uploading buffers when only uniforms change (every pan or zoom re-uploads every buffer).
  - Use `StableTransform` in the other canvases.

### #635: Track edit revisions and skip unchanged autosaves

- **Diagnosis:** confirmed, plus the base64 autosave bug above. Undo/redo replaces the whole `Song` instead of mutating it.
- **Change:**
  - New core `Revision` type and `nextRevision()`.
  - `Track.revision` is stamped once per outermost mutator call through a private `mutateEvents()`; no-ops stamp nothing.
  - `Song.revision` is computed from song-level and track revisions. New `savedRevision` and `markSaved()`. `isSaved` is now computed but still assignable, so existing callers and undo snapshots keep working.
  - `AutoSaveService` tracks the persisted song instance and revision separately from manual save. A write only commits its revision after it succeeds, with retry and back-off, and a clear wins over a write in progress. It also does a final save on `pagehide` and when the tab becomes hidden. The storage format is unchanged.
- **Results** (Node/jsdom; `npx vitest bench --run src/entities/song/Song.bench.ts` in core, `npx vitest bench --run src/services/AutoSaveService.bench.ts` in app):

  | Measurement | Before | After |
  |---|---|---|
  | One note edit, 16×10k notes, mean | 18–25 ms | 0.05 ms |
  | GC events per 200 edits | about 191 | 0–2 |
  | 30 idle ticks, medium song | 30 writes, 2.1–4.0 s | 1 write, 0.10–0.16 s |
  | 30 idle ticks, large song (1.28 MB MIDI) | 0 writes, 30 failures, 46–59 s | 1 write, 1.9–2.8 s |

- **Acceptance:**
  - Dirty coverage (21 mutation types), one write per revision, manual-save semantics, failure retry, edits during a save, restore: Met.
  - Browser long tasks: Partial.
- **Revision API for other work:** `track.revision`, `song.revision`, `song.savedRevision`, `song.markSaved(rev?)`, `OrderedArray.mutationCount`. Cache keys must include the instance too, because undo/redo creates new Song and Track objects.

### #636: Batch ordered event mutations

- **Diagnosis:** confirmed with instrumentation. A 10k update batch did 10,000 `indexOf` calls and 20,000 splices. Piano-roll drags call `updateEvent` once per note, so the batch API alone doesn't fix drags.
- **Change:**
  - `OrderedArray` locates elements by binary search on (key, id) and handles −1 correctly.
  - Updates that keep their key replace the element in place (always with a new object).
  - New `updateMany/removeMany/addMany/createMany`: one locate pass, then changed regions are rebuilt by sorted merge and applied with one `spliceWithArray` each.
  - `Track.updateEvents/removeEvents/addEvents` use the batch methods and keep their sequential behaviour.
  - New `isNoopUpdate` replaces `isEqual({...a, ...b}, a)`.
- **Results** (50k-note track, scattered selection, p50; `SIGNAL_BENCH=1 npx vitest run src/entities/track/trackMutations.benchmark.test.ts` in core):

  | Operation | 1 event | 100 events | 10,000 events |
  |---|---|---|---|
  | Transpose | 0.16 → 0.03 ms | 10.2 → 0.6 ms | 3,286 → 37 ms |
  | Tick move | 0.12 → 0.06 ms | 10.3 → 2.0 ms | 3,272 → 70 ms |
  | Velocity | 0.14 → 0.02 ms | 12.5 → 0.4 ms | 3,602 → 38 ms |
  | Remove | 0.09 → 0.13 ms (noise) | 5.0 → 2.8 ms | 434 → 24 ms |
  | Paste | 0.33 → 0.37 ms (noise) | 2.6 → 1.8 ms | 747 → 47 ms |

  - Observable changes per 10k batch: 20,000 → 1.
  - Transient allocation is higher for medium and large batches (a snapshot plus rebuilt regions).
- **Acceptance:**
  - Sequential equivalence (seeded property tests), consistency, observability, instrumentation: Met.
  - Browser and manual drag/undo checks: Partial.
- **Follow-ups:**
  - Batch the piano-roll move gesture through `updateEvents`.
  - `duplicateEvents` and `removeRedundantEventsForEventIds` are still O(M·N).

### #637: Bound undo history (phase 1)

- **Diagnosis:** mostly confirmed. One correction: snapshots are not deep copies. The `pojo` serializer is the identity function, so event objects are shared, and each entry costs about 16 B per event (about 1.7 MiB at 104k events). It is still unbounded. Undo/redo time is dominated by `Song.deserialize` (60–90 ms at about 100k events).
- **Change:**
  - New `app/src/history/HistoryStack.ts`: an immutable bounded stack with one budget across undo and redo, `HISTORY_BUDGET = { maxEntries: 200, maxBytes: 128 MiB }`. Eviction is deterministic: oldest undo entries first, then the furthest redo entries.
  - New `estimateRetainedBytes`: estimates each entry's memory, accounting for shared event objects.
  - Gesture grouping fixes for create+drag, the sliders and control/tempo clicks, plus the restore bug fixes listed above.
- **Results** (Node, 104k-event fixture, 400 edits + 150 undo + 100 redo + 50 edits; `HISTORY_BENCH=1 npx vitest run src/history/history.bench.test.ts` from `app/`):

  | Metric | Before | After |
  |---|---|---|
  | Entries retained | 400 | 79 |
  | Retained heap (measured) | 649 MiB | 128 MiB |
  | Push p50 / p95 | 8.4 / 16.8 ms | 12.4 / 20.5 ms (sizing walks) |
  | Undo / redo | dominated by `Song.deserialize` | unchanged |

  On a 16k-event song: 115 → 58 MiB.
- **Acceptance:**
  - Budget, one entry per gesture, round-trips, redo branch, no retained songs, tests: Met.
  - Heap/latency comparison: Partial (Node only, no undo-latency gain).
  - **The incremental representation (issue step 4) is not implemented**, so the PR is "Part of #637".
- **Phase 2 design (in the agent's report):**
  - Per-step `SongPatch` (track order, added/removed tracks, per-track property and event changes), captured by diffing at commit, so the ~70 `pushHistory()` call sites stay unchanged.
  - Patches are applied in place to the live Song, which removes `Song.deserialize` from undo.
  - Full checkpoints every 50 steps or 32 MiB.
  - The saved marker becomes a #635 revision.
  - Rollout behind a flag, with property-based round-trip tests.
- **User-facing changes:** undo depth is capped at 200 steps, fewer on very large songs (79 in the dense benchmark). Clicking a control or tempo point no longer creates an undo step.

### #638: MP3 encoding in a worker with reusable PCM blocks

- **Diagnosis:** confirmed. Measured peak RSS for the old conversion was 152.0 MiB against 151.4 MiB calculated, so all the temporaries are resident at once. Silence was already silent (NaN stored as 0), but it divided by zero. Normalization also raises quiet songs to full scale; that behaviour was kept.
- **Change:**
  - New pure `mp3EncoderCore.ts`: scalar peak scan, two reused 1152-sample Int16 blocks, and an output buffer sized from the bitrate.
  - A worker protocol, plus `encodeMp3InWorker`, which transfers buffers, aborts by terminating the worker, and falls back to time-sliced main-thread encoding if the worker can't start.
  - `audioExportJob` with separate render/encode progress phases and a per-job AbortController.
  - 3 localization keys in all 6 languages. The fr/ja/zh/sk strings were machine-written and need native review.
  - `app/tsconfig.json` `module` changed to `esnext` (needed for `import.meta.url`).
- **Results:** MP3 output is **byte-identical** to the old encoder in all modes.

  | Metric | Before | After |
  |---|---|---|
  | Node: conversion temporaries (peak RSS) | 152.0 MiB | 0.3 MiB |
  | Node: longest main-thread block | 41.6 s | about 2 ms to start the job |
  | Node: elapsed | unchanged within noise | |
  | Browser (headless Chromium harness): long tasks | 28–34 s | 0 |
  | Browser: input delay p50 | 14–17 s | 0 ms |
  | Browser: max frame gap | 28–34 s | 23 ms |

  - Main chunk shrinks by about 265 kB raw, because lamejs moved to the worker and lazy chunks.
  - Benchmark: `node scripts/mp3-bench/run.mjs --seconds 300 --runs 3`.
- **Acceptance:**
  - Silence/normalization/channel order, main thread freed, cancellation: Met.
  - Decoded comparison: Partial; byte-identity is stronger, but there is no decoded comparison against the source waveform.
  - Repeated-export resource check: Partial (unit level only).
  - Full-app traces: Partial (not run).
  - Electron runtime: Partial (builds pass; not run).
- **Risks:**
  - Packaged Electron loads from `file://`. If a module worker won't start there, the time-sliced fallback runs instead.
  - lamejs is bundled twice (worker plus fallback chunk).
  - `scripts/mp3-bench/` is optional in the PR.

### #639: Minify production bundles

- **Diagnosis:** confirmed. `minify: false` came from the Vite migration with no recorded reason. The Electron config already minifies by default.
- **Change:** removed `minify: false` from `app/vite.config.mts` (Vite 7.3.1 default: esbuild 0.27.3). Kept public source maps and documented the policy in a comment.
- **Results** (same commit and machine):

  | Asset set | Raw | gzip-9 | Brotli-11 |
  |---|---|---|---|
  | Editor startup JS | 5,042 → 2,412 KiB | 1,091 → 762 KiB | 865 → 635 KiB |
  | All emitted JS | 5,527 → 2,858 KiB | 1,240 → 906 KiB | 992 → 758 KiB |
  | Service-worker precache | 5.65 → 2.91 MB | | |

  Browser (headless Edge, loopback, 20 runs, p50):

  | Metric | No throttle | 4× CPU throttle |
  |---|---|---|
  | Editor ready | 907 → 808 ms | 3,740 → 3,439 ms |
  | DOMContentLoaded | 547 → 459 ms | 1,931 → 1,664 ms |

- **Verified:**
  - Smoke test on both builds: boot, open MIDI, playback, WAV/MP3 export.
  - Worklet loads online and offline.
  - Service worker update to the minified build, and offline boot.
  - 8 minified positions plus one runtime stack frame map back to the correct source lines.
- **Acceptance:** all Met, except production smoke tests: Partial. The auth page needs Firebase config, which isn't available locally; it behaves the same in both builds.
- **Code-splitting candidates** (follow-ups, not implemented):
  - lamejs 166 KiB (resolved by #638)
  - firebaseui and its dependencies, about 230 KiB
  - Firestore, about 230 KiB
  - Sentry, about 128 KiB
  - CommonJS lodash 100 KiB (switch to `lodash-es`)
  - all-locale strings 73 KiB

---

## Overlaps and recommended merge order

Only four files are touched by more than one branch:

| File | Branches |
|---|---|
| `app/src/observer/EventView.ts` | #630, #631, #633 |
| `app/src/observer/EventView.test.ts` (new in all three) | #630, #631, #633 |
| `packages/core/src/data/OrdererdArray/OrderedArray.ts` | #635, #636 |
| `packages/core/src/entities/track/Track.ts` | #635, #636 |

The other six branches don't share files with anything, and should apply cleanly in any order.

Recommended upstream merge order. Each PR is opened against `main` now; later ones get rebased as earlier ones land.

1. **#639** minify: one config line, independent.
2. **#630** overlap bounds: small correctness baseline that #633 builds on.
3. **#631** stable snapshots: #634 relies on its identity contract.
4. **#633** visible-event queries: rebase onto #630 and #631 (`EventView.ts` conflict).
5. **#634** note memoization.
6. **#632** playback index.
7. **#635** edit revisions.
8. **#636** batch mutations: rebase onto #635 (`OrderedArray.ts`/`Track.ts` conflict).
9. **#637** undo history (phase 1): after #635, so the saved-state semantics are settled.
10. **#638** MP3 worker.

## Integration check

A separate agent applied all 10 patches, in the merge order above, to the worktree `perf-629-integration` (branch `629/perf-integration`, uncommitted). The goal was to show the fixes work together and to produce reference conflict resolutions. That tree is for reference only and is not meant for a PR.

**Apply log:**
- Clean: #639, #630, #634, #632, #635, #637, #638.
- Conflicted, as predicted: #631 and #633 (`EventView.ts` and `EventView.test.ts`), and #636 (`OrderedArray.ts` and `Track.ts`).

**Combined tree verification** (exact results):

| Check | Result |
|---|---|
| `npx vitest run` (packages/core) | 146 passed, 1 skipped (benchmark) |
| `npm test -w packages/player` | 3 passed |
| `npm test -w app` | **325 passed**, 7 skipped (environment-gated perf/bench and GC tests) |
| `npm run typecheck -w app` | pass |
| `npm run build -w app` | pass; MP3 worker chunk emitted and minified |
| `SIGNAL_PERF=1` perf tests (#632, #633) | pass |
| Biome on files changed during integration | clean. 1 error repo-wide: import order in `usePianoRoll.tsx`, identical on main |

**Browser smoke test** (I ran this against the combined tree's dev server):
- `/edit` boots.
- Notes can be drawn in the piano roll, and the title shows `*` (unsaved), which confirms #635's revisions drive dirty state.
- One undo removes a created-and-dragged note in a single step (#637), and redo restores it.
- The arrange view shows the track's notes (#633).
- Playback advances at tempo (#632).
- The MP3 worker module loads in dev and replies `ready` (#638).
- No console errors apart from Radix "`DialogContent` requires a `DialogTitle`" accessibility warnings, which are unrelated.
- **Not checked in the browser:** a full export download, large-file scrolling, and Electron.

### Conflict resolutions (reference copies in [`notes/integration/resolved/`](integration/resolved/))

**`EventView.ts`** combines three branches:
- From #633: the query-function design (`EventView<T>` takes `(range) => readonly T[]`, a frozen `EMPTY` before the range is set, and `setRange` as an action).
- From #631: `MobxExternalStore` for snapshot identity and lifecycle.
- New default comparer `sameItems`, which compares items with `===` instead of #631's `comparer.structural`. #633 returns stored event objects, and OrderedArray always replaces changed objects, so identity comparison is exact and costs O(visible).
- An optional `equals` parameter, plus a new `sameNoteSlices` comparer for arrange-view slices.
- #630's EventView change is superseded by #633. #630's core predicate change stays.

**Semantic fix needed when #630 and #633 combine** (no textual conflict):
- #633's `EventIntervalIndex` copied the old zero-duration rule. With #630's new `isEventOverlapRange`, 3 of #633's own tests fail, including its randomized comparison against the naive filter.
- Fix: only `duration > 0` counts as an interval; tree leaf `maxEnd = ends[i]`. A test was added.
- This belongs in whichever of #630/#633 is rebased second (#633 in the recommended order).

**`EventView.test.ts`:** merged into one file with 39 tests. #631's tests now use immutable items (in-place mutations became replacements). Leak checks now look at the per-track snapshot computed's observers, because #633's kept-alive snapshot subscribes to `track.events` by design. #631's `useEventView.test.tsx` had no textual conflict, but needed adapting to #633's API.

**`OrderedArray.ts`:** **don't accept git's automatic merge.** It put #635's counter inside #636's per-id loop, so it counted even when nothing changed. The resolution starts from #636's file and increments `mutationCount` once per real change, in four places:
- `add`
- `addMany` (2 or more elements)
- `removeMany` (only when at least one element was found)
- `applyUpdates` (both the in-place and the rebuild path, only when there are changes)

**`Track.ts`:** #636's batch bodies (`updateEvents`, `removeEvents`, `addEvents`) run inside #635's `mutateEvents()`, so each outermost batch stamps exactly one revision. That includes the case where some events are added and then it throws.

### Interaction tests added

Each test belongs with whichever PR of its group lands last:

| Test | Checks | Belongs with |
|---|---|---|
| `TrackEventIndex.test.ts`: "invalidated by every batch write path" | #633's index sees #636's in-place, `spliceWithArray`, `removeMany` and `createMany` writes; no-op batches keep the same snapshot | #633 / #636 |
| `EventSource.test.ts`: "reflects batched edits on the next read" | #632's index rebuilds after every #636 write path and matches the legacy filter | #632 / #636 |
| `Track.revisionBatch.test.ts` (7 tests) | one revision per batch, none for no-ops, mutation counts, `isSaved` | #635 / #636 |
| `useHistory.test.tsx`: "restores the revision-based saved state" | #637 undo/redo with #635's computed `isSaved` | #635 / #637 |
| `useNotes.eventView.test.tsx` | #634's cache with #633/#631 snapshots: only visible notes are derived, and the array identity survives edits outside the view | #631 / #633 / #634 |

### Rebase guidance

- **#631 after #630:** take #631's `EventView.ts` and filter with `isEventOverlapRange(range)`. Concatenate both test files, renaming #630's `TestEvent`. Reference files: [`notes/integration/EventView.630+631.ts`](integration/EventView.630+631.ts) and [`EventView.test.630+631.ts`](integration/EventView.test.630+631.ts).
- **#633 after #630:** apply the `EventIntervalIndex` point-event fix described above.
- **#633 after #631:** use the resolved `EventView.ts` and `EventView.test.ts`. Add `sameNoteSlices` in `useAllNotesEventView`. Adapt `useEventView.test.tsx`.
- **#636 after #635:** start from #636's `OrderedArray.ts` and add the counter at the four places listed above. Wrap the three batch methods in `mutateEvents()`. Ship `Track.revisionBatch.test.ts` with it.
- [`notes/integration/629-combined.patch`](integration/629-combined.patch) is the full combined diff against `632de968`.

### Remaining integration risks

- `sameItems` assumes event objects are never mutated in place. That was already required on main, because event arrays are `observable.shallow`.
- Two comments in #634 (`PianoNoteItemCache` and its tests) still say events are cloned by `toJS`. Behaviour is unaffected, but update them when #634 is rebased after #633.
- Intermediate states other than #630 + #631 (for example #633 on #630 without #631) were not tested on their own.

---

## Remaining work across the set

1. **Production-build browser measurements.** Every issue's acceptance criteria ask for frame or scheduler percentiles on a fixed device. The existing `scripts/perf` harness only takes one dev-server snapshot after 10 s, and needs scoped, repeated runs to serve as a regression gate.
2. **Manual UI passes:**
   - piano-roll/arrange scroll, drag, resize and zoom (#630, #633, #634)
   - large-selection drag with undo (#636, #637)
   - export cancel (#638)
   - Electron export (#638)
3. **#637 phase 2:** incremental or patch-based history.
4. **Follow-ups listed above:**
   - Sentry DSN
   - incremental `allEvents`
   - batching the piano-roll drag gesture
   - webgl-react `Transform`/`GLNodeInternal`
   - service-worker precache gaps
   - code splitting
   - `markSaved` in async saves
   - translation review for #638

## Commit, push and open the PRs

Run each block from the listed worktree. PR bodies are in [`notes/pr-bodies/`](pr-bodies/); each includes the `Fixes`/`Part of` line and the Claude Code attribution. The worktrees use `core.autocrlf=true`; LF/CRLF warnings on `git add` are harmless.

Open the PRs in the merge order above if you want reviewers to see the smallest diffs first. Each PR is independent against `main`, but #633 will need a rebase after #630/#631 land, and #636 after #635.

### #630: Fix note overlap bounds so offscreen notes are excluded from EventView

Worktree: `C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a2db43d60e5965a1e` · branch `630/note-overlap-bounds`

```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a2db43d60e5965a1e" add app/src/helpers/filterEvents.test.ts app/src/observer/EventView.ts packages/core/src/helpers/filterEvents.ts app/src/observer/EventView.test.ts
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a2db43d60e5965a1e" commit -m "Fix note overlap bounds so offscreen notes are excluded from EventView" -m "Fixes #630" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a2db43d60e5965a1e" push -u samfork 630/note-overlap-bounds
```
```bash
gh pr create --repo ryohey/signal --base main --head SamEdwards-1:630/note-overlap-bounds --title "Fix note overlap bounds so offscreen notes are excluded from EventView" --body-file "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/signal-629-subissues-01f2e9/notes/pr-bodies/630.md"
```

### #631: Cache external-store snapshots before subscription

Worktree: `C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a46e3995b2306a874` · branch `631/stable-store-snapshots`

```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a46e3995b2306a874" add app/src/hooks/useDisposable.ts app/src/hooks/useMobxSelector.ts app/src/observer/EventView.ts app/src/hooks/useEventView.test.tsx app/src/hooks/useMobxSelector.test.tsx app/src/observer/EventView.test.ts app/src/observer/MobxExternalStore.test.ts app/src/observer/MobxExternalStore.ts
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a46e3995b2306a874" commit -m "Cache external-store snapshots before subscription" -m "Fixes #631" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a46e3995b2306a874" push -u samfork 631/stable-store-snapshots
```
```bash
gh pr create --repo ryohey/signal --base main --head SamEdwards-1:631/stable-store-snapshots --title "Cache external-store snapshots before subscription" --body-file "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/signal-629-subissues-01f2e9/notes/pr-bodies/631.md"
```

### #632: Index playback events by tick instead of scanning the whole song

Worktree: `C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a2638677161bd4fa8` · branch `632/playback-tick-index`

```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a2638677161bd4fa8" add app/src/player/EventSource.ts packages/player/src/index.ts app/src/player/EventSource.perf.test.ts app/src/player/EventSource.test.ts app/src/player/PlaybackEventIndex.test.ts app/src/player/PlaybackEventIndex.ts app/src/player/playbackTestFixtures.ts
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a2638677161bd4fa8" commit -m "Index playback events by tick instead of scanning the whole song" -m "Fixes #632" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a2638677161bd4fa8" push -u samfork 632/playback-tick-index
```
```bash
gh pr create --repo ryohey/signal --base main --head SamEdwards-1:632/playback-tick-index --title "Index playback events by tick instead of scanning the whole song" --body-file "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/signal-629-subissues-01f2e9/notes/pr-bodies/632.md"
```

### #633: Query visible events through per-track interval indexes

Worktree: `C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-abb2141e4a1373f80` · branch `633/visible-event-queries`

```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-abb2141e4a1373f80" add app/src/hooks/useAllNotesEventView.tsx app/src/hooks/useArrangeNotes.ts app/src/hooks/useEventView.tsx app/src/hooks/useGhostNotes.tsx app/src/observer/EventView.ts app/src/hooks/useArrangeNotes.test.tsx app/src/observer/EventIntervalIndex.test.ts app/src/observer/EventIntervalIndex.ts app/src/observer/EventView.test.ts app/src/observer/TrackEventIndex.test.ts app/src/observer/TrackEventIndex.ts app/src/observer/visibleEventQueries.perf.test.ts
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-abb2141e4a1373f80" commit -m "Query visible events through per-track interval indexes" -m "Fixes #633" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-abb2141e4a1373f80" push -u samfork 633/visible-event-queries
```
```bash
gh pr create --repo ryohey/signal --base main --head SamEdwards-1:633/visible-event-queries --title "Query visible events through per-track interval indexes" --body-file "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/signal-629-subissues-01f2e9/notes/pr-bodies/633.md"
```

### #634: Memoize note derivations and selection membership

Worktree: `C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-acd1fd86329d60763` · branch `634/memoize-note-derivations`

```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-acd1fd86329d60763" add app/src/components/PianoRoll/PianoRollCanvas/Notes.tsx app/src/components/PianoRoll/PianoRollCanvas/PianoRollCanvas.tsx app/src/hooks/useNotes.tsx app/src/components/GLNodes/StableTransform.test.tsx app/src/components/GLNodes/StableTransform.tsx app/src/components/PianoRoll/PianoRollCanvas/Notes.test.tsx app/src/helpers/PianoNoteItemCache.test.ts app/src/helpers/PianoNoteItemCache.ts app/src/hooks/useNotes.bench.ts app/src/hooks/useNotes.test.tsx
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-acd1fd86329d60763" commit -m "Memoize note derivations and selection membership" -m "Fixes #634" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-acd1fd86329d60763" push -u samfork 634/memoize-note-derivations
```
```bash
gh pr create --repo ryohey/signal --base main --head SamEdwards-1:634/memoize-note-derivations --title "Memoize note derivations and selection membership" --body-file "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/signal-629-subissues-01f2e9/notes/pr-bodies/634.md"
```

### #635: Track edit revisions and skip unchanged autosaves

Worktree: `C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a1a87f9a5071e317e` · branch `635/edit-revisions-autosave`

```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a1a87f9a5071e317e" add app/src/helpers/base64.ts app/src/services/AutoSaveService.ts packages/core/src/data/OrdererdArray/OrderedArray.ts packages/core/src/entities/index.ts packages/core/src/entities/song/Song.ts packages/core/src/entities/track/Track.ts app/src/helpers/base64.test.ts app/src/services/AutoSaveService.bench.ts app/src/services/AutoSaveService.test.ts packages/core/src/entities/revision/ packages/core/src/entities/song/Song.bench.ts packages/core/src/entities/song/SongRevision.test.ts
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a1a87f9a5071e317e" commit -m "Track edit revisions and skip unchanged autosaves" -m "Fixes #635" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a1a87f9a5071e317e" push -u samfork 635/edit-revisions-autosave
```
```bash
gh pr create --repo ryohey/signal --base main --head SamEdwards-1:635/edit-revisions-autosave --title "Track edit revisions and skip unchanged autosaves" --body-file "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/signal-629-subissues-01f2e9/notes/pr-bodies/635.md"
```

### #636: Batch ordered event mutations for large selections

Worktree: `C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a23410d98251653a7` · branch `636/batch-ordered-mutations`

```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a23410d98251653a7" add packages/core/src/data/OrdererdArray/OrderedArray.ts packages/core/src/entities/track/Track.ts packages/core/src/entities/track/TrackEvents.ts packages/core/src/data/OrdererdArray/OrderedArray.batch.test.ts packages/core/src/entities/track/Track.batch.test.ts packages/core/src/entities/track/isNoopUpdate.test.ts packages/core/src/entities/track/isNoopUpdate.ts packages/core/src/entities/track/trackMutations.benchmark.test.ts
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a23410d98251653a7" commit -m "Batch ordered event mutations for large selections" -m "Fixes #636" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a23410d98251653a7" push -u samfork 636/batch-ordered-mutations
```
```bash
gh pr create --repo ryohey/signal --base main --head SamEdwards-1:636/batch-ordered-mutations --title "Batch ordered event mutations for large selections" --body-file "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/signal-629-subissues-01f2e9/notes/pr-bodies/636.md"
```

### #637: Bound undo/redo history with a retention budget and one entry per gesture

Worktree: `C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a54e7d5dd7e1b4bbc` · branch `637/bounded-undo-history`

```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a54e7d5dd7e1b4bbc" add app/src/components/ControlPane/Graph/MouseHandler/useDragSelectionGesture.ts app/src/components/PianoRoll/InstrumentMark.tsx app/src/components/PianoRoll/MouseHandler/gestures/useCreateNoteGesture.ts app/src/components/PianoRoll/MouseHandler/gestures/useDragNoteEdgeGesture.ts app/src/components/PianoRoll/MouseHandler/gestures/useMoveDraggableGesture.ts app/src/components/TempoGraph/MouseHandler/useDragSelectionGesture.ts app/src/components/TrackList/TrackDialog.tsx app/src/hooks/useHistory.tsx app/src/hooks/useInstrumentBrowser.ts app/src/hooks/usePanSlider.test.tsx app/src/hooks/usePanSlider.tsx app/src/hooks/usePianoRoll.tsx app/src/hooks/useVolumeSlider.tsx app/src/components/ControlPane/Graph/MouseHandler/useDragSelectionGesture.test.ts app/src/components/PianoRoll/MouseHandler/gestures/historyGrouping.test.ts app/src/components/TempoGraph/MouseHandler/useDragSelectionGesture.test.ts app/src/history/ app/src/hooks/useHistory.test.tsx app/src/hooks/useSliderHistory.test.ts app/src/hooks/useSliderHistory.ts
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a54e7d5dd7e1b4bbc" commit -m "Bound undo/redo history with a retention budget and one entry per gesture" -m "Part of #637" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a54e7d5dd7e1b4bbc" push -u samfork 637/bounded-undo-history
```
```bash
gh pr create --repo ryohey/signal --base main --head SamEdwards-1:637/bounded-undo-history --title "Bound undo/redo history with a retention budget and one entry per gesture" --body-file "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/signal-629-subissues-01f2e9/notes/pr-bodies/637.md"
```

### #638: Encode MP3 in a worker with reusable PCM blocks

Worktree: `C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-aefb867eb794c536a` · branch `638/mp3-worker-encoding`

```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-aefb867eb794c536a" add app/src/components/ExportDialog/ExportProgressDialog.tsx app/src/helpers/encodeAudio.ts app/src/hooks/useExport.tsx app/src/localize/localization.ts app/tsconfig.json app/src/helpers/abort.ts app/src/helpers/audioExportJob.test.ts app/src/helpers/audioExportJob.ts app/src/helpers/mp3/ packages/player/src/renderAudio.test.ts scripts/mp3-bench/
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-aefb867eb794c536a" commit -m "Encode MP3 in a worker with reusable PCM blocks" -m "Fixes #638" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-aefb867eb794c536a" push -u samfork 638/mp3-worker-encoding
```
```bash
gh pr create --repo ryohey/signal --base main --head SamEdwards-1:638/mp3-worker-encoding --title "Encode MP3 in a worker with reusable PCM blocks" --body-file "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/signal-629-subissues-01f2e9/notes/pr-bodies/638.md"
```

### #639: Enable production minification for the web build

Worktree: `C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a2bc59de7817ee12e` · branch `639/minify-production-bundle`

```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a2bc59de7817ee12e" add app/vite.config.mts
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a2bc59de7817ee12e" commit -m "Enable production minification for the web build" -m "Fixes #639" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
```bash
git -C "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/agent-a2bc59de7817ee12e" push -u samfork 639/minify-production-bundle
```
```bash
gh pr create --repo ryohey/signal --base main --head SamEdwards-1:639/minify-production-bundle --title "Enable production minification for the web build" --body-file "C:/Users/sedwa/code/signal_ryohey/.claude/worktrees/signal-629-subissues-01f2e9/notes/pr-bodies/639.md"
```

