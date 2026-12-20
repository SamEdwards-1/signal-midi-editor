import { isEqual } from "lodash"
import { describe, expect, test } from "vitest"
import { isNoopUpdate } from "./isNoopUpdate"

const mulberry32 = (seed: number) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const reference = (current: object, update: object) =>
  isEqual({ ...current, ...update }, current)

describe("isNoopUpdate", () => {
  test("matches isEqual of the merged object on random objects", () => {
    const random = mulberry32(636)
    const keys = ["id", "tick", "duration", "velocity", "data", "text", "x"]
    const values = () => [
      0,
      1,
      -0,
      NaN,
      undefined,
      null,
      "a",
      [1, 2],
      [1, 2, 3],
      { nested: [1] },
    ]
    const randomObject = () => {
      const obj: Record<string, unknown> = {}
      const pool = values()
      for (const key of keys) {
        if (random() < 0.6) {
          obj[key] = pool[Math.floor(random() * pool.length)]
        }
      }
      return obj
    }
    for (let i = 0; i < 5_000; i++) {
      const current = randomObject()
      const update =
        random() < 0.5
          ? randomObject()
          : // mostly unchanged copies of current with an occasional edit
            Object.fromEntries(
              Object.entries(current)
                .filter(() => random() < 0.7)
                .map(([k, v]) => [
                  k,
                  random() < 0.2 ? values()[Math.floor(random() * 10)] : v,
                ]),
            )
      expect(isNoopUpdate(current, update)).toBe(reference(current, update))
    }
  })

  test.each([
    ["no keys", { a: 1 }, {}],
    ["same values", { a: 1, b: [1] }, { a: 1, b: [1] }],
    ["new key with undefined", { a: 1 }, { b: undefined }],
    ["undefined value of an existing key", { a: undefined }, { a: undefined }],
    ["changed value", { a: 1 }, { a: 2 }],
    ["NaN", { a: NaN }, { a: NaN }],
    ["signed zero", { a: 0 }, { a: -0 }],
  ])("%s", (_, current, update) => {
    expect(isNoopUpdate(current, update)).toBe(reference(current, update))
  })

  test("non-enumerable properties and non-plain objects", () => {
    const hidden = Object.defineProperty({ a: 1 }, "b", {
      value: 2,
      enumerable: false,
    })
    expect(isNoopUpdate(hidden, { b: 2 })).toBe(reference(hidden, { b: 2 }))

    class Event {
      a = 1
    }
    const instance = new Event()
    expect(isNoopUpdate(instance, { a: 1 })).toBe(reference(instance, { a: 1 }))

    const symbol = Symbol("s")
    const withSymbol = { a: 1, [symbol]: 1 }
    expect(isNoopUpdate(withSymbol, { [symbol]: 2 })).toBe(
      reference(withSymbol, { [symbol]: 2 }),
    )
    expect(isNoopUpdate(withSymbol, { [symbol]: 1 })).toBe(
      reference(withSymbol, { [symbol]: 1 }),
    )
  })
})
