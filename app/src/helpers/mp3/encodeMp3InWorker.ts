import { createAbortError as createAbortErrorWithMessage } from "../abort"
// Type-only: the encoder (and lamejs) is loaded lazily by the fallback and
// bundled separately into the worker, so it stays out of the main chunk.
import type { Mp3EncodeParams } from "./mp3EncoderCore"
import type { Mp3EncodeRequest, Mp3WorkerResponse } from "./mp3WorkerProtocol"

export interface Mp3EncodeInput {
  left: Float32Array
  right: Float32Array
  sampleRate: number
  channels?: number
  kbps?: number
}

/** The subset of `Worker` used here, so tests can supply a fake. */
export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void
  addEventListener(type: string, listener: EventListener): void
  removeEventListener(type: string, listener: EventListener): void
  terminate(): void
}

export interface EncodeMp3Options {
  signal?: AbortSignal
  /** Encoding progress in [0, 1]. */
  onProgress?: (fraction: number) => void
  /**
   * Transfer the channel ArrayBuffers to the worker instead of copying them.
   * The caller's arrays are detached afterwards, so only enable this when the
   * PCM is not needed again (falls back to copying if transfer is refused).
   */
  transfer?: boolean
  /** Injected for tests. Defaults to the bundled MP3 encoder worker. */
  createWorker?: () => WorkerLike
  /** Time budget per main-thread slice when the worker is unavailable. */
  fallbackSliceMs?: number
}

const createAbortError = () =>
  createAbortErrorWithMessage("MP3 encoding cancelled")

const throwIfAborted = (signal: AbortSignal | undefined) => {
  if (signal?.aborted) {
    throw createAbortError()
  }
}

const createMp3Worker = (): WorkerLike =>
  new Worker(new URL("./mp3Encoder.worker.ts", import.meta.url), {
    type: "module",
    name: "mp3-encoder",
  })

const WORKER_UNAVAILABLE = Symbol("WORKER_UNAVAILABLE")

/**
 * Encodes stereo PCM to MP3 in a dedicated worker.
 *
 * - Progress is reported through `onProgress` (at most ~100 updates).
 * - Aborting `signal` terminates the worker immediately and rejects with an
 *   AbortError; the worker is also terminated on success and on failure.
 * - If the worker cannot be started (constructor throws or the script fails
 *   to load before it reports `ready`), the same encoder runs on the main
 *   thread in short time slices. The PCM is only sent after `ready`, so a
 *   failed worker never detaches the caller's buffers.
 */
export async function encodeMp3InWorker(
  input: Mp3EncodeInput,
  options: EncodeMp3Options = {},
): Promise<Uint8Array<ArrayBuffer>> {
  throwIfAborted(options.signal)

  let worker: WorkerLike
  try {
    worker = (options.createWorker ?? createMp3Worker)()
  } catch (e) {
    console.warn("MP3 worker unavailable, encoding on the main thread", e)
    return encodeMp3OnMainThread(input, options)
  }

  const result = await runWorkerJob(worker, input, options)
  if (result === WORKER_UNAVAILABLE) {
    console.warn("MP3 worker failed to start, encoding on the main thread")
    return encodeMp3OnMainThread(input, options)
  }
  return result
}

const transferList = (
  input: Mp3EncodeInput,
  enabled: boolean | undefined,
): ArrayBuffer[] => {
  if (!enabled) {
    return []
  }
  const buffers = new Set<ArrayBuffer>()
  for (const channel of [input.left, input.right]) {
    if (channel.buffer instanceof ArrayBuffer) {
      buffers.add(channel.buffer)
    }
  }
  return [...buffers]
}

