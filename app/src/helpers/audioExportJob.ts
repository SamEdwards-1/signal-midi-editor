import { throwIfAborted } from "./abort"

export type ExportPhase = "rendering" | "encoding"

export interface ExportStepContext {
  signal: AbortSignal
  /** Progress of the current phase in [0, 1]. */
  onProgress: (fraction: number) => void
}

export interface AudioExportJob<Rendered> {
  signal: AbortSignal
  render: (context: ExportStepContext) => Promise<Rendered>
  encode: (
    rendered: Rendered,
    context: ExportStepContext,
  ) => Promise<Uint8Array<ArrayBuffer>>
  onPhase: (phase: ExportPhase) => void
  onProgress: (fraction: number) => void
}

/**
 * Runs render -> encode as two progress phases. Resolves with the encoded
 * bytes, or rejects with an AbortError if `signal` was aborted at any point
 * (so the caller never downloads a cancelled job), or with the step's error.
 * Phase/progress callbacks stop firing once the job is aborted so a cancelled
 * job cannot overwrite the state of a newer one.
 */
export async function runAudioExportJob<Rendered>(
  job: AudioExportJob<Rendered>,
): Promise<Uint8Array<ArrayBuffer>> {
  const { signal } = job
  const onProgress = (fraction: number) => {
    if (!signal.aborted) {
      job.onProgress(fraction)
    }
  }
  const enterPhase = (phase: ExportPhase) => {
    if (!signal.aborted) {
      job.onPhase(phase)
      job.onProgress(0)
    }
  }
  const message = "Audio export cancelled"

  throwIfAborted(signal, message)
  enterPhase("rendering")
  const rendered = await job.render({ signal, onProgress })
  throwIfAborted(signal, message)
  onProgress(1)

  enterPhase("encoding")
  const encoded = await job.encode(rendered, { signal, onProgress })
  throwIfAborted(signal, message)
  onProgress(1)
  return encoded
}
