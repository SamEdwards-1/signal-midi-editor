import { GLFallback, HitArea } from "@ryohey/webgl-react"
import React, { FC, useCallback, useLayoutEffect, useMemo, useRef } from "react"
import { useNoteColor } from "../../../hooks/useNoteColor"
import { PianoNoteItem, useNotes } from "../../../hooks/useNotes"
import { usePianoRoll } from "../../../hooks/usePianoRoll"
import { useSettings } from "../../../hooks/useSettings"
import { useTrack } from "../../../hooks/useTrack"
import { useAddNoteToSelectionGesture } from "../MouseHandler/gestures/useAddNoteToSelectionGesture"
import {
  useDragNoteCenterGesture,
  useDragNoteLeftGesture,
  useDragNoteRightGesture,
} from "../MouseHandler/gestures/useDragNoteEdgeGesture"
import { useRemoveNoteFromSelectionGesture } from "../MouseHandler/gestures/useRemoveNoteFromSelectionGesture"
import { LegacyNotes } from "./lagacy/LegacyNotes"
import { NoteCircles } from "./NoteCircles"
import { NoteLabels } from "./NoteLabels"
import { NoteRectangles } from "./NoteRectangles"

export interface NotesProps {
  zIndex: number
}

// Memoized: every input comes from subscribed hooks, so re-renders of the
// canvas (e.g. on every cursor move during playback) can skip this subtree.
export const Notes: FC<NotesProps> = React.memo((props) => {
  const { mouseMode } = usePianoRoll()
  const notes = useNotes()

  return (
    <>
      <NotesContent notes={notes} {...props} />
      {mouseMode === "pencil" && (
        <NoteHitAreas notes={notes} zIndex={props.zIndex} />
      )}
    </>
  )
})

interface NotesContentProps extends NotesProps {
  notes: PianoNoteItem[]
}

export const NotesContent: FC<NotesContentProps> = React.memo((props) => {
  return <GLFallback component={_Notes} fallback={LegacyNotes} {...props} />
})

const _Notes: FC<NotesContentProps> = ({ zIndex, notes }) => {
  const { selectedTrackId } = usePianoRoll()
  const { isRhythmTrack } = useTrack(selectedTrackId)
  const { borderColor, inactiveColor, activeColor, selectedColor } =
    useNoteColor()
  const { showNoteLabels } = useSettings()

  return (
    <>
      {isRhythmTrack && (
        <NoteCircles
          strokeColor={borderColor}
          rects={notes}
          inactiveColor={inactiveColor}
          activeColor={activeColor}
          selectedColor={selectedColor}
          zIndex={zIndex}
        />
      )}
      {!isRhythmTrack && (
        <>
          <NoteRectangles
            strokeColor={borderColor}
            inactiveColor={inactiveColor}
            activeColor={activeColor}
            selectedColor={selectedColor}
            rects={notes}
            zIndex={zIndex + 0.1}
          />
          {showNoteLabels && <NoteLabels rects={notes} zIndex={zIndex + 0.2} />}
        </>
      )}
    </>
  )
}

