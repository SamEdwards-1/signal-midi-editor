// @vitest-environment node
import { describe, expect, it } from "vitest"
import { encodeMp3, MP3_BLOCK_SIZE } from "./mp3EncoderCore"
import { tones } from "./mp3TestSignals.testutil"
import {
  attachMp3EncoderWorker,
  type Mp3EncodeRequest,
  type Mp3WorkerResponse,
  type Mp3WorkerScope,
} from "./mp3WorkerProtocol"

const createScope = () => {
  const posted: { message: Mp3WorkerResponse; transfer?: Transferable[] }[] = []
  let listener: ((event: MessageEvent<Mp3EncodeRequest>) => void) | null = null
  const scope: Mp3WorkerScope = {
    postMessage(message, transfer) {
      posted.push({ message, transfer })
    },
    addEventListener(_type, l) {
      listener = l
    },
  }
  const send = (data: unknown) =>
    listener?.({ data } as MessageEvent<Mp3EncodeRequest>)
  return { scope, posted, send }
}

const request = (frames: number): Mp3EncodeRequest => {
  const signal = tones(frames, 0.5)
  return {
    type: "encode",
    left: signal.left,
    right: signal.right,
    sampleRate: signal.sampleRate,
    channels: 2,
    kbps: 128,
  }
}

describe("attachMp3EncoderWorker", () => {
  it("announces readiness when attached", () => {
    const { scope, posted } = createScope()
    attachMp3EncoderWorker(scope)
    expect(posted.map((p) => p.message)).toEqual([{ type: "ready" }])
  })

  it("posts progress, then the encoded bytes with the buffer transferred", () => {
    const { scope, posted, send } = createScope()
    attachMp3EncoderWorker(scope)
    const req = request(50 * MP3_BLOCK_SIZE + 3)
    const expected = encodeMp3(req.left, req.right, { sampleRate: 44100 })
    send(req)

    const messages = posted.map((p) => p.message)
    const progress = messages.filter((m) => m.type === "progress")
    expect(progress.length).toBeGreaterThan(1)
    const last = posted[posted.length - 1]
    expect(last.message.type).toBe("done")
    if (last.message.type !== "done") return
    expect(last.transfer).toEqual([last.message.buffer])
    const bytes = new Uint8Array(
      last.message.buffer,
      last.message.byteOffset,
      last.message.byteLength,
    )
    expect(Buffer.from(bytes).equals(Buffer.from(expected))).toBe(true)
  })

  it("ignores unrelated messages", () => {
    const { scope, posted, send } = createScope()
    attachMp3EncoderWorker(scope)
    send({ type: "something-else" })
    send(null)
    expect(posted).toHaveLength(1)
  })

  it("reports encoder failures as error messages", () => {
    const { scope, posted, send } = createScope()
    attachMp3EncoderWorker(scope)
    send({ ...request(10), right: new Float32Array(11) })
    const last = posted[posted.length - 1].message
    expect(last.type).toBe("error")
    if (last.type === "error") {
      expect(last.message).toMatch(/Channel lengths differ/)
    }
  })

  it("reports non-Error throws as strings", () => {
    const { scope, posted, send } = createScope()
    attachMp3EncoderWorker(scope, () => {
      throw "boom"
    })
    send(request(10))
    expect(posted[posted.length - 1].message).toEqual({
      type: "error",
      message: "boom",
    })
  })
})
