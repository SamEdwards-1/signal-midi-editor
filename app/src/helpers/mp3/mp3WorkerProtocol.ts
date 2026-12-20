import { encodeMp3, type Mp3EncodeParams } from "./mp3EncoderCore"

/** Main thread -> worker. Sent once, after the worker reports `ready`. */
export interface Mp3EncodeRequest {
  type: "encode"
  left: Float32Array
  right: Float32Array
  sampleRate: number
  channels: number
  /** Defaults to MP3_DEFAULT_KBPS (128). */
  kbps?: number
}

/** Worker -> main thread. */
export type Mp3WorkerResponse =
  | { type: "ready" }
  | { type: "progress"; encodedFrames: number; totalFrames: number }
  | {
      type: "done"
      buffer: ArrayBuffer
      byteOffset: number
      byteLength: number
    }
  | { type: "error"; message: string }

/** The subset of DedicatedWorkerGlobalScope the worker needs. */
export interface Mp3WorkerScope {
  postMessage(message: Mp3WorkerResponse, transfer?: Transferable[]): void
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<Mp3EncodeRequest>) => void,
  ): void
}

type EncodeFn = (
  left: Float32Array,
  right: Float32Array,
  params: Mp3EncodeParams,
  onProgress?: (encodedFrames: number, totalFrames: number) => void,
) => Uint8Array<ArrayBuffer>

/**
 * Installs the encoder message handler on a worker scope and announces
 * readiness. Kept separate from the worker entry file so it can be tested
 * without a real Worker.
 *
 * Cancellation is done by the main thread terminating the worker: the encode
 * loop is synchronous, so a "cancel" message could not be observed until it
 * had finished anyway.
 */
export function attachMp3EncoderWorker(
  scope: Mp3WorkerScope,
  encode: EncodeFn = encodeMp3,
): void {
  scope.addEventListener("message", (event) => {
    const request = event.data
    if (request?.type !== "encode") {
      return
    }
    try {
      const bytes = encode(
        request.left,
        request.right,
        {
          sampleRate: request.sampleRate,
          channels: request.channels,
          kbps: request.kbps,
        },
        (encodedFrames, totalFrames) =>
          scope.postMessage({ type: "progress", encodedFrames, totalFrames }),
      )
      // Transfer the output instead of copying it back.
      scope.postMessage(
        {
          type: "done",
          buffer: bytes.buffer,
          byteOffset: bytes.byteOffset,
          byteLength: bytes.byteLength,
        },
        [bytes.buffer],
      )
    } catch (e) {
      scope.postMessage({
        type: "error",
        message: e instanceof Error ? e.message : String(e),
      })
    }
  })
  scope.postMessage({ type: "ready" })
}
