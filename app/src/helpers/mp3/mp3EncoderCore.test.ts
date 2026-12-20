// @vitest-environment node
import { describe, expect, it } from "vitest"
import {
  legacyConvertToInt16,
  legacyEncodeMp3,
} from "./legacyEncodeMp3.testutil"
import {
  ByteAccumulator,
  convertBlockToInt16,
  encodeMp3,
  findPeakAmplitude,
  MP3_BLOCK_SIZE,
  Mp3EncodeJob,
  type Mp3EncoderLike,
} from "./mp3EncoderCore"
import { parseMp3Frames } from "./mp3Frames.testutil"
import {
  type StereoSignal,
  silence,
  toAudioBufferLike,
  tones,
} from "./mp3TestSignals.testutil"

/** Records a copy of every block LAME would receive. */
const createRecordingEncoder = () => {
  const calls: { left: Int16Array; right: Int16Array }[] = []
  const inputs: { left: Int16Array; right?: Int16Array }[] = []
  let flushes = 0
  let counter = 0
  const encoder: Mp3EncoderLike = {
    encodeBuffer(left, right) {
      inputs.push({ left, right })
      calls.push({ left: left.slice(), right: (right ?? left).slice() })
      // Int8Array output (like lamejs), including negative bytes.
      return new Int8Array([counter++ % 128, -1 - (counter % 100)])
    },
    flush() {
      flushes++
      return new Int8Array([-128, 127])
    },
  }
  return { encoder, calls, inputs, flushes: () => flushes }
}

const concat = (arrays: Int16Array[]) => {
  const total = arrays.reduce((sum, a) => sum + a.length, 0)
  const out = new Int16Array(total)
  let offset = 0
  for (const a of arrays) {
    out.set(a, offset)
    offset += a.length
  }
  return out
}

const encodeNew = (signal: StereoSignal) =>
  encodeMp3(signal.left, signal.right, { sampleRate: signal.sampleRate })

const encodeLegacy = (signal: StereoSignal) =>
  legacyEncodeMp3(toAudioBufferLike(signal))

describe("findPeakAmplitude", () => {
  it("returns the largest absolute sample across both channels", () => {
    const left = new Float32Array([0.1, -0.3, 0.2])
    const right = new Float32Array([0.05, 0.25, -0.75])
    expect(findPeakAmplitude(left, right)).toBeCloseTo(0.75, 6)
    expect(findPeakAmplitude(right, left)).toBeCloseTo(0.75, 6)
  })

  it("returns 0 for silence and empty input", () => {
    expect(findPeakAmplitude(new Float32Array(10), new Float32Array(10))).toBe(
      0,
    )
    expect(findPeakAmplitude(new Float32Array(0), new Float32Array(0))).toBe(0)
  })

  it("ignores NaN samples like the previous lodash.max implementation", () => {
    const left = new Float32Array([Number.NaN, 0.5])
    const right = new Float32Array([-0.25, Number.NaN])
    expect(findPeakAmplitude(left, right)).toBe(0.5)
    expect(legacyConvertToInt16(left, right).peak).toBe(0.5)
  })

  it("matches the legacy map(abs)+max result", () => {
    for (const amplitude of [0.01, 0.7, 1, 3.5]) {
      const signal = tones(5000, amplitude)
      expect(findPeakAmplitude(signal.left, signal.right)).toBe(
        legacyConvertToInt16(signal.left, signal.right).peak,
      )
    }
  })
})

describe("convertBlockToInt16", () => {
  it("writes zeros for a zero peak instead of dividing by zero", () => {
    const out = new Int16Array(8).fill(1234)
    convertBlockToInt16(new Float32Array(8), 0, 8, 0, out)
    expect(Array.from(out)).toEqual(new Array(8).fill(0))
  })

  it("raises normal-level input to full scale", () => {
    const src = new Float32Array([0.25, -0.25, 0.125, 0, -0.0625])
    const out = new Int16Array(5)
    convertBlockToInt16(src, 0, 5, findPeakAmplitude(src, src), out)
    expect(Array.from(out)).toEqual([32767, -32767, 16383, 0, -8191])
  })

  it("lowers clipping-level input to full scale without wrapping", () => {
    const src = new Float32Array([2, -2, 1, -1, 1.999])
    const out = new Int16Array(5)
    convertBlockToInt16(src, 0, 5, findPeakAmplitude(src, src), out)
    expect(Array.from(out)).toEqual([32767, -32767, 16383, -16383, 32751])
  })

  it("matches the legacy whole-channel conversion block by block", () => {
    for (const signal of [
      silence(3000),
      tones(3 * MP3_BLOCK_SIZE + 77, 0.4),
      tones(2 * MP3_BLOCK_SIZE + 5, 1.8, 44100, 7),
    ]) {
      const expected = legacyConvertToInt16(signal.left, signal.right)
      const recorder = createRecordingEncoder()
      const job = new Mp3EncodeJob(signal.left, signal.right, {
        sampleRate: 44100,
        createEncoder: () => recorder.encoder,
      })
      job.encodeBlocks(Number.POSITIVE_INFINITY)
      job.finish()
      expect(concat(recorder.calls.map((c) => c.left))).toEqual(expected.left)
      expect(concat(recorder.calls.map((c) => c.right))).toEqual(expected.right)
    }
  })
})