const NoteHitAreas: FC<NotesContentProps> = React.memo(({ zIndex, notes }) => {
  const { selectedNoteIds, selectedTrackId } = usePianoRoll()
  const { removeEvent } = useTrack(selectedTrackId)
  const dragNoteCenterGesture = useDragNoteCenterGesture()
  const dragNoteLeftGesture = useDragNoteLeftGesture()
  const dragNoteRightGesture = useDragNoteRightGesture()
  const removeNoteFromSelectionGesture = useRemoveNoteFromSelectionGesture()
  const addNoteToSelectionGesture = useAddNoteToSelectionGesture()

  // The handlers read the latest committed values through a ref so that their
  // identity is stable: a selection change or a new gesture object must not
  // re-render (and re-register) the hit areas of every visible note.
  const latest = useRef({
    selectedNoteIds,
    removeEvent,
    dragNoteCenterGesture,
    dragNoteLeftGesture,
    dragNoteRightGesture,
    removeNoteFromSelectionGesture,
    addNoteToSelectionGesture,
  })
  useLayoutEffect(() => {
    latest.current = {
      selectedNoteIds,
      removeEvent,
      dragNoteCenterGesture,
      dragNoteLeftGesture,
      dragNoteRightGesture,
      removeNoteFromSelectionGesture,
      addNoteToSelectionGesture,
    }
  })

  const onMouseDown = useCallback(
    (e: MouseEvent, noteId: number, position: MousePositionType) => {
      e.stopPropagation()
      const {
        selectedNoteIds,
        removeEvent,
        dragNoteCenterGesture,
        dragNoteLeftGesture,
        dragNoteRightGesture,
        removeNoteFromSelectionGesture,
        addNoteToSelectionGesture,
      } = latest.current
      const isSelected = selectedNoteIds.includes(noteId)

      switch (e.button) {
        case 0: {
          if (e.shiftKey) {
            if (isSelected) {
              removeNoteFromSelectionGesture.onMouseDown(e, noteId)
            } else {
              addNoteToSelectionGesture.onMouseDown(e, noteId)
            }
          } else {
            switch (position) {
              case "center":
                return dragNoteCenterGesture.onMouseDown(e, noteId)
              case "left":
                return dragNoteLeftGesture.onMouseDown(e, noteId)
              case "right":
                return dragNoteRightGesture.onMouseDown(e, noteId)
            }
          }
          break
        }
        case 2:
          removeEvent(noteId)
          break
        default:
          return null
      }
    },
    [],
  )

  const onMouseMove = useCallback((e: MouseEvent, noteId: number) => {
    // Right click to remove note while dragging
    if (e.buttons === 2) {
      e.stopPropagation()
      latest.current.removeEvent(noteId)
    }
  }, [])

  return (
    <>
      {notes.map((note) => (
        <NoteHitArea
          key={note.id}
          id={note.id}
          x={note.x}
          y={note.y}
          width={note.width}
          height={note.height}
          zIndex={zIndex}
          onMouseDown={onMouseDown}
          onMouseMove={onMouseMove}
        />
      ))}
    </>
  )
})

interface NoteHitAreaProps {
  id: number
  x: number
  y: number
  width: number
  height: number
  zIndex: number
  onMouseDown: (
    e: MouseEvent,
    noteId: number,
    position: MousePositionType,
  ) => void
  onMouseMove: (e: MouseEvent, noteId: number) => void
}

// Only depends on the note's ID and geometry, so selection or velocity
// changes don't re-render it.
const NoteHitArea = React.memo(
  ({
    id,
    x,
    y,
    width,
    height,
    zIndex,
    onMouseDown,
    onMouseMove,
  }: NoteHitAreaProps) => {
    const edgeSize = Math.min(width / 3, 8)
    const leftEdgeBounds = useMemo(
      () => ({
        x,
        y,
        width: edgeSize,
        height,
      }),
      [x, y, height, edgeSize],
    )
    const rightEdgeBounds = useMemo(
      () => ({
        x: x + width - edgeSize,
        y,
        width: edgeSize,
        height,
      }),
      [x, y, width, height, edgeSize],
    )
    const centerBounds = useMemo(
      () => ({
        x: x + edgeSize,
        y,
        width: width - edgeSize * 2,
        height,
      }),
      [x, y, width, height, edgeSize],
    )
    const onMouseDownLeft = useCallback(
      (e: MouseEvent) => onMouseDown(e, id, "left"),
      [onMouseDown, id],
    )
    const onMouseDownCenter = useCallback(
      (e: MouseEvent) => onMouseDown(e, id, "center"),
      [onMouseDown, id],
    )
    const onMouseDownRight = useCallback(
      (e: MouseEvent) => onMouseDown(e, id, "right"),
      [onMouseDown, id],
    )
    const onMouseMoveAll = useCallback(
      (e: MouseEvent) => onMouseMove(e, id),
      [onMouseMove, id],
    )
    return (
      <>
        {/* left edge */}
        <HitArea
          key={id + "-left"}
          bounds={leftEdgeBounds}
          cursor="w-resize"
          zIndex={zIndex}
          onMouseDown={onMouseDownLeft}
          onMouseMove={onMouseMoveAll}
        />
        {/* center */}
        <HitArea
          key={id + "-center"}
          bounds={centerBounds}
          cursor="move"
          zIndex={zIndex}
          onMouseDown={onMouseDownCenter}
          onMouseMove={onMouseMoveAll}
        />
        {/* right edge */}
        <HitArea
          key={id + "-right"}
          bounds={rightEdgeBounds}
          cursor="e-resize"
          zIndex={zIndex}
          onMouseDown={onMouseDownRight}
          onMouseMove={onMouseMoveAll}
        />
      </>
    )
  },
)

type MousePositionType = "left" | "center" | "right"
