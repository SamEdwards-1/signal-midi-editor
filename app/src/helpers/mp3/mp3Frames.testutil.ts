// Minimal MPEG audio frame-header walker for tests: validates that a byte
// stream is a contiguous sequence of Layer III frames and reports its sample
// rate, bitrates, channel mode and duration. It does not decode audio.

const BITRATES_MPEG1_L3 = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
]
const BITRATES_MPEG2_L3 = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
]
const SAMPLE_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000], // MPEG-1
  2: [22050, 24000, 16000], // MPEG-2
  0: [11025, 12000, 8000], // MPEG-2.5
}

export interface Mp3StreamInfo {
  frames: number
  sampleRate: number
  samplesPerFrame: number
  bitratesKbps: number[]
  /** 0 stereo, 1 joint stereo, 2 dual channel, 3 mono */
  channelModes: number[]
  durationSeconds: number
}

export function parseMp3Frames(bytes: Uint8Array): Mp3StreamInfo {
  let offset = 0
  let frames = 0
  let sampleRate = 0
  let samplesPerFrame = 0
  const bitrates = new Set<number>()
  const channelModes = new Set<number>()

  while (offset < bytes.length) {
    if (offset + 4 > bytes.length) {
      throw new Error(`Truncated frame header at byte ${offset}`)
    }
    const b1 = bytes[offset]
    const b2 = bytes[offset + 1]
    const b3 = bytes[offset + 2]
    const b4 = bytes[offset + 3]
    if (b1 !== 0xff || (b2 & 0xe0) !== 0xe0) {
      throw new Error(`Missing frame sync at byte ${offset}`)
    }
    const version = (b2 >> 3) & 3
    const layer = (b2 >> 1) & 3
    if (layer !== 1 || SAMPLE_RATES[version] === undefined) {
      throw new Error(`Unexpected version/layer at byte ${offset}`)
    }
    const kbps = (version === 3 ? BITRATES_MPEG1_L3 : BITRATES_MPEG2_L3)[
      b3 >> 4
    ]
    const rate = SAMPLE_RATES[version][(b3 >> 2) & 3]
    if (!kbps || !rate) {
      throw new Error(`Invalid bitrate/sample rate at byte ${offset}`)
    }
    const padding = (b3 >> 1) & 1
    const spf = version === 3 ? 1152 : 576
    if (frames === 0) {
      sampleRate = rate
      samplesPerFrame = spf
    } else if (rate !== sampleRate) {
      throw new Error(`Sample rate changed at byte ${offset}`)
    }
    bitrates.add(kbps)
    channelModes.add(b4 >> 6)
    const frameLength = Math.floor(((spf / 8) * kbps * 1000) / rate) + padding
    offset += frameLength
    frames++
  }
  if (offset !== bytes.length) {
    throw new Error(
      `Last frame overruns the stream (${offset} > ${bytes.length})`,
    )
  }
  return {
    frames,
    sampleRate,
    samplesPerFrame,
    bitratesKbps: [...bitrates],
    channelModes: [...channelModes],
    durationSeconds: sampleRate ? (frames * samplesPerFrame) / sampleRate : 0,
  }
}
