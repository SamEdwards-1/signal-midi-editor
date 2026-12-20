// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest"
import { isAbortError } from "../abort"
import {
  encodeMp3InWorker,
  encodeMp3OnMainThread,
  type Mp3EncodeInput,
  type WorkerLike,
} from "./encodeMp3InWorker"
import { encodeMp3, MP3_BLOCK_SIZE } from "./mp3EncoderCore"
import { tones } from "./mp3TestSignals.testutil"
import {
  attachMp3EncoderWorker,
  type Mp3EncodeRequest,
  type Mp3WorkerResponse,
  type Mp3WorkerScope,
} from "./mp3WorkerProtocol"

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

const fakeEvent = (type: string, data?: unknown) =>
  ({
    type,
    data,
    message: typeof data === "string" ? data : undefined,
    preventDefault() {},
  }) as unknown as Event

/** Base fake: tracks listeners and termination. */
class FakeWorkerBase implements WorkerLike {
  static live = new Set<FakeWorkerBase>()
  readonly listeners = new Map<string, Set<EventListener>>()
  terminated = false

  constructor() {
    FakeWorkerBase.live.add(this)
  }

  postMessage(_message: unknown, _transfer?: Transferable[]): void {}

  addEventListener(type: string, listener: EventListener) {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: EventListener) {
    this.listeners.get(type)?.delete(listener)
  }

  terminate() {
    this.terminated = true
    FakeWorkerBase.live.delete(this)
  }

  get listenerCount() {
    let count = 0
    for (const set of this.listeners.values()) count += set.size
    return count
  }

  emit(type: string, data?: unknown) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(fakeEvent(type, data))
    }
  }
}

/** A fake whose messages are driven manually by the test. */
class ScriptedWorker extends FakeWorkerBase {
  readonly posted: { message: unknown; transfer?: Transferable[] }[] = []
  postMessage(message: unknown, transfer?: Transferable[]) {
    this.posted.push({ message, transfer })
  }
}

/**
 * Runs the real worker-side handler in-process, with structured cloning (and
 * transfer/detach semantics) on every message, delivered asynchronously.
 */
class LoopbackWorker extends FakeWorkerBase {
  private workerListener: ((e: MessageEvent<Mp3EncodeRequest>) => void) | null =
    null

  constructor(options: { failToLoad?: boolean } = {}) {
    super()
    const scope: Mp3WorkerScope = {
      postMessage: (message: Mp3WorkerResponse, transfer?: Transferable[]) => {
        const cloned = structuredClone(message, { transfer })
        setTimeout(() => {
          if (!this.terminated) this.emit("message", cloned)
        }, 0)
      },
      addEventListener: (_type, listener) => {
        this.workerListener = listener
      },
    }
    setTimeout(() => {
      if (this.terminated) return
      if (options.failToLoad) {
        this.emit("error", "404")
      } else {
        attachMp3EncoderWorker(scope)
      }
    }, 0)
  }

  postMessage(message: unknown, transfer: Transferable[] = []) {
    const cloned = structuredClone(message, { transfer })
    setTimeout(() => {
      if (!this.terminated) {
        this.workerListener?.({
          data: cloned,
        } as MessageEvent<Mp3EncodeRequest>)
      }
    }, 0)
  }
}

const input = (frames = 20 * MP3_BLOCK_SIZE + 7): Mp3EncodeInput => {
  const signal = tones(frames, 0.5)
  return {
    left: signal.left,
    right: signal.right,
    sampleRate: signal.sampleRate,
  }
}

const expectedBytes = (i: Mp3EncodeInput) =>
  encodeMp3(i.left.slice(), i.right.slice(), { sampleRate: i.sampleRate })

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  Buffer.from(a).equals(Buffer.from(b))

afterEach(() => {
  expect(FakeWorkerBase.live.size).toBe(0)
  FakeWorkerBase.live.clear()
})

