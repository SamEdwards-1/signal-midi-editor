import { describe, expect, it } from "vitest"
import {
  emptyHistoryStack,
  enforceHistoryBudget,
  HistoryOptions,
  HistoryStack,
  pushHistoryEntry,
  redoHistoryEntry,
  undoHistoryEntry,
} from "./HistoryStack"

// States are plain numbers; each entry costs 10 bytes unless a test overrides
// the sizer.
const unbounded = { maxEntries: Infinity, maxBytes: Infinity }
const options = (
  budget = unbounded,
  sizer: HistoryOptions<number>["sizer"] = () => 10,
): HistoryOptions<number> => ({ budget, sizer })

const states = (stack: HistoryStack<number>) => ({
  undo: stack.undo.map((e) => e.state),
  redo: stack.redo.map((e) => e.state),
})

/** Pushes `count` edits: state i is the snapshot before edit i. */
const pushAll = (
  count: number,
  opts: HistoryOptions<number>,
  stack = emptyHistoryStack<number>(),
) => {
  for (let i = 0; i < count; i++) {
    stack = pushHistoryEntry(stack, i, opts)
  }
  return stack
}

/** Simulates an editor whose live state is `live`. */
const undo = (
  stack: HistoryStack<number>,
  live: number,
  opts: HistoryOptions<number>,
) => {
  const result = undoHistoryEntry(stack, live, opts)
  return { stack: result.stack, live: result.state ?? live }
}
const redo = (
  stack: HistoryStack<number>,
  live: number,
  opts: HistoryOptions<number>,
) => {
  const result = redoHistoryEntry(stack, live, opts)
  return { stack: result.stack, live: result.state ?? live }
}