describe("Mp3EncodeJob", () => {
  it("keeps stereo channel order", () => {
    const frames = 2 * MP3_BLOCK_SIZE + 10
    const left = new Float32Array(frames).fill(0.5)
    const right = new Float32Array(frames).fill(-0.25)
    const recorder = createRecordingEncoder()
    const job = new Mp3EncodeJob(left, right, {
      sampleRate: 44100,
      createEncoder: () => recorder.encoder,
    })
    job.encodeBlocks(10)
    job.finish()
    for (const call of recorder.calls) {
      expect(call.left.every((v) => v === 32767)).toBe(true)
      expect(call.right.every((v) => v === -16383)).toBe(true)
    }
  })

  it("encodes the final partial block with aligned channel lengths", () => {
    const frames = 3 * MP3_BLOCK_SIZE + 100
    const signal = tones(frames, 0.6)
    const recorder = createRecordingEncoder()
    const job = new Mp3EncodeJob(signal.left, signal.right, {
      sampleRate: 44100,
      createEncoder: () => recorder.encoder,
    })
    expect(job.totalBlocks).toBe(4)
    expect(job.encodeBlocks(3)).toBe(false)
    expect(job.encodedFrames).toBe(3 * MP3_BLOCK_SIZE)
    expect(job.encodeBlocks(3)).toBe(true)
    job.finish()
    expect(recorder.calls.map((c) => c.left.length)).toEqual([
      1152, 1152, 1152, 100,
    ])
    expect(recorder.calls.map((c) => c.right.length)).toEqual([
      1152, 1152, 1152, 100,
    ])
    expect(recorder.flushes()).toBe(1)
  })

  it("does not emit an empty trailing block for exact multiples", () => {
    const signal = tones(2 * MP3_BLOCK_SIZE, 0.6)
    const recorder = createRecordingEncoder()
    const job = new Mp3EncodeJob(signal.left, signal.right, {
      sampleRate: 44100,
      createEncoder: () => recorder.encoder,
    })
    job.encodeBlocks(100)
    job.finish()
    expect(recorder.calls.map((c) => c.left.length)).toEqual([1152, 1152])
  })

  it("handles empty input by only flushing", () => {
    const recorder = createRecordingEncoder()
    const job = new Mp3EncodeJob(new Float32Array(0), new Float32Array(0), {
      sampleRate: 44100,
      createEncoder: () => recorder.encoder,
    })
    expect(job.encodeBlocks(1)).toBe(true)
    expect(Array.from(job.finish())).toEqual([128, 127])
    expect(recorder.calls).toHaveLength(0)
  })

  it("reuses the same two Int16 conversion buffers for every block", () => {
    const signal = tones(4 * MP3_BLOCK_SIZE + 1, 0.5)
    const recorder = createRecordingEncoder()
    const job = new Mp3EncodeJob(signal.left, signal.right, {
      sampleRate: 44100,
      createEncoder: () => recorder.encoder,
    })
    job.encodeBlocks(100)
    job.finish()
    const leftBuffers = new Set(recorder.inputs.map((i) => i.left.buffer))
    const rightBuffers = new Set(recorder.inputs.map((i) => i.right?.buffer))
    expect(leftBuffers.size).toBe(1)
    expect(rightBuffers.size).toBe(1)
    expect([...leftBuffers][0]?.byteLength).toBe(MP3_BLOCK_SIZE * 2)
  })

  it("concatenates encoder output in order, preserving byte values", () => {
    const signal = tones(2 * MP3_BLOCK_SIZE + 3, 0.5)
    const recorder = createRecordingEncoder()
    const job = new Mp3EncodeJob(signal.left, signal.right, {
      sampleRate: 44100,
      createEncoder: () => recorder.encoder,
    })
    job.encodeBlocks(100)
    // chunks: [0,-2], [1,-3], [2,-4] then flush [-128,127] as unsigned bytes
    expect(Array.from(job.finish())).toEqual([0, 254, 1, 253, 2, 252, 128, 127])
  })

  it("uses a precomputed peak when given one", () => {
    const signal = tones(3000, 0.5)
    const params = {
      sampleRate: 44100,
      createEncoder: () => createRecordingEncoder().encoder,
    }
    const computed = new Mp3EncodeJob(signal.left, signal.right, params)
    const given = new Mp3EncodeJob(signal.left, signal.right, {
      ...params,
      peak: computed.peak,
    })
    expect(given.peak).toBe(computed.peak)
    expect(
      new Mp3EncodeJob(signal.left, signal.right, { ...params, peak: 2 }).peak,
    ).toBe(2)
  })

  it("rejects mismatched channel lengths and double finish", () => {
    expect(
      () =>
        new Mp3EncodeJob(new Float32Array(3), new Float32Array(4), {
          sampleRate: 44100,
        }),
    ).toThrow(RangeError)
    const job = new Mp3EncodeJob(new Float32Array(3), new Float32Array(3), {
      sampleRate: 44100,
      createEncoder: () => createRecordingEncoder().encoder,
    })
    expect(() => job.finish()).toThrow()
    job.encodeBlocks(1)
    job.finish()
    expect(() => job.finish()).toThrow()
  })
})

