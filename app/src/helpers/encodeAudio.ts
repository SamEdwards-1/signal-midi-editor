import { encode } from "wav-encoder"
import {
  type EncodeMp3Options,
  encodeMp3InWorker,
} from "./mp3/encodeMp3InWorker"

/**
 * Encodes a rendered AudioBuffer to MP3 off the main thread.
 *
 * The AudioBuffer's channel data is transferred to the worker, so the
 * AudioBuffer must not be used after calling this (export renders a fresh
 * buffer per job; WAV export does not go through here).
 */
export const encodeMp3 = (
  audioBuffer: AudioBuffer,
  options: Pick<EncodeMp3Options, "signal" | "onProgress"> = {},
): Promise<Uint8Array<ArrayBuffer>> => {
  const stereo = audioBuffer.numberOfChannels > 1
  const left = audioBuffer.getChannelData(0)
  const right = stereo ? audioBuffer.getChannelData(1) : left
  return encodeMp3InWorker(
    {
      left,
      right,
      sampleRate: audioBuffer.sampleRate,
      channels: stereo ? 2 : 1,
    },
    { ...options, transfer: true },
  )
}

export const encodeWAV = async (
  audioBuffer: AudioBuffer,
): Promise<Uint8Array<ArrayBuffer>> => {
  const arrayBuffer = await encode({
    sampleRate: audioBuffer.sampleRate,
    channelData: [audioBuffer.getChannelData(0), audioBuffer.getChannelData(1)],
  })
  return new Uint8Array(arrayBuffer)
}
