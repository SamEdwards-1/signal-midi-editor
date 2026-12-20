// One benchmark run in a fresh process (spawned by run.mjs). Prints a single
// JSON line. Requires `node --expose-gc`.
import { createHash } from "node:crypto"
import { performance } from "node:perf_hooks"
import { Worker } from "node:worker_threads"
import _ from "lodash"
import {
  encodeMp3InWorker,
  encodeMp3OnMainThread,
  type WorkerLike,
} from "../../app/src/helpers/mp3/encodeMp3InWorker"
import {
  legacyConvertToInt16,
  legacyEncodeMp3,
} from "../../app/src/helpers/mp3/legacyEncodeMp3.testutil"
import {
  convertBlockToInt16,
  findPeakAmplitude,
  MP3_BLOCK_SIZE,
  Mp3EncodeJob,
} from "../../app/src/helpers/mp3/mp3EncoderCore"
import {
  toAudioBufferLike,
  tones,
} from "../../app/src/helpers/mp3/mp3TestSignals.testutil"

declare const gc: () => void

const [mode, workerFile, secondsArg] = process.argv.slice(2)
const seconds = Number(secondsArg ?? 300)
const SAMPLE_RATE = 44100

/** Samples process RSS from another thread while the main thread is busy. */
const startRssSampler = async () => {
  const sampler = new Worker(
    `
    const { parentPort } = require("node:worker_threads")
    let peak = 0
    const timer = setInterval(() => {
      const rss = process.memoryUsage.rss()
      if (rss > peak) peak = rss
    }, 1)
    parentPort.on("message", (m) => {
      if (m === "reset") { peak = process.memoryUsage.rss(); parentPort.postMessage("ok") }
      if (m === "stop") { clearInterval(timer); parentPort.postMessage(peak) }
    })
    parentPort.postMessage("ready")
    `,
    { eval: true },
  )
  const next = () =>
    new Promise<unknown>((resolve) => sampler.once("message", resolve))
  await next()
  return {
    async reset() {
      sampler.postMessage("reset")
      await next()
    },
    async stop(): Promise<number> {
      sampler.postMessage("stop")
      const peak = (await next()) as number
      await sampler.terminate()
      return peak
    },
  }
}

class NodeWorkerAdapter implements WorkerLike {
  private readonly worker: Worker
  private readonly wrappers = new Map<EventListener, (arg: unknown) => void>()

  constructor(file: string) {
    this.worker = new Worker(file)
  }

  postMessage(message: unknown, transfer?: Transferable[]) {
    this.worker.postMessage(message, (transfer ?? []) as ArrayBuffer[])
  }

  addEventListener(type: string, listener: EventListener) {
    const wrapper =
      type === "error"
        ? (err: unknown) =>
            listener({
              message: String((err as Error)?.message ?? err),
              preventDefault() {},
            } as unknown as Event)
        : (data: unknown) => listener({ data } as unknown as Event)
    this.wrappers.set(listener, wrapper)
    this.worker.on(type, wrapper)
  }

  removeEventListener(type: string, listener: EventListener) {
    const wrapper = this.wrappers.get(listener)
    if (wrapper) {
      this.worker.off(type, wrapper)
      this.wrappers.delete(listener)
    }
  }

  terminate() {
    void this.worker.terminate()
  }
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 16)