describe("ByteAccumulator", () => {
  it("grows when the size estimate is exceeded", () => {
    const acc = new ByteAccumulator(0)
    const chunk = new Uint8Array(700).fill(7)
    acc.append(chunk)
    acc.append(chunk)
    acc.append(new Uint8Array(0))
    expect(acc.byteLength).toBe(1400)
    expect(acc.capacity).toBeGreaterThanOrEqual(1400)
    expect(acc.bytes().every((v) => v === 7)).toBe(true)
  })
})

describe("encodeMp3 progress", () => {
  it("reports monotonic progress ending at the total", () => {
    const signal = tones(500 * MP3_BLOCK_SIZE + 9, 0.5)
    const progress: number[] = []
    encodeMp3(
      signal.left,
      signal.right,
      {
        sampleRate: 44100,
        createEncoder: () => createRecordingEncoder().encoder,
      },
      (done, total) => {
        expect(total).toBe(signal.left.length)
        progress.push(done)
      },
    )
    expect(progress.length).toBeGreaterThan(10)
    expect(progress.length).toBeLessThanOrEqual(102)
    expect(progress).toEqual([...progress].sort((a, b) => a - b))
    expect(progress[progress.length - 1]).toBe(signal.left.length)
  })
})

// Real LAME encodes are CPU-bound; allow for slow or busy CI machines.
describe(
  "MP3 output equivalence with the previous implementation",
  {
    timeout: 60_000,
  },
  () => {
    const cases: [string, StereoSignal][] = [
      ["silence (1 s, partial block)", silence(44100)],
      ["shorter than one block", tones(500, 0.5)],
      ["exact block multiple", tones(40 * MP3_BLOCK_SIZE, 0.5)],
      ["normal level (3 s, partial block)", tones(3 * 44100 + 17, 0.3)],
      ["clipping level (2 s)", tones(2 * 44100 + 1, 1.8, 44100, 3)],
      ["48 kHz", tones(48000 + 123, 0.5, 48000, 4)],
      ["long song (20 s)", tones(20 * 44100 + 555, 0.8, 44100, 5)],
    ]

    it.each(cases)("is byte-identical: %s", async (_name, signal) => {
      const expected = await encodeLegacy(signal)
      const actual = encodeNew(signal)
      expect(actual.byteLength).toBe(expected.byteLength)
      expect(Buffer.from(actual).equals(Buffer.from(expected))).toBe(true)
    })

    it.each(
      cases,
    )("has the expected stream format and duration: %s", (_name, signal) => {
      const info = parseMp3Frames(encodeNew(signal))
      const inputSeconds = signal.left.length / signal.sampleRate
      const frameSeconds = info.samplesPerFrame / info.sampleRate
      expect(info.sampleRate).toBe(signal.sampleRate)
      expect(info.bitratesKbps).toEqual([128])
      expect(info.channelModes).not.toContain(3) // not mono
      // LAME adds encoder delay/padding: at most a few frames longer.
      expect(info.durationSeconds).toBeGreaterThanOrEqual(inputSeconds)
      expect(info.durationSeconds).toBeLessThanOrEqual(
        inputSeconds + 3 * frameSeconds,
      )
    })

    it("keeps channels independent (swapping inputs changes the output)", () => {
      const signal = tones(44100, 0.5)
      const swapped = { ...signal, left: signal.right, right: signal.left }
      expect(
        Buffer.from(encodeNew(signal)).equals(Buffer.from(encodeNew(swapped))),
      ).toBe(false)
    })
  },
)
