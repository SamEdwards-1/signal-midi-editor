import { Song } from "@signal-app/core"
import { atom, useAtomValue, useSetAtom } from "jotai"
import { useAtomCallback } from "jotai/utils"
import { useCallback } from "react"
import { estimateRetainedBytes } from "../history/estimateRetainedBytes"
import {
  emptyHistoryStack,
  HistoryBudget,
  HistoryOptions,
  HistoryStack,
  pushHistoryEntry,
  redoHistoryEntry,
  undoHistoryEntry,
} from "../history/HistoryStack"
import { HISTORY_BUDGET } from "../history/historyBudget"
import { useArrangeView } from "./useArrangeView"
import { useControlPane } from "./useControlPane"
import { usePianoRoll } from "./usePianoRoll"
import { useSong } from "./useSong"
import { useStores } from "./useStores"

type SerializedRootStore = ReturnType<ReturnType<typeof useSerializeState>>

export interface HistoryStats {
  undoCount: number
  redoCount: number
  /** Estimated bytes retained by undo + redo entries. */
  bytes: number
  /** Entries dropped by the retention budget since the last clear. */
  evicted: number
}

export function useHistory() {
  return {
    get hasUndo() {
      return useAtomValue(hasUndoAtom)
    },
    get hasRedo() {
      return useAtomValue(hasRedoAtom)
    },
    get stats() {
      return useAtomValue(historyStatsAtom)
    },
    get pushHistory() {
      return usePushHistory()
    },
    get undo() {
      return useUndo()
    },
    get redo() {
      return useRedo()
    },
    clear: useSetAtom(clearHistoryAtom),
  }
}

function useSerializeState() {
  const { songStore } = useStores()
  const { serializeState: serializePianoRoll } = usePianoRoll()
  const { serializeState: serializeControlPane } = useControlPane()
  const { serializeState: serializeArrangeView } = useArrangeView()

  return useCallback(
    () => ({
      song: songStore.serialize(),
      pianoRollStore: serializePianoRoll(),
      controlStore: serializeControlPane(),
      arrangeViewStore: serializeArrangeView(),
    }),
    [songStore, serializePianoRoll, serializeControlPane, serializeArrangeView],
  )
}

function useRestoreState() {
  const { getSong, setSong } = useSong()
  const { restoreState: restorePianoRoll } = usePianoRoll()
  const { restoreState: restoreControlPane } = useControlPane()
  const { restoreState: restoreArrangeView } = useArrangeView()

  return useCallback(
    (serializedState: SerializedRootStore) => {
      const song = Song.deserialize(serializedState.song)
      keepDocumentBinding(song, getSong())
      setSong(song)
      restorePianoRoll(serializedState.pianoRollStore)
      restoreControlPane(serializedState.controlStore)
      restoreArrangeView(serializedState.arrangeViewStore)
    },
    [
      getSong,
      setSong,
      restorePianoRoll,
      restoreControlPane,
      restoreArrangeView,
    ],
  )
}

/**
 * Undo/redo swap in a new Song built from a snapshot. The snapshot only holds
 * edit content, so carry over where the document lives (file handle, cloud
 * ids); otherwise "Save" would lose its target after an undo.
 */
function keepDocumentBinding(song: Song, previous: Song) {
  song.fileHandle = previous.fileHandle
  song.cloudSongId = previous.cloudSongId
  song.cloudSongDataId = previous.cloudSongDataId
}

function usePushHistory() {
  const serializeState = useSerializeState()

  return useAtomCallback(
    useCallback(
      (_get, set) => {
        set(pushHistoryAtom, serializeState())
      },
      [serializeState],
    ),
  )
}

function useUndo() {
  const serializeState = useSerializeState()
  const restoreState = useRestoreState()

  return useAtomCallback(
    useCallback(
      (get, set) => {
        if (get(historyAtom).undo.length === 0) {
          return
        }
        const state = set(undoAtom, serializeState())
        if (state) {
          restoreState(state)
        }
      },
      [restoreState, serializeState],
    ),
  )
}

function useRedo() {
  const serializeState = useSerializeState()
  const restoreState = useRestoreState()

  return useAtomCallback(
    useCallback(
      (get, set) => {
        if (get(historyAtom).redo.length === 0) {
          return
        }
        const state = set(redoAtom, serializeState())
        if (state) {
          restoreState(state)
        }
      },
      [serializeState, restoreState],
    ),
  )
}

// atoms

/**
 * Retention budget for undo + redo. Defaults to {@link HISTORY_BUDGET};
 * exported so it can be tuned (e.g. in tests) without code changes.
 */
export const historyBudgetAtom = atom<HistoryBudget>(HISTORY_BUDGET)

const historyAtom = atom<HistoryStack<SerializedRootStore>>(
  emptyHistoryStack<SerializedRootStore>(),
)

const historyOptionsAtom = atom<HistoryOptions<SerializedRootStore>>((get) => ({
  budget: get(historyBudgetAtom),
  sizer: estimateRetainedBytes,
}))

// derived atoms
const hasUndoAtom = atom((get) => get(historyAtom).undo.length > 0)
const hasRedoAtom = atom((get) => get(historyAtom).redo.length > 0)
const historyStatsAtom = atom<HistoryStats>((get) => {
  const { undo, redo, bytes, evicted } = get(historyAtom)
  return { undoCount: undo.length, redoCount: redo.length, bytes, evicted }
})

// actions
const pushHistoryAtom = atom(null, (get, set, state: SerializedRootStore) => {
  set(
    historyAtom,
    pushHistoryEntry(get(historyAtom), state, get(historyOptionsAtom)),
  )
})
const undoAtom = atom(null, (get, set, currentState: SerializedRootStore) => {
  const { stack, state } = undoHistoryEntry(
    get(historyAtom),
    currentState,
    get(historyOptionsAtom),
  )
  set(historyAtom, stack)
  return state
})
const redoAtom = atom(null, (get, set, currentState: SerializedRootStore) => {
  const { stack, state } = redoHistoryEntry(
    get(historyAtom),
    currentState,
    get(historyOptionsAtom),
  )
  set(historyAtom, stack)
  return state
})
const clearHistoryAtom = atom(null, (_get, set) => {
  set(historyAtom, emptyHistoryStack<SerializedRootStore>())
})
