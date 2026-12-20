import { Song } from "@signal-app/core"
import { renderAudio } from "@signal-app/player"
import { useDialog, useToast } from "dialog-hooks"
import { atom, useAtomValue, useSetAtom, useStore } from "jotai"
import { isAbortError } from "../helpers/abort"
import { type ExportPhase, runAudioExportJob } from "../helpers/audioExportJob"
import { downloadBlob } from "../helpers/Downloader"
import { encodeMp3, encodeWAV } from "../helpers/encodeAudio"
import { useLocalization } from "../localize/useLocalization"
import { useSong } from "./useSong"
import { useStores } from "./useStores"

export function useExport() {
  return {
    get openExportProgressDialog() {
      return useAtomValue(openExportProgressDialogAtom)
    },
    get progress() {
      return useAtomValue(progressAtom)
    },
    get phase() {
      return useAtomValue(phaseAtom)
    },
    get exportSong() {
      return useExportSong()
    },
    setOpenExportProgressDialog: useSetAtom(openExportProgressDialogAtom),
    cancelExport: useSetAtom(cancelExportAtom),
  }
}

// atoms
const openExportProgressDialogAtom = atom<boolean>(false)
const progressAtom = atom<number>(0)
const phaseAtom = atom<ExportPhase>("rendering")
// One controller per export job, so cancelling (or starting) a job can never
// affect a different one.
const exportAbortControllerAtom = atom<AbortController | null>(null)

// actions
const cancelExportAtom = atom(null, (get) => {
  get(exportAbortControllerAtom)?.abort()
})

const waitForAnimationFrame = () =>
  new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))

const useExportSong = () => {
  const { synth } = useStores()
  const { updateEndOfSong, getSong, timebase } = useSong()
  const localized = useLocalization()
  const dialog = useDialog()
  const toast = useToast()
  const setOpenDialog = useSetAtom(openExportProgressDialogAtom)
  const setProgress = useSetAtom(progressAtom)
  const setPhase = useSetAtom(phaseAtom)
  const store = useStore()

  return async (format: "WAV" | "MP3") => {
    updateEndOfSong()

    if (!canExport(getSong())) {
      await dialog.show({
        title: localized["export"],
        message: localized["export-error-too-short"],
        actions: [{ title: "OK", key: "ok" }],
      })
      return
    }

    const soundFontData = synth.loadedSoundFont?.data
    if (soundFontData === undefined) {
      return
    }

    const sampleRate = 44100
    const encoder = getEncoder(format)

    // A new export supersedes any job still in flight.
    store.get(exportAbortControllerAtom)?.abort()
    const controller = new AbortController()
    store.set(exportAbortControllerAtom, controller)

    setPhase("rendering")
    setProgress(0)
    setOpenDialog(true)

    try {
      const audioData = await runAudioExportJob({
        signal: controller.signal,
        // OfflineAudioContext rendering cannot be interrupted: after cancel
        // renderAudio stops reporting progress, but rendering runs to the end
        // and then rejects with an AbortError (nothing is encoded or saved).
        render: ({ signal, onProgress }) =>
          renderAudio(
            soundFontData,
            getSong().allEvents as any,
            timebase,
            sampleRate,
            {
              cancel: () => signal.aborted,
              waitForEventLoop: waitForAnimationFrame,
              onProgress: (numFrames, totalFrames) =>
                onProgress(numFrames / totalFrames),
            },
          ),
        encode: (audioBuffer, context) => encoder.encode(audioBuffer, context),
        onPhase: setPhase,
        onProgress: setProgress,
      })

      const blob = new Blob([audioData], { type: encoder.mimeType })
      setOpenDialog(false)
      downloadBlob(blob, "song." + encoder.ext)
    } catch (e) {
      if (isAbortError(e) || controller.signal.aborted) {
        // Cancelled by the user or superseded by a newer export: no download,
        // and the dialog belongs to whoever cancelled.
        return
      }
      console.error(e)
      setOpenDialog(false)
      toast.error(localized["export-failed"])
    } finally {
      if (store.get(exportAbortControllerAtom) === controller) {
        store.set(exportAbortControllerAtom, null)
      }
    }
  }
}

const canExport = (song: Song) => song.allEvents.some((e) => e.tick >= 120)

const getEncoder = (format: "WAV" | "MP3") => {
  switch (format) {
    case "WAV":
      return {
        // WAV encoding is unchanged and still runs on the main thread.
        encode: (audioBuffer: AudioBuffer, _context: unknown) =>
          encodeWAV(audioBuffer),
        ext: "wav",
        mimeType: "audio/wav",
      }
    case "MP3":
      return {
        encode: encodeMp3,
        ext: "mp3",
        mimeType: "audio/mp3",
      }
  }
}