describe("encodeMp3InWorker (loopback through the real worker handler)", () => {
  it("returns the same bytes as the pure encoder and reports progress", async () => {
    const data = input()
    const expected = expectedBytes(data)
    const progress: number[] = []
    let worker: LoopbackWorker | undefined
    const result = await encodeMp3InWorker(data, {
      createWorker: () => {
        worker = new LoopbackWorker()
        return worker
      },
      onProgress: (p) => progress.push(p),
    })
    expect(sameBytes(result, expected)).toBe(true)
    expect(progress.length).toBeGreaterThan(1)
    expect(progress).toEqual([...progress].sort((a, b) => a - b))
    expect(progress[progress.length - 1]).toBe(1)
    expect(worker?.terminated).toBe(true)
    expect(worker?.listenerCount).toBe(0)
  })

  it("transfers channel buffers only when asked to", async () => {
    const copied = input(3000)
    await encodeMp3InWorker(copied, {
      createWorker: () => new LoopbackWorker(),
    })
    expect(copied.left.length).toBe(3000)
    expect(copied.right.length).toBe(3000)

    const transferred = input(3000)
    const expected = expectedBytes(transferred)
    const result = await encodeMp3InWorker(transferred, {
      transfer: true,
      createWorker: () => new LoopbackWorker(),
    })
    expect(sameBytes(result, expected)).toBe(true)
    // Detached: the caller no longer holds the PCM.
    expect(transferred.left.length).toBe(0)
    expect(transferred.right.length).toBe(0)
  })

  it("deduplicates the transfer list when both channels share a buffer", async () => {
    const mono = tones(3000, 0.5)
    const result = await encodeMp3InWorker(
      { left: mono.left, right: mono.left, sampleRate: 44100, channels: 1 },
      { transfer: true, createWorker: () => new LoopbackWorker() },
    )
    expect(result.byteLength).toBeGreaterThan(0)
  })

  it("falls back to the main thread if the worker script fails to load, without detaching input", async () => {
    const data = input(5000)
    const expected = expectedBytes(data)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    let worker: LoopbackWorker | undefined
    const result = await encodeMp3InWorker(data, {
      transfer: true,
      createWorker: () => {
        worker = new LoopbackWorker({ failToLoad: true })
        return worker
      },
    })
    expect(sameBytes(result, expected)).toBe(true)
    expect(worker?.terminated).toBe(true)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe("encodeMp3InWorker (scripted worker)", () => {
  it("does not create a worker if already aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    const createWorker = vi.fn(() => new ScriptedWorker())
    const error = await encodeMp3InWorker(input(10), {
      signal: controller.signal,
      createWorker,
    }).catch((e) => e)
    expect(isAbortError(error)).toBe(true)
    expect(createWorker).not.toHaveBeenCalled()
  })

  it("waits for ready before sending PCM", async () => {
    const worker = new ScriptedWorker()
    const data = input(10)
    const promise = encodeMp3InWorker(data, { createWorker: () => worker })
    await tick()
    expect(worker.posted).toHaveLength(0)
    worker.emit("message", { type: "ready" })
    expect(worker.posted).toHaveLength(1)
    const request = worker.posted[0].message as Mp3EncodeRequest
    expect(request.type).toBe("encode")
    expect(request.left).toBe(data.left)
    expect(request.right).toBe(data.right)
    expect(request.channels).toBe(2)
    expect(request.kbps).toBeUndefined() // worker defaults to 128 kbps
    expect(worker.posted[0].transfer).toEqual([])
    worker.emit("message", {
      type: "done",
      buffer: new Uint8Array([1, 2, 3, 4]).buffer,
      byteOffset: 1,
      byteLength: 2,
    })
    expect(Array.from(await promise)).toEqual([2, 3])
  })

  it("cancels promptly during encoding, terminates the worker and ignores late messages", async () => {
    const worker = new ScriptedWorker()
    const controller = new AbortController()
    const progress: number[] = []
    const promise = encodeMp3InWorker(input(10), {
      signal: controller.signal,
      onProgress: (p) => progress.push(p),
      createWorker: () => worker,
    })
    worker.emit("message", { type: "ready" })
    worker.emit("message", {
      type: "progress",
      encodedFrames: 5,
      totalFrames: 10,
    })
    controller.abort()
    const error = await promise.catch((e) => e)
    expect(isAbortError(error)).toBe(true)
    expect(worker.terminated).toBe(true)
    expect(worker.listenerCount).toBe(0)
    worker.emit("message", {
      type: "progress",
      encodedFrames: 9,
      totalFrames: 10,
    })
    worker.emit("message", {
      type: "done",
      buffer: new ArrayBuffer(4),
      byteOffset: 0,
      byteLength: 4,
    })
    expect(progress).toEqual([0.5])
  })

  it("cancels while waiting for the worker to start", async () => {
    const worker = new ScriptedWorker()
    const controller = new AbortController()
    const promise = encodeMp3InWorker(input(10), {
      signal: controller.signal,
      createWorker: () => worker,
    })
    controller.abort()
    expect(isAbortError(await promise.catch((e) => e))).toBe(true)
    expect(worker.terminated).toBe(true)
    expect(worker.posted).toHaveLength(0)
  })

  it("propagates an error message from the worker", async () => {
    const worker = new ScriptedWorker()
    const promise = encodeMp3InWorker(input(10), { createWorker: () => worker })
    worker.emit("message", { type: "ready" })
    worker.emit("message", { type: "error", message: "out of memory" })
    await expect(promise).rejects.toThrow("out of memory")
    expect(worker.terminated).toBe(true)
    expect(worker.listenerCount).toBe(0)
  })

  it("propagates a worker crash after it started", async () => {
    const worker = new ScriptedWorker()
    const promise = encodeMp3InWorker(input(10), { createWorker: () => worker })
    worker.emit("message", { type: "ready" })
    worker.emit("error", "script error")
    await expect(promise).rejects.toThrow(/MP3 encoder worker failed/)
    expect(worker.terminated).toBe(true)
  })

  it("rejects on messageerror", async () => {
    const worker = new ScriptedWorker()
    const promise = encodeMp3InWorker(input(10), { createWorker: () => worker })
    worker.emit("message", { type: "ready" })
    worker.emit("messageerror")
    await expect(promise).rejects.toThrow(/unreadable message/)
    expect(worker.terminated).toBe(true)
  })

  it("retries without transfer when the buffers cannot be transferred", async () => {
    class RefusingWorker extends ScriptedWorker {
      postMessage(message: unknown, transfer?: Transferable[]) {
        if (transfer && transfer.length > 0) {
          throw new DOMException("not transferable", "DataCloneError")
        }
        super.postMessage(message, transfer)
      }
    }
    const worker = new RefusingWorker()
    const data = input(10)
    const promise = encodeMp3InWorker(data, {
      transfer: true,
      createWorker: () => worker,
    })
    worker.emit("message", { type: "ready" })
    expect(worker.posted).toHaveLength(1)
    expect(worker.posted[0].transfer).toBeUndefined()
    worker.emit("message", {
      type: "done",
      buffer: new ArrayBuffer(1),
      byteOffset: 0,
      byteLength: 1,
    })
    await expect(promise).resolves.toHaveLength(1)
    expect(data.left.length).toBe(10)
  })

  it("falls back to the main thread when the Worker constructor throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const data = input(3000)
    const result = await encodeMp3InWorker(data, {
      createWorker: () => {
        throw new Error("Workers not supported")
      },
    })
    expect(sameBytes(result, expectedBytes(data))).toBe(true)
    warn.mockRestore()
  })

  it("does not accumulate workers or listeners over repeated jobs", async () => {
    const workers: ScriptedWorker[] = []
    const signals: AbortSignal[] = []
    for (let i = 0; i < 30; i++) {
      const worker = new ScriptedWorker()
      workers.push(worker)
      const controller = new AbortController()
      const removeSpy = vi.spyOn(controller.signal, "removeEventListener")
      signals.push(controller.signal)
      const promise = encodeMp3InWorker(input(10), {
        signal: controller.signal,
        createWorker: () => worker,
      }).catch((e) => e)
      worker.emit("message", { type: "ready" })
      switch (i % 3) {
        case 0:
          worker.emit("message", {
            type: "done",
            buffer: new ArrayBuffer(2),
            byteOffset: 0,
            byteLength: 2,
          })
          break
        case 1:
          worker.emit("message", { type: "error", message: "fail" })
          break
        case 2:
          controller.abort()
          break
      }
      await promise
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function))
    }
    expect(workers.every((w) => w.terminated && w.listenerCount === 0)).toBe(
      true,
    )
    expect(FakeWorkerBase.live.size).toBe(0)
  })
})

describe("encodeMp3OnMainThread", () => {
  it("yields between slices and can be cancelled", async () => {
    const controller = new AbortController()
    const progress: number[] = []
    const promise = encodeMp3OnMainThread(input(200 * MP3_BLOCK_SIZE), {
      signal: controller.signal,
      fallbackSliceMs: 0,
      onProgress: (p) => {
        progress.push(p)
        if (progress.length === 2) controller.abort()
      },
    })
    expect(isAbortError(await promise.catch((e) => e))).toBe(true)
    expect(progress.length).toBe(2)
    expect(progress[1]).toBeLessThan(1)
  })
})