describe("HistoryStack", () => {
  it("undoes and redoes in order", () => {
    const opts = options()
    // states 0,1,2 were pushed before edits; live state is 3
    let stack = pushAll(3, opts)
    let live = 3

    ;({ stack, live } = undo(stack, live, opts))
    expect(live).toBe(2)
    ;({ stack, live } = undo(stack, live, opts))
    expect(live).toBe(1)
    expect(states(stack)).toEqual({ undo: [0], redo: [3, 2] })

    ;({ stack, live } = redo(stack, live, opts))
    expect(live).toBe(2)
    ;({ stack, live } = redo(stack, live, opts))
    expect(live).toBe(3)
    expect(states(stack)).toEqual({ undo: [0, 1, 2], redo: [] })
  })

  it("returns undefined and keeps the stack when there is nothing to undo or redo", () => {
    const opts = options()
    const stack = emptyHistoryStack<number>()
    expect(undoHistoryEntry(stack, 0, opts)).toEqual({
      stack,
      state: undefined,
    })
    expect(redoHistoryEntry(stack, 0, opts)).toEqual({
      stack,
      state: undefined,
    })
  })

  it("clears the redo branch on a new edit", () => {
    const opts = options()
    let stack = pushAll(3, opts)
    let live = 3
    ;({ stack, live } = undo(stack, live, opts))
    ;({ stack, live } = undo(stack, live, opts))
    expect(stack.redo).toHaveLength(2)

    // new edit from state 1
    stack = pushHistoryEntry(stack, live, opts)
    expect(states(stack)).toEqual({ undo: [0, 1], redo: [] })
    expect(stack.bytes).toBe(20)
    expect(redoHistoryEntry(stack, 99, opts).state).toBeUndefined()
  })

  describe("budget", () => {
    it("evicts the oldest undo entries when over the entry limit", () => {
      const opts = options({ maxEntries: 3, maxBytes: Infinity })
      const stack = pushAll(10, opts)
      expect(states(stack)).toEqual({ undo: [7, 8, 9], redo: [] })
      expect(stack.evicted).toBe(7)
      expect(stack.bytes).toBe(30)
    })

    it("evicts the oldest undo entries when over the byte limit", () => {
      const opts = options({ maxEntries: Infinity, maxBytes: 25 })
      const stack = pushAll(10, opts)
      expect(states(stack)).toEqual({ undo: [8, 9], redo: [] })
      expect(stack.bytes).toBe(20)
    })

    it("is deterministic", () => {
      const opts = options({ maxEntries: 4, maxBytes: 35 }, (s) => (s % 3) * 7)
      const run = () => {
        let stack = pushAll(50, opts)
        let live = 50
        for (let i = 0; i < 3; i++) ({ stack, live } = undo(stack, live, opts))
        ;({ stack, live } = redo(stack, live, opts))
        return { ...states(stack), bytes: stack.bytes, evicted: stack.evicted }
      }
      expect(run()).toEqual(run())
    })

    it("applies one budget across undo and redo, evicting the furthest redo entries after the oldest undo entries", () => {
      // Snapshots of state 0 are huge; everything else is small.
      const sizer = (s: number) => (s === 0 ? 100 : 10)
      const opts = options({ maxEntries: Infinity, maxBytes: 60 }, sizer)
      let stack = pushAll(5, options(unbounded, sizer)) // undo [0..4], live 5
      expect(stack.bytes).toBe(140)
      let live = 5

      // Undo all the way back; the budget is enforced on every step.
      ;({ stack, live } = undo(stack, live, opts))
      // over budget: oldest undo entry (state 0) evicted
      expect(states(stack)).toEqual({ undo: [1, 2, 3], redo: [5] })
      ;({ stack, live } = undo(stack, live, opts))
      ;({ stack, live } = undo(stack, live, opts))
      ;({ stack, live } = undo(stack, live, opts))
      expect(live).toBe(1)
      expect(states(stack)).toEqual({ undo: [], redo: [5, 4, 3, 2] })
      expect(undoHistoryEntry(stack, live, opts).state).toBeUndefined()

      // Shrink the budget: the furthest redo entries go first, the next
      // redo entry is kept.
      stack = enforceHistoryBudget(stack, { maxEntries: 2, maxBytes: Infinity })
      expect(states(stack)).toEqual({ undo: [], redo: [3, 2] })
      ;({ stack, live } = redo(stack, live, opts))
      ;({ stack, live } = redo(stack, live, opts))
      expect(live).toBe(3)
      expect(redoHistoryEntry(stack, live, opts).state).toBeUndefined()
    })

    it("always keeps the newest undo entry and the next redo entry", () => {
      const huge = options({ maxEntries: 1, maxBytes: 5 })
      let stack = pushAll(3, huge)
      expect(states(stack)).toEqual({ undo: [2], redo: [] })

      let live = 3
      ;({ stack, live } = undo(stack, live, huge))
      expect(live).toBe(2)
      expect(states(stack)).toEqual({ undo: [], redo: [3] })
      ;({ stack, live } = redo(stack, live, huge))
      expect(live).toBe(3)
      expect(states(stack)).toEqual({ undo: [2], redo: [] })
    })

    it("does not corrupt the retained boundary: undoing everything reaches the oldest retained state", () => {
      const opts = options({ maxEntries: 5, maxBytes: Infinity })
      let stack = pushAll(20, opts)
      let live = 20
      const visited: number[] = []
      while (stack.undo.length > 0) {
        ;({ stack, live } = undo(stack, live, opts))
        visited.push(live)
      }
      expect(visited).toEqual([19, 18, 17, 16, 15])
      // and back again
      const forward: number[] = []
      while (stack.redo.length > 0) {
        ;({ stack, live } = redo(stack, live, opts))
        forward.push(live)
      }
      expect(forward).toEqual([16, 17, 18, 19, 20])
      expect(states(stack).undo).toEqual([15, 16, 17, 18, 19])
    })
  })

  describe("byte accounting", () => {
    it("sizes each entry against its neighbour towards the live state", () => {
      const calls: [number, number | undefined][] = []
      const sizer = (s: number, n: number | undefined) => {
        calls.push([s, n])
        return 1
      }
      const opts = options(unbounded, sizer)
      let stack = pushHistoryEntry(emptyHistoryStack<number>(), 0, opts)
      expect(calls).toEqual([[0, undefined]])

      calls.length = 0
      stack = pushHistoryEntry(stack, 1, opts)
      // previous top is re-sized against the new entry; new entry against
      // the previous one until its successor is known
      expect(calls).toEqual([
        [0, 1],
        [1, 0],
      ])

      calls.length = 0
      const undone = undoHistoryEntry(stack, 2, opts)
      // the live snapshot (2) becomes a redo entry next to the restored state
      expect(calls).toEqual([[2, 1]])

      calls.length = 0
      redoHistoryEntry(undone.stack, 1, opts)
      expect(calls).toEqual([[1, 2]])
    })

    it("keeps `bytes` equal to the sum of entry sizes", () => {
      const opts = options({ maxEntries: 6, maxBytes: Infinity }, (s, n) =>
        Math.abs(s - (n ?? 0)),
      )
      let stack = pushAll(12, opts)
      let live = 12
      for (let i = 0; i < 4; i++) ({ stack, live } = undo(stack, live, opts))
      ;({ stack, live } = redo(stack, live, opts))
      const sum = [...stack.undo, ...stack.redo].reduce(
        (acc, e) => acc + e.bytes,
        0,
      )
      expect(stack.bytes).toBe(sum)
    })
  })
})