function runWorkerJob(
  worker: WorkerLike,
  input: Mp3EncodeInput,
  options: EncodeMp3Options,
): Promise<Uint8Array<ArrayBuffer> | typeof WORKER_UNAVAILABLE> {
  const { signal, onProgress } = options

  return new Promise((resolve, reject) => {
    let started = false
    let settled = false

    const settle = (fn: () => void) => {
      if (settled) {
        return
      }
      settled = true
      worker.removeEventListener("message", onMessage as EventListener)
      worker.removeEventListener("error", onError)
      worker.removeEventListener("messageerror", onMessageError)
      signal?.removeEventListener("abort", onAbort)
      worker.terminate()
      fn()
    }

    const onAbort = () => settle(() => reject(createAbortError()))

    const onError = (event: Event) => {
      // Handled here; don't also report it as an uncaught worker error.
      event.preventDefault?.()
      if (!started) {
        settle(() => resolve(WORKER_UNAVAILABLE))
        return
      }
      const detail =
        "message" in event && typeof event.message === "string"
          ? event.message
          : "unknown error"
      settle(() => reject(new Error(`MP3 encoder worker failed: ${detail}`)))
    }

    const onMessageError = () =>
      settle(() =>
        reject(new Error("MP3 encoder worker sent an unreadable message")),
      )

    const postRequest = () => {
      const request: Mp3EncodeRequest = {
        type: "encode",
        left: input.left,
        right: input.right,
        sampleRate: input.sampleRate,
        channels: input.channels ?? 2,
        kbps: input.kbps,
      }
      const transfer = transferList(input, options.transfer)
      try {
        worker.postMessage(request, transfer)
      } catch (e) {
        // Transfer validation happens before anything is detached, so the
        // data can still be sent by copy if the buffers are not transferable.
        if (transfer.length === 0) {
          throw e
        }
        worker.postMessage(request)
      }
    }

    const onMessage = (event: MessageEvent<Mp3WorkerResponse>) => {
      const message = event.data
      switch (message.type) {
        case "ready":
          if (started) {
            return
          }
          started = true
          try {
            postRequest()
          } catch (e) {
            settle(() => reject(e))
          }
          return
        case "progress":
          if (message.totalFrames > 0) {
            onProgress?.(message.encodedFrames / message.totalFrames)
          }
          return
        case "done":
          settle(() =>
            resolve(
              new Uint8Array(
                message.buffer,
                message.byteOffset,
                message.byteLength,
              ),
            ),
          )
          return
        case "error":
          settle(() => reject(new Error(message.message)))
          return
      }
    }

    worker.addEventListener("message", onMessage as EventListener)
    worker.addEventListener("error", onError)
    worker.addEventListener("messageerror", onMessageError)
    signal?.addEventListener("abort", onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
    }
  })
}

const yieldToEventLoop = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0))

const PEAK_SCAN_CHUNK = 1 << 16

/**
 * Main-thread fallback: same encoder, run in time slices so the UI can paint
 * and cancellation is checked between slices.
 */
export async function encodeMp3OnMainThread(
  input: Mp3EncodeInput,
  options: Pick<EncodeMp3Options, "signal" | "onProgress" | "fallbackSliceMs">,
): Promise<Uint8Array<ArrayBuffer>> {
  const { signal, onProgress, fallbackSliceMs = 12 } = options
  const { left, right } = input
  throwIfAborted(signal)
  const { Mp3EncodeJob, findPeakAmplitude } = await import("./mp3EncoderCore")
  throwIfAborted(signal)

  // Peak scan in slices too (a whole five-minute song takes ~100 ms).
  let peak = 0
  let sliceEnd = performance.now() + fallbackSliceMs
  for (let start = 0; start < left.length; start += PEAK_SCAN_CHUNK) {
    const end = Math.min(left.length, start + PEAK_SCAN_CHUNK)
    peak = Math.max(
      peak,
      findPeakAmplitude(left.subarray(start, end), right.subarray(start, end)),
    )
    if (performance.now() >= sliceEnd) {
      await yieldToEventLoop()
      throwIfAborted(signal)
      sliceEnd = performance.now() + fallbackSliceMs
    }
  }

  const params: Mp3EncodeParams = {
    sampleRate: input.sampleRate,
    channels: input.channels ?? 2,
    kbps: input.kbps,
    peak,
  }
  const job = new Mp3EncodeJob(left, right, params)
  for (;;) {
    const deadline = performance.now() + fallbackSliceMs
    let done = job.encodeBlocks(1)
    while (!done && performance.now() < deadline) {
      done = job.encodeBlocks(1)
    }
    if (job.totalFrames > 0) {
      onProgress?.(job.encodedFrames / job.totalFrames)
    }
    if (done) {
      break
    }
    await yieldToEventLoop()
    throwIfAborted(signal)
  }
  const bytes = job.finish()
  onProgress?.(1)
  return bytes
}
