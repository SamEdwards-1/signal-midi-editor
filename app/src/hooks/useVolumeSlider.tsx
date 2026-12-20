import { volumeMidiEvent } from "@signal-app/core"
import { useCallback } from "react"
import { useHistory } from "./useHistory"
import { useMobxSelector } from "./useMobxSelector"
import { usePianoRoll } from "./usePianoRoll"
import { usePlayer } from "./usePlayer"
import { useSliderHistory } from "./useSliderHistory"
import { useTrack } from "./useTrack"

const DEFAULT_VOLUME = 100

export function useVolumeSlider() {
  const { selectedTrack, selectedTrackId: trackId } = usePianoRoll()
  const { position, sendEvent } = usePlayer()
  const { pushHistory } = useHistory()
  const { setVolume, channel } = useTrack(trackId)
  const { recordChange, onPointerDown, onPointerUp } =
    useSliderHistory(pushHistory)

  const currentVolume = useMobxSelector(
    () => selectedTrack?.getVolume(position),
    [selectedTrack, position],
  )

  const setTrackVolume = useCallback(
    (volume: number) => {
      recordChange()

      setVolume(volume, position)

      if (channel !== undefined) {
        sendEvent(volumeMidiEvent(0, channel, volume))
      }
    },
    [recordChange, setVolume, position, sendEvent, channel],
  )

  return {
    value: currentVolume ?? DEFAULT_VOLUME,
    setValue: setTrackVolume,
    onPointerDown,
    onPointerUp,
  }
}
