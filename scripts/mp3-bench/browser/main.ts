import { encodeMp3InWorker } from "@app/helpers/mp3/encodeMp3InWorker"
import { legacyEncodeMp3 } from "@app/helpers/mp3/legacyEncodeMp3.testutil"
import {
  toAudioBufferLike,
  tones,
} from "@app/helpers/mp3/mp3TestSignals.testutil"

declare global {
  interface Window {
    runBench: (mode: string, seconds: number) => Promise<unknown>
    harnessReady: boolean
  }
}

const percentile = (values: number[], p: number) => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[
    Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  ]
}

const inputDelays: number[] = []
document.getElementById("probe")?.addEventListener("pointerdown", (e) => {
  inputDelays.push(performance.now() - e.timeStamp)
})

window.runBench = async (mode: string, seconds: number) => {
  const fixture = tones(seconds * 44100, 0.8, 44100, 42)
  await new Promise((r) => setTimeout(r, 200))

  const longTasks: PerformanceEntry[] = []
  const observer = new PerformanceObserver((list) => {
    longTasks.push(...list.getEntries())
  })
  observer.observe({ type: "longtask" })

  const frameGaps: number[] = []
  let running = true
  let last = performance.now()
  const frame = (t: number) => {
    frameGaps.push(t - last)
    last = t
    if (running) requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
  await new Promise((r) => setTimeout(r, 200))
  frameGaps.length = 0
  inputDelays.length = 0

  let progressEvents = 0
  const start = performance.now()
  let bytes: Uint8Array
  if (mode === "legacy") {
    bytes = await legacyEncodeMp3(toAudioBufferLike(fixture))
  } else {
    bytes = await encodeMp3InWorker(
      { left: fixture.left, right: fixture.right, sampleRate: 44100 },
      { transfer: true, onProgress: () => progressEvents++ },
    )
  }
  const elapsedMs = performance.now() - start
  await new Promise((r) => setTimeout(r, 300))
  running = false
  observer.takeRecords().forEach((e) => longTasks.push(e))
  observer.disconnect()

  const durations = longTasks.map((t) => t.duration)
  return {
    mode,
    seconds,
    elapsedMs: Math.round(elapsedMs),
    outputBytes: bytes.byteLength,
    progressEvents,
    longTaskCount: durations.length,
    longTaskTotalMs: Math.round(durations.reduce((a, b) => a + b, 0)),
    longTaskMaxMs: Math.round(Math.max(0, ...durations)),
    frames: frameGaps.length,
    frameGapP50Ms: Math.round(percentile(frameGaps, 50) * 10) / 10,
    frameGapP95Ms: Math.round(percentile(frameGaps, 95) * 10) / 10,
    frameGapMaxMs: Math.round(Math.max(0, ...frameGaps)),
    inputEvents: inputDelays.length,
    inputDelayP50Ms: Math.round(percentile(inputDelays, 50)),
    inputDelayP95Ms: Math.round(percentile(inputDelays, 95)),
    inputDelayMaxMs: Math.round(Math.max(0, ...inputDelays)),
  }
}
window.harnessReady = true
