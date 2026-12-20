// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import { createAbortError, isAbortError } from "./abort"
import {
  type AudioExportJob,
  type ExportPhase,
  runAudioExportJob,
} from "./audioExportJob"

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const setup = (overrides: Partial<AudioExportJob<string>> = {}) => {
  const controller = new AbortController()
  const events: (ExportPhase | number)[] = []
  const job: AudioExportJob<string> = {
    signal: controller.signal,
    render: async ({ onProgress }) => {
      onProgress(0.5)
      return "rendered"
    },
    encode: async (rendered, { onProgress }) => {
      expect(rendered).toBe("rendered")
      onProgress(0.25)
      return new Uint8Array([1, 2, 3])
    },
    onPhase: (phase) => events.push(phase),
    onProgress: (fraction) => events.push(fraction),
    ...overrides,
  }
  return { controller, events, job }
}

describe("runAudioExportJob", () => {
  it("reports rendering and encoding as separate phases", async () => {
    const { job, events } = setup()
    const result = await runAudioExportJob(job)
    expect(Array.from(result)).toEqual([1, 2, 3])
    expect(events).toEqual(["rendering", 0, 0.5, 1, "encoding", 0, 0.25, 1])
  })

  it("does not encode (or return data) when cancelled during rendering", async () => {
    const render = deferred<string>()
    const encode = vi.fn()
    const { job, controller, events } = setup({
      render: () => render.promise,
      encode,
    })
    const promise = runAudioExportJob(job)
    controller.abort()
    // OfflineAudioContext keeps rendering after cancel and resolves later.
    render.resolve("rendered")
    expect(isAbortError(await promise.catch((e) => e))).toBe(true)
    expect(encode).not.toHaveBeenCalled()
    expect(events).toEqual(["rendering", 0])
  })

  it("propagates the renderer's own AbortError", async () => {
    const { job, controller } = setup({
      render: async () => {
        throw createAbortError("Audio export cancelled")
      },
    })
    controller.abort()
    expect(isAbortError(await runAudioExportJob(job).catch((e) => e))).toBe(
      true,
    )
  })

  it("discards the result when cancelled during encoding", async () => {
    const encode = deferred<Uint8Array<ArrayBuffer>>()
    const { job, controller, events } = setup({
      encode: (_rendered, { onProgress }) => {
        onProgress(0.3)
        return encode.promise
      },
    })
    const promise = runAudioExportJob(job)
    await vi.waitFor(() => expect(events).toContain(0.3))
    controller.abort()
    encode.resolve(new Uint8Array([9]))
    expect(isAbortError(await promise.catch((e) => e))).toBe(true)
    // No progress after cancellation.
    expect(events[events.length - 1]).toBe(0.3)
  })

  it("stops forwarding progress once aborted", async () => {
    const render = deferred<string>()
    let reportRenderProgress: ((fraction: number) => void) | undefined
    const { job, controller, events } = setup({
      render: ({ onProgress }) => {
        reportRenderProgress = onProgress
        return render.promise
      },
    })
    const promise = runAudioExportJob(job).catch((e) => e)
    reportRenderProgress?.(0.4)
    controller.abort()
    reportRenderProgress?.(0.8)
    render.resolve("rendered")
    await promise
    expect(events).toEqual(["rendering", 0, 0.4])
  })

  it("propagates encoder failures as errors, not cancellations", async () => {
    const { job } = setup({
      encode: async () => {
        throw new Error("encoder crashed")
      },
    })
    const error = await runAudioExportJob(job).catch((e) => e)
    expect(isAbortError(error)).toBe(false)
    expect(error).toEqual(new Error("encoder crashed"))
  })

  it("does nothing if aborted before starting", async () => {
    const render = vi.fn()
    const { job, controller, events } = setup({ render })
    controller.abort()
    expect(isAbortError(await runAudioExportJob(job).catch((e) => e))).toBe(
      true,
    )
    expect(render).not.toHaveBeenCalled()
    expect(events).toEqual([])
  })
})
