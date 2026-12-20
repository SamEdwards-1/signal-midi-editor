import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Documents the offline renderer's actual cancellation behaviour (#638):
// OfflineAudioContext.startRendering() cannot be interrupted, so `cancel`
// only stops progress reporting; the promise settles (with an AbortError)
// once rendering has finished.

const state = vi.hoisted(() => ({ synthDestroyed: 0 }))

vi.mock("spessasynth_lib", () => ({
  WorkletSynthesizer: class {
    isReady = Promise.resolve()
    connect() {}
    async startOfflineRender() {}
    destroy() {
      state.synthDestroyed++
    }
  },
}))

vi.mock("spessasynth_core", () => ({
  BasicMIDI: { copyFrom: (midi: unknown) => midi },
}))

vi.mock("./playerEventsToMidi.js", () => ({
  playerEventsToMIDI: () => ({ duration: 8 }),
}))

let finishRendering: (() => void) | undefined
let startRenderingCalls = 0
let context: { currentTime: number } | undefined

class FakeOfflineAudioContext {
  currentTime = 0
  destination = {}
  audioWorklet = { addModule: async () => {} }
  readonly length: number

  constructor(options: { length: number }) {
    this.length = options.length
    context = this
  }

  startRendering() {
    startRenderingCalls++
    return new Promise((resolve) => {
      finishRendering = () => resolve({ fake: "AudioBuffer" })
    })
  }
}

const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

describe("renderAudio cancellation", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("OfflineAudioContext", FakeOfflineAudioContext)
    state.synthDestroyed = 0
    startRenderingCalls = 0
    finishRendering = undefined
    context = undefined
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("resolves with the rendered buffer and reports final progress", async () => {
    const { renderAudio } = await import("./renderAudio.js")
    const progress: number[] = []
    const promise = renderAudio(new ArrayBuffer(8), [], 480, 1000, {
      onProgress: (n, total) => progress.push(n / total),
    })
    await flush()
    expect(startRenderingCalls).toBe(1)
    finishRendering?.()
    await expect(promise).resolves.toEqual({ fake: "AudioBuffer" })
    expect(progress[progress.length - 1]).toBe(1)
    expect(state.synthDestroyed).toBe(1)
  })

  it("keeps rendering after cancel and only then rejects with AbortError", async () => {
    const { renderAudio } = await import("./renderAudio.js")
    let cancelled = false
    const onProgress = vi.fn()
    const promise = renderAudio(new ArrayBuffer(8), [], 480, 1000, {
      cancel: () => cancelled,
      onProgress,
    })
    let settled = false
    promise.then(
      () => (settled = true),
      () => (settled = true),
    )
    await flush()
    expect(startRenderingCalls).toBe(1)

    if (context) context.currentTime = 2
    vi.advanceTimersByTime(200)
    const callsBeforeCancel = onProgress.mock.calls.length

    cancelled = true
    // The tick that observes cancellation clears the timer (it still reports
    // once); after that no more progress is reported...
    vi.advanceTimersByTime(200)
    const callsAfterCancel = onProgress.mock.calls.length
    expect(callsAfterCancel).toBeLessThanOrEqual(callsBeforeCancel + 1)
    vi.advanceTimersByTime(2000)
    expect(onProgress.mock.calls.length).toBe(callsAfterCancel)

    // ...but rendering is not interrupted: the promise is still pending.
    await flush()
    expect(settled).toBe(false)
    expect(state.synthDestroyed).toBe(0)

    finishRendering?.()
    const error = await promise.catch((e) => e)
    expect(error).toBeInstanceOf(DOMException)
    expect((error as DOMException).name).toBe("AbortError")
    expect(state.synthDestroyed).toBe(1)
  })
})