const main = async () => {
  const frames = seconds * SAMPLE_RATE
  const fixture = tones(frames, 0.8, SAMPLE_RATE, 42)
  const result: Record<string, unknown> = { mode, seconds, frames }

  if (mode === "peak") {
    // Peak scan only: legacy map(abs)+max vs scalar scan.
    const t0 = performance.now()
    const legacy = Math.max(
      _.max(fixture.left.map((v) => Math.abs(v))) ?? 0,
      _.max(fixture.right.map((v) => Math.abs(v))) ?? 0,
    )
    const t1 = performance.now()
    const scalar = findPeakAmplitude(fixture.left, fixture.right)
    const t2 = performance.now()
    Object.assign(result, {
      legacyPeakMs: t1 - t0,
      scalarPeakMs: t2 - t1,
      samePeak: legacy === scalar,
    })
    console.log(JSON.stringify(result))
    return
  }

  const sampler = await startRssSampler()
  gc()
  gc()
  // Kernel-tracked high-water mark (fresh process, so this is the fixture).
  const maxRssBeforeKiB = process.resourceUsage().maxRSS
  const baselineRss = process.memoryUsage.rss()
  const baselineHeap = process.memoryUsage().heapUsed
  await sampler.reset()

  // Independent check: longest gap between 1 ms interval ticks.
  let lastTick = performance.now()
  let longestGapMs = 0
  const ticker = setInterval(() => {
    const now = performance.now()
    longestGapMs = Math.max(longestGapMs, now - lastTick)
    lastTick = now
  }, 1)
  // Let the ticker settle before the measured work starts.
  await new Promise((resolve) => setTimeout(resolve, 50))
  longestGapMs = 0
  lastTick = performance.now()
  let progressEvents = 0
  let syncCallMs = 0
  let bytes: Uint8Array
  let outputCapacity: number | undefined

  const start = performance.now()
  switch (mode) {
    case "legacy": {
      bytes = await legacyEncodeMp3(toAudioBufferLike(fixture))
      break
    }
    case "core": {
      const job = new Mp3EncodeJob(fixture.left, fixture.right, {
        sampleRate: SAMPLE_RATE,
      })
      job.encodeBlocks(Number.POSITIVE_INFINITY)
      outputCapacity = job.outputCapacity
      bytes = job.finish()
      break
    }
    case "convert-legacy": {
      // Conversion only (no LAME): abs maps + whole-channel Int16 arrays.
      const converted = legacyConvertToInt16(fixture.left, fixture.right)
      bytes = new Uint8Array(converted.left.buffer, 0, 16)
      break
    }
    case "convert-blocks": {
      // Conversion only (no LAME): scalar peak + two reusable Int16 blocks.
      const peak = findPeakAmplitude(fixture.left, fixture.right)
      const l = new Int16Array(MP3_BLOCK_SIZE)
      const r = new Int16Array(MP3_BLOCK_SIZE)
      let checksum = 0
      for (let i = 0; i < frames; i += MP3_BLOCK_SIZE) {
        const n = Math.min(MP3_BLOCK_SIZE, frames - i)
        convertBlockToInt16(fixture.left, i, n, peak, l)
        convertBlockToInt16(fixture.right, i, n, peak, r)
        checksum += l[0] + r[0]
      }
      result.checksum = checksum
      bytes = new Uint8Array(l.buffer, 0, 16)
      break
    }
    case "worker": {
      const t = performance.now()
      const promise = encodeMp3InWorker(
        { left: fixture.left, right: fixture.right, sampleRate: SAMPLE_RATE },
        {
          transfer: true,
          createWorker: () => new NodeWorkerAdapter(workerFile),
          onProgress: () => progressEvents++,
        },
      )
      syncCallMs = performance.now() - t
      bytes = await promise
      result.inputDetachedAfterTransfer = fixture.left.length === 0
      break
    }
    case "fallback": {
      bytes = await encodeMp3OnMainThread(
        { left: fixture.left, right: fixture.right, sampleRate: SAMPLE_RATE },
        { onProgress: () => progressEvents++ },
      )
      break
    }
    default:
      throw new Error(`unknown mode ${mode}`)
  }
  const elapsedMs = performance.now() - start
  // Let the ticker record the final gap.
  await new Promise((resolve) => setTimeout(resolve, 5))
  clearInterval(ticker)
  const peakRss = await sampler.stop()
  const endHeap = process.memoryUsage().heapUsed

  Object.assign(result, {
    elapsedMs,
    // Longest time the main thread's event loop was blocked during the run.
    longestTimerGapMs: longestGapMs,
    syncCallMs,
    progressEvents,
    peakRssDeltaMiB: (peakRss - baselineRss) / 2 ** 20,
    maxRssGrowthMiB: (process.resourceUsage().maxRSS - maxRssBeforeKiB) / 1024,
    heapUsedDeltaMiB: (endHeap - baselineHeap) / 2 ** 20,
    outputBytes: bytes.byteLength,
    outputCapacity,
    sha256: mode.startsWith("convert") ? undefined : sha256(bytes),
  })
  console.log(JSON.stringify(result))
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
