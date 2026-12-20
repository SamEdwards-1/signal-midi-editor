import { describe, expect, it } from "vitest"
import { base64ToUint8Array, uint8ArrayToBase64 } from "./base64"

const bytesOf = (length: number) =>
  Uint8Array.from({ length }, (_, i) => (i * 31 + 7) % 256)

describe("base64", () => {
  it("matches the unchunked encoding", () => {
    const bytes = bytesOf(1000)
    expect(uint8ArrayToBase64(bytes)).toBe(btoa(String.fromCharCode(...bytes)))
  })

  it.each([
    0,
    1,
    2,
    3,
    0x8000 - 1,
    0x8000,
    0x8000 + 1,
  ])("round-trips %i bytes", (length) => {
    const bytes = bytesOf(length)
    expect(base64ToUint8Array(uint8ArrayToBase64(bytes))).toEqual(bytes)
  })

  it("encodes arrays beyond the engine's argument limit", () => {
    const bytes = bytesOf(300_000)
    expect(() => btoa(String.fromCharCode(...bytes))).toThrow(RangeError)
    const decoded = base64ToUint8Array(uint8ArrayToBase64(bytes))
    expect(Buffer.from(decoded).equals(Buffer.from(bytes))).toBe(true)
  })
})
