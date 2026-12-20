// Deterministic stereo PCM fixtures for MP3 tests and the benchmark.

/** mulberry32: small deterministic PRNG so fixtures are reproducible. */
export const createRandom = (seed: number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface StereoSignal {
  left: Float32Array
  right: Float32Array
  sampleRate: number
}

export const silence = (frames: number, sampleRate = 44100): StereoSignal => ({
  left: new Float32Array(frames),
  right: new Float32Array(frames),
  sampleRate,
})

/**
 * Different tones per channel (440 Hz left, 660 Hz right) plus a little
 * noise, scaled so the peak is close to `amplitude`.
 */
export const tones = (
  frames: number,
  amplitude: number,
  sampleRate = 44100,
  seed = 1,
): StereoSignal => {
  const random = createRandom(seed)
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate
    left[i] =
      amplitude *
      (0.9 * Math.sin(2 * Math.PI * 440 * t) + 0.1 * (random() * 2 - 1))
    right[i] =
      amplitude *
      (0.9 * Math.sin(2 * Math.PI * 660 * t) + 0.1 * (random() * 2 - 1))
  }
  return { left, right, sampleRate }
}

export const toAudioBufferLike = (signal: StereoSignal) => ({
  numberOfChannels: 2,
  sampleRate: signal.sampleRate,
  length: signal.left.length,
  getChannelData: (channel: number) =>
    channel === 0 ? signal.left : signal.right,
})
