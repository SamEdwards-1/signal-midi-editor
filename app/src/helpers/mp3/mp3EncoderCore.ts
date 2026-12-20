import { Mp3Encoder } from "@breezystack/lamejs"

/**
 * Pure MP3 encoding logic shared by the MP3 encoder worker and the
 * main-thread fallback. It has no DOM or Worker dependencies so it can be
 * unit-tested (and benchmarked) in Node.
 *
 * Memory model for one job:
 *   input PCM (the two Float32 channels, owned by the caller)
 *   + two reusable Int16 conversion blocks of `blockSize` samples each
 *   + LAME's internal state
 *   + one output buffer sized from the bitrate (grown only if the estimate
 *     is exceeded)
 */

/**
 * Samples per channel handed to LAME per call. One MPEG-1 Layer III frame and
 * a multiple of 576, which keeps LAME from buffering partial frames.
 */
export const MP3_BLOCK_SIZE = 1152
export const MP3_DEFAULT_KBPS = 128

/**
 * Normalization policy (unchanged from the original implementation): every
 * sample is divided by the peak absolute amplitude across both channels and
 * multiplied by 32767.5, then truncated toward zero by the Int16Array store.
 * Quiet songs are therefore raised to full scale and clipping-level songs are
 * lowered to full scale.
 */
const INT16_SCALE = 32767.5

/** Minimal surface of `Mp3Encoder` used here (lamejs returns Int8Array). */
export interface Mp3EncoderLike {
  encodeBuffer(left: Int16Array, right?: Int16Array): ArrayBufferView
  flush(): ArrayBufferView
}

export type CreateMp3Encoder = (
  channels: number,
  sampleRate: number,
  kbps: number,
) => Mp3EncoderLike

export interface Mp3EncodeParams {
  sampleRate: number
  /** Number of channels passed to LAME. Defaults to 2. */
  channels?: number
  /** Constant bitrate in kbps. Defaults to 128. */
  kbps?: number
  /** Samples per channel per encoder call. Defaults to 1152. */
  blockSize?: number
  /**
   * Precomputed `findPeakAmplitude(left, right)`, for callers that scan in
   * time slices. Computed in the constructor when omitted.
   */
  peak?: number
  /** Injected for tests; defaults to lamejs' Mp3Encoder. */
  createEncoder?: CreateMp3Encoder
}

const defaultCreateEncoder: CreateMp3Encoder = (channels, sampleRate, kbps) =>
  new Mp3Encoder(channels, sampleRate, kbps)

/**
 * Peak absolute amplitude across both channels, computed with a scalar scan
 * (no temporary arrays). NaN samples are ignored, matching the previous
 * `lodash.max(channel.map(Math.abs))` behaviour. Returns 0 for silence or
 * empty input.
 */
export function findPeakAmplitude(
  left: Float32Array,
  right: Float32Array,
): number {
  let peak = 0
  for (let i = 0; i < left.length; i++) {
    const v = Math.abs(left[i])
    if (v > peak) peak = v
  }
  for (let i = 0; i < right.length; i++) {
    const v = Math.abs(right[i])
    if (v > peak) peak = v
  }
  return peak
}

/**
 * Converts `length` samples of `src` starting at `start` into `out[0..length)`
 * using the normalization policy above. A zero peak (silence) is handled
 * explicitly by writing zeros instead of dividing by zero; the previous
 * implementation produced NaN there, which Int16Array also stored as 0, so
 * the output is identical.
 */
export function convertBlockToInt16(
  src: Float32Array,
  start: number,
  length: number,
  peak: number,
  out: Int16Array,
): void {
  if (peak === 0) {
    out.fill(0, 0, length)
    return
  }
  for (let j = 0; j < length; j++) {
    // Keep the exact expression `(x / peak) * 32767.5` (rather than a
    // precomputed reciprocal) so the output stays byte-identical.
    out[j] = (src[start + j] / peak) * INT16_SCALE
  }
}

/**
 * Upper-bound estimate of the encoded size: a CBR stream carries
 * `kbps * 125` bytes per second, plus slack for LAME's delay/flush frames.
 */
export function estimateMp3ByteLength(
  frames: number,
  sampleRate: number,
  kbps: number,
): number {
  if (frames <= 0 || sampleRate <= 0) return 16 * 1024
  return Math.ceil((frames / sampleRate) * kbps * 125) + 16 * 1024
}

/** Append-only byte buffer that avoids keeping one array per encoded chunk. */
export class ByteAccumulator {
  private buffer: Uint8Array<ArrayBuffer>
  private length = 0

  constructor(initialCapacity: number) {
    this.buffer = new Uint8Array(Math.max(1024, Math.ceil(initialCapacity)))
  }

  get byteLength(): number {
    return this.length
  }

  get capacity(): number {
    return this.buffer.length
  }

  append(chunk: ArrayBufferView): void {
    const size = chunk.byteLength
    if (size === 0) {
      return
    }
    const required = this.length + size
    if (required > this.buffer.length) {
      const grown = new Uint8Array(Math.max(required, this.buffer.length * 2))
      grown.set(this.buffer.subarray(0, this.length))
      this.buffer = grown
    }
    this.buffer.set(
      new Uint8Array(chunk.buffer, chunk.byteOffset, size),
      this.length,
    )
    this.length = required
  }

