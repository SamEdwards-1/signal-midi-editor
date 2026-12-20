import { panMidiEvent } from "@signal-app/core"
import { useCallback } from "react"
import { useHistory } from "./useHistory"
import { useMobxSelector } from "./useMobxSelector"
import { usePianoRoll } from "./usePianoRoll"
import { usePlayer } from "./usePlayer"
import { useSliderHistory } from "./useSliderHistory"
import { useTrack } from "./useTrack"

const PAN_CENTER = 64

export function usePanSlider() {
  const { selectedTrack, selectedTrackId: trackId } = usePianoRoll()
  const { position, sendEvent } = usePlayer()
  const { pushHistory } = useHistory()
  const { setPan, channel } = useTrack(trackId)
  const { recordChange, onPointerDown, onPointerUp } =
    useSliderHistory(pushHistory)

  const currentPan = useMobxSelector(
    () => selectedTrack?.getPan(position),
    [selectedTrack, position],
  )

  const setTrackPan = useCallback(
    (pan: number) => {
      recordChange()

      setPan(pan, position)

      if (channel !== undefined) {
        sendEvent(panMidiEvent(0, channel, pan))
      }
    },
    [recordChange, setPan, position, sendEvent, channel],
  )

  return {
    value: currentPan ?? PAN_CENTER,
    setValue: setTrackPan,
    defaultValue: PAN_CENTER,
    onPointerDown,
    onPointerUp,
  }
}