  /** A view of the written bytes (no copy). */
  bytes(): Uint8Array<ArrayBuffer> {
    return this.buffer.subarray(0, this.length)
  }
}

const EMPTY_CHANNEL = new Float32Array(0)

/**
 * Incremental MP3 encode of a stereo Float32 signal. The caller drives it with
 * `encodeBlocks()` so it can run to completion in a worker or in time slices
 * on the main thread.
 */
export class Mp3EncodeJob {
  readonly totalFrames: number
  readonly totalBlocks: number
  readonly blockSize: number
  readonly peak: number

  private left: Float32Array
  private right: Float32Array
  private readonly leftBlock: Int16Array
  private readonly rightBlock: Int16Array
  private readonly encoder: Mp3EncoderLike
  private readonly output: ByteAccumulator
  private nextFrame = 0
  private finished = false

  constructor(
    left: Float32Array,
    right: Float32Array,
    params: Mp3EncodeParams,
  ) {
    if (left.length !== right.length) {
      throw new RangeError(
        `Channel lengths differ (left ${left.length}, right ${right.length})`,
      )
    }
    const blockSize = params.blockSize ?? MP3_BLOCK_SIZE
    if (!Number.isInteger(blockSize) || blockSize <= 0) {
      throw new RangeError(`Invalid block size: ${blockSize}`)
    }
    const kbps = params.kbps ?? MP3_DEFAULT_KBPS
    const channels = params.channels ?? 2

    this.left = left
    this.right = right
    this.blockSize = blockSize
    this.totalFrames = left.length
    this.totalBlocks = Math.ceil(left.length / blockSize)
    this.peak = params.peak ?? findPeakAmplitude(left, right)
    this.leftBlock = new Int16Array(blockSize)
    this.rightBlock = new Int16Array(blockSize)
    this.encoder = (params.createEncoder ?? defaultCreateEncoder)(
      channels,
      params.sampleRate,
      kbps,
    )
    this.output = new ByteAccumulator(
      estimateMp3ByteLength(left.length, params.sampleRate, kbps),
    )
  }

  get encodedFrames(): number {
    return this.nextFrame
  }

  get done(): boolean {
    return this.nextFrame >= this.totalFrames
  }

  /** Bytes currently reserved for encoded output. */
  get outputCapacity(): number {
    return this.output.capacity
  }

  /**
   * Converts and encodes up to `maxBlocks` blocks. Returns true once every
   * input frame has been handed to the encoder. The final block may be
   * shorter than `blockSize`; both channels always use the same frame range.
   */
  encodeBlocks(maxBlocks: number): boolean {
    if (this.finished) {
      throw new Error("Mp3EncodeJob has already finished")
    }
    const blockSize = this.blockSize
    const leftBlock = this.leftBlock
    const rightBlock = this.rightBlock
    for (let b = 0; b < maxBlocks && this.nextFrame < this.totalFrames; b++) {
      const start = this.nextFrame
      const length = Math.min(blockSize, this.totalFrames - start)
      convertBlockToInt16(this.left, start, length, this.peak, leftBlock)
      convertBlockToInt16(this.right, start, length, this.peak, rightBlock)
      // LAME copies its input, so the blocks can be reused on the next call.
      const encoded =
        length === blockSize
          ? this.encoder.encodeBuffer(leftBlock, rightBlock)
          : this.encoder.encodeBuffer(
              leftBlock.subarray(0, length),
              rightBlock.subarray(0, length),
            )
      this.output.append(encoded)
      this.nextFrame = start + length
    }
    return this.done
  }

  /**
   * Flushes the encoder and returns the MP3 bytes. The returned view may sit
   * in a slightly larger ArrayBuffer (see `estimateMp3ByteLength`). Input
   * references are dropped so the PCM can be garbage collected.
   */
  finish(): Uint8Array<ArrayBuffer> {
    if (this.finished) {
      throw new Error("Mp3EncodeJob has already finished")
    }
    if (!this.done) {
      throw new Error(
        "Mp3EncodeJob.finish() called before all blocks were encoded",
      )
    }
    this.output.append(this.encoder.flush())
    this.finished = true
    this.left = EMPTY_CHANNEL
    this.right = EMPTY_CHANNEL
    return this.output.bytes()
  }
}

/**
 * Synchronously encodes a whole signal. `onProgress` is called at most ~100
 * times, plus once at the end.
 */
export function encodeMp3(
  left: Float32Array,
  right: Float32Array,
  params: Mp3EncodeParams,
  onProgress?: (encodedFrames: number, totalFrames: number) => void,
): Uint8Array<ArrayBuffer> {
  const job = new Mp3EncodeJob(left, right, params)
  const blocksPerStep = Math.max(1, Math.ceil(job.totalBlocks / 100))
  while (!job.encodeBlocks(blocksPerStep)) {
    onProgress?.(job.encodedFrames, job.totalFrames)
  }
  const result = job.finish()
  onProgress?.(job.totalFrames, job.totalFrames)
  return result
}
