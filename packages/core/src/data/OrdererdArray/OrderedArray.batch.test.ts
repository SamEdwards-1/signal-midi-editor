import {
  IObservableArray,
  isObservableArray,
  observe,
  reaction,
  runInAction,
} from "mobx"
import { describe, expect, test } from "vitest"
import { OrderedArray } from "./OrderedArray"
import { TickOrderedArray } from "./TickOrderedArray"

interface Item {
  id: number
  tick: number
  value: number
}

const mulberry32 = (seed: number) => () => {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/**
 * Trusted sequential reference: the per-element algorithm OrderedArray used
 * before batching (binary insertion, indexOf + splice), on a plain array.
 */
class SequentialReference<T extends { id: number }> {
  readonly array: T[]
  readonly map: Map<number, T>
  private lastId: number

  constructor(
    items: T[],
    private readonly key: (item: T) => number,
    private readonly descending = false,
    firstId = 0,
  ) {
    this.array = []
    this.map = new Map()
    this.lastId = firstId
    for (const item of items) {
      this.add(item)
    }
  }

  private findInsertionIndex(element: T): number {
    const elementKey = this.key(element)
    let low = 0
    let high = this.array.length - 1
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const midKey = this.key(this.array[mid])
      let comparison = elementKey < midKey ? -1 : elementKey > midKey ? 1 : 0
      if (this.descending) {
        comparison = -comparison
      }
      if (comparison < 0) {
        high = mid - 1
      } else if (comparison > 0) {
        low = mid + 1
      } else {
        const idComparison = element.id - this.array[mid].id
        if (idComparison < 0) {
          high = mid - 1
        } else if (idComparison > 0) {
          low = mid + 1
        } else {
          return mid
        }
      }
    }
    return low
  }

  add(element: T) {
    this.array.splice(this.findInsertionIndex(element), 0, element)
    this.map.set(element.id, element)
  }

  create(element: Omit<T, "id">): T {
    const newElement = { ...element, id: this.lastId++ } as T
    this.add(newElement)
    return newElement
  }

  remove(id: number) {
    const obj = this.map.get(id)
    if (obj === undefined) {
      return
    }
    const index = this.array.indexOf(obj)
    if (index >= 0) {
      this.array.splice(index, 1)
      this.map.delete(id)
    }
  }

  update(id: number, partial: Partial<T>) {
    const obj = this.map.get(id)
    if (obj === undefined) {
      return
    }
    const index = this.array.indexOf(obj)
    if (index >= 0) {
      this.array.splice(index, 1)
      const updated = { ...obj, ...partial } as T
      this.array.splice(this.findInsertionIndex(updated), 0, updated)
      this.map.set(updated.id, updated)
    }
  }
}

const expectConsistent = <T extends { id: number }>(
  actual: OrderedArray<T>,
  reference: SequentialReference<T>,
) => {
  const array = actual.getArray().slice()
  expect(array).toEqual(reference.array)
  // every element is reachable by id, as the very same object
  expect(array.filter((item) => actual.get(item.id) !== item)).toEqual([])
  // the lookup map holds the same entries as the reference
  const ids = [...reference.map.keys()]
  expect(ids.map((id) => actual.get(id))).toEqual(
    ids.map((id) => reference.map.get(id)),
  )
}

type Operation =
  | { type: "updateMany"; updates: (Partial<Item> & { id: number })[] }
  | { type: "removeMany"; ids: number[] }
  | { type: "addMany"; items: Item[] }
  | { type: "update"; id: number; partial: Partial<Item> }
  | { type: "remove"; id: number }
  | { type: "add"; item: Item }

const randomOperation = (
  random: () => number,
  currentIds: number[],
  tickOf: (id: number) => number,
  nextId: () => number,
  maxBatch: number,
  tickRange: number,
): Operation => {
  const randomInt = (n: number) => Math.floor(random() * n)
  // absolute ticks (often equal to existing ones) or small relative moves
  const randomTick = (id?: number) =>
    id !== undefined && random() < 0.5
      ? Math.max(0, tickOf(id) + randomInt(7) - 3)
      : randomInt(tickRange)
  const pickId = () => {
    const r = random()
    if (currentIds.length === 0 || r < 0.1) {
      return 1_000_000 + randomInt(1000) // missing id
    }
    return currentIds[randomInt(currentIds.length)]
  }
  const randomPartial = (id: number): Partial<Item> & { id: number } => {
    switch (randomInt(4)) {
      case 0:
        return { id, tick: randomTick(id) } // moves (often to an equal tick)
      case 1:
        return { id, value: randomInt(5) } // keeps the key
      case 2:
        return { id, tick: randomTick(id), value: randomInt(5) }
      default:
        return { id } // no-op edit
    }
  }
  const batchSize = randomInt(maxBatch + 1)
  switch (randomInt(6)) {
    case 0:
    case 1: {
      const updates: (Partial<Item> & { id: number })[] = []
      for (let i = 0; i < batchSize; i++) {
        // ids repeat (duplicate updates) with probability ~1/4
        const id =
          updates.length > 0 && random() < 0.25
            ? updates[randomInt(updates.length)].id
            : pickId()
        updates.push(randomPartial(id))
      }
      return { type: "updateMany", updates }
    }
    case 2: {
      const ids = []
      for (let i = 0; i < batchSize; i++) {
        ids.push(pickId())
      }
      return { type: "removeMany", ids }
    }
    case 3: {
      const items = []
      for (let i = 0; i < batchSize; i++) {
        items.push({ id: nextId(), tick: randomTick(), value: randomInt(5) })
      }
      return { type: "addMany", items }
    }
    case 4: {
      const id = pickId()
      if (random() < 0.5) {
        return { type: "remove", id }
      }
      return { type: "update", id, partial: randomPartial(id) }
    }
    default:
      return {
        type: "add",
        item: { id: nextId(), tick: randomTick(), value: randomInt(5) },
      }
  }
}

const applyBatch = (array: OrderedArray<Item>, op: Operation) => {
  switch (op.type) {
    case "updateMany":
      return array.updateMany(op.updates)
    case "removeMany":
      return array.removeMany(op.ids)
    case "addMany":
      return array.addMany(op.items)
    case "update":
      return array.update(op.id, op.partial)
    case "remove":
      return array.remove(op.id)
    case "add":
      return array.add(op.item)
  }
}

const applySequential = (
  reference: SequentialReference<Item>,
  op: Operation,
) => {
  switch (op.type) {
    case "updateMany":
      return op.updates.forEach((u) => reference.update(u.id, u))
    case "removeMany":
      return op.ids.forEach((id) => reference.remove(id))
    case "addMany":
      return op.items.forEach((item) => reference.add(item))
    case "update":
      return reference.update(op.id, op.partial)
    case "remove":
      return reference.remove(op.id)
    case "add":
      return reference.add(op.item)
  }
}

describe("OrderedArray batch operations", () => {
  const runProperty = (
    seed: number,
    {
      initialSize,
      maxBatch,
      steps,
      descending,
      tickRange = 12,
    }: {
      initialSize: number
      maxBatch: number
      steps: number
      descending: boolean
      tickRange?: number
    },
  ) => {
    const random = mulberry32(seed)
    let lastId = 0
    // non-monotonic ids so that id order differs from insertion order
    const nextId = () => {
      lastId += 1 + Math.floor(random() * 3)
      return random() < 0.5 ? lastId : -lastId
    }
    const items: Item[] = []
    for (let i = 0; i < initialSize; i++) {
      items.push({
        id: nextId(),
        tick: Math.floor(random() * tickRange),
        value: Math.floor(random() * 5),
      })
    }
    const actual = new OrderedArray<Item>(
      items.map((item) => Object.freeze({ ...item })),
      (item) => item.tick,
      descending,
    )
    const reference = new SequentialReference<Item>(
      items.map((item) => ({ ...item })),
      (item) => item.tick,
      descending,
    )
    expectConsistent(actual, reference)

    for (let step = 0; step < steps; step++) {
      const currentIds = reference.array.map((item) => item.id)
      const tickOf = (id: number) => reference.map.get(id)?.tick ?? 0
      const op = randomOperation(
        random,
        currentIds,
        tickOf,
        nextId,
        maxBatch,
        tickRange,
      )
      // freeze inputs: the implementation must never mutate shared objects
      runInAction(() => applyBatch(actual, op))
      applySequential(reference, op)
      for (const item of actual.getArray()) {
        Object.freeze(item)
      }
      expectConsistent(actual, reference)
    }
  }

  test.each([
    1, 2, 3, 4, 5, 6, 7, 8,
  ])("small batches match sequential semantics (seed %i)", (seed) => {
    runProperty(seed, {
      initialSize: 30,
      maxBatch: 8,
      steps: 60,
      descending: false,
    })
  })

  test.each([
    11, 12, 13, 14, 15, 16,
  ])("large batches match sequential semantics (seed %i)", (seed) => {
    runProperty(seed, {
      initialSize: 300,
      maxBatch: 120,
      steps: 40,
      descending: false,
    })
  })

  test.each([
    41, 42, 43,
  ])("sparse batches in a long array match sequential semantics (seed %i)", (seed) => {
    // several separately spliced segments and in-place writes for > 16
    runProperty(seed, {
      initialSize: 3000,
      maxBatch: 60,
      steps: 25,
      descending: false,
      tickRange: 1500,
    })
  })

  test("very sparse batches in a very long array match sequential semantics", () => {
    // many separately spliced regions, and the collapse beyond the limit
    runProperty(51, {
      initialSize: 40_000,
      maxBatch: 200,
      steps: 8,
      descending: false,
      tickRange: 40_000,
    })
  })

  test.each([
    21, 22, 23,
  ])("descending order matches sequential semantics (seed %i)", (seed) => {
    runProperty(seed, {
      initialSize: 200,
      maxBatch: 60,
      steps: 40,
      descending: true,
    })
  })

  test("starting from an empty array", () => {
    runProperty(31, {
      initialSize: 0,
      maxBatch: 50,
      steps: 50,
      descending: false,
    })
  })

  describe.each([1, 16, 17, 100])("batch of %i", (batchSize) => {
    const setup = () => {
      const items: Item[] = []
      for (let i = 0; i < 400; i++) {
        items.push({ id: i, tick: Math.floor(i / 4), value: 0 })
      }
      const actual = new OrderedArray<Item>(
        items.map((item) => Object.freeze({ ...item })),
        (item) => item.tick,
      )
      const reference = new SequentialReference<Item>(
        items.map((item) => ({ ...item })),
        (item) => item.tick,
      )
      // scattered selection
      const ids = items.map((item) => item.id).filter((id) => id % 3 === 0)
      return { actual, reference, ids: ids.slice(0, batchSize) }
    }

    test("tick-preserving update", () => {
      const { actual, reference, ids } = setup()
      const updates = ids.map((id) => ({ id, value: id + 1 }))
      actual.updateMany(updates)
      updates.forEach((u) => reference.update(u.id, u))
      expectConsistent(actual, reference)
    })

    test("tick move onto equal ticks", () => {
      const { actual, reference, ids } = setup()
      const updates = ids.map((id) => ({ id, tick: (id * 7) % 50 }))
      actual.updateMany(updates)
      updates.forEach((u) => reference.update(u.id, u))
      expectConsistent(actual, reference)
    })

    test("remove", () => {
      const { actual, reference, ids } = setup()
      actual.removeMany(ids)
      ids.forEach((id) => reference.remove(id))
      expectConsistent(actual, reference)
    })

    test("add", () => {
      const { actual, reference, ids } = setup()
      const items = ids.map((id, i) => ({
        id: 10_000 + i,
        tick: (id * 7) % 120,
        value: 9,
      }))
      actual.addMany(items)
      items.forEach((item) => reference.add(item))
      expectConsistent(actual, reference)
    })
  })

  describe("defined behaviour", () => {
    const create = () =>
      new OrderedArray<Item>(
        [
          { id: 1, tick: 10, value: 0 },
          { id: 2, tick: 20, value: 0 },
          { id: 3, tick: 20, value: 0 },
          { id: 4, tick: 30, value: 0 },
        ],
        (item) => item.tick,
      )

    test("missing update ids are ignored", () => {
      const array = create()
      const before = [...array.getArray()]
      array.updateMany([
        { id: 99, value: 1 },
        { id: 2, value: 5 },
      ])
      expect(array.getArray().map((e) => e.id)).toEqual([1, 2, 3, 4])
      expect(array.get(2)?.value).toBe(5)
      expect(array.get(99)).toBeUndefined()
      expect(array.getArray()[0]).toBe(before[0])
    })

    test("duplicate update ids are merged in order", () => {
      const array = create()
      array.updateMany([
        { id: 2, tick: 40 },
        { id: 2, value: 7 },
        { id: 2, tick: 5 },
      ])
      expect(array.getArray().map((e) => e.id)).toEqual([2, 1, 3, 4])
      expect(array.get(2)).toEqual({ id: 2, tick: 5, value: 7 })
    })

    test("equal ticks are ordered by id regardless of update order", () => {
      const array = create()
      array.updateMany([
        { id: 4, tick: 20 },
        { id: 1, tick: 20 },
      ])
      expect(array.getArray().map((e) => e.id)).toEqual([1, 2, 3, 4])
    })

    test("update keeps the id of the element", () => {
      const array = create()
      array.update(2, { id: 42, value: 1 } as Partial<Item>)
      expect(array.get(2)).toEqual({ id: 2, tick: 20, value: 1 })
      expect(array.get(42)).toBeUndefined()
    })

    test("missing and repeated remove ids are ignored", () => {
      const array = create()
      array.removeMany([3, 99, 3, 1])
      expect(array.getArray().map((e) => e.id)).toEqual([2, 4])
      expect(array.get(1)).toBeUndefined()
      expect(array.get(3)).toBeUndefined()
    })

    test("added elements are merged by tick, then id", () => {
      const array = create()
      array.addMany([
        { id: 6, tick: 20, value: 1 },
        { id: 0, tick: 20, value: 1 },
        { id: 5, tick: 10, value: 1 },
      ])
      expect(array.getArray().map((e) => e.id)).toEqual([1, 5, 0, 2, 3, 6, 4])
    })

    test("empty batches do not touch the array", () => {
      const array = create()
      let changes = 0
      observe(array.getArray() as IObservableArray<Item>, () => changes++)
      array.updateMany([])
      array.removeMany([])
      array.addMany([])
      array.updateMany([{ id: 99, value: 1 }])
      array.removeMany([99])
      expect(changes).toBe(0)
    })

    test("an element reachable by id but missing from the array is never confused with another element", () => {
      const array = create()
      // simulate an inconsistent lookup map entry (e.g. external corruption)
      const map = (array as unknown as { lookupMap: Map<number, Item> })
        .lookupMap
      map.set(77, { id: 77, tick: 25, value: 0 })
      array.update(77, { value: 1 })
      expect(array.getArray().map((e) => e.id)).toEqual([1, 2, 3, 4])
      array.updateMany([
        { id: 77, value: 2 },
        { id: 1, value: 3 },
      ])
      expect(array.getArray().map((e) => e.id)).toEqual([1, 2, 3, 4])
      expect(array.get(1)?.value).toBe(3)
      array.remove(77)
      expect(array.getArray().map((e) => e.id)).toEqual([1, 2, 3, 4])
      expect(array.get(77)).toBeUndefined()
    })
  })

  describe("generated ids", () => {
    test("createMany generates the same ids and order as repeated create", () => {
      const batch = new TickOrderedArray<Item>()
      const sequential = new TickOrderedArray<Item>()
      const reference = new SequentialReference<Item>([], (e) => e.tick)
      const elements = [5, 3, 5, 0, 3, 9, 5].map((tick, i) => ({
        tick,
        value: i,
      }))
      const created = batch.createMany(elements)
      const createdSequentially = elements.map((e) => sequential.create(e))
      elements.forEach((e) => reference.create(e))
      expect(created).toEqual(createdSequentially)
      expect(created.map((e) => e.id)).toEqual([0, 1, 2, 3, 4, 5, 6])
      expect(batch.getArray()).toEqual(sequential.getArray())
      expectConsistent(batch, reference)
      // returned objects are the stored objects
      for (const e of created) {
        expect(batch.get(e.id)).toBe(e)
      }
    })
  })

  describe("observability", () => {
    const createLarge = () => {
      const items: Item[] = []
      for (let i = 0; i < 200; i++) {
        items.push(Object.freeze({ id: i, tick: Math.floor(i / 2), value: 0 }))
      }
      return new OrderedArray<Item>(items, (item) => item.tick)
    }

    test("updates replace changed elements with new objects and keep the others", () => {
      const array = createLarge()
      const before = [...array.getArray()]
      runInAction(() =>
        array.updateMany([
          { id: 10, value: 1 }, // in place
          { id: 11, tick: 150 }, // moved
          ...Array.from({ length: 40 }, (_, i) => ({
            id: 100 + i,
            value: 2,
          })),
        ]),
      )
      const after = array.getArray()
      expect(array.get(10)).not.toBe(before[10])
      expect(array.get(11)).not.toBe(before[11])
      expect(before[10]).toEqual({ id: 10, tick: 5, value: 0 })
      expect(before[11]).toEqual({ id: 11, tick: 5, value: 0 })
      expect(after.find((e) => e.id === 0)).toBe(before[0])
      expect(after.find((e) => e.id === 99)).toBe(before[99])
    })

    test.each([
      ["small in-place update", [{ id: 3, value: 1 }]],
      ["small move", [{ id: 3, tick: 70 }]],
      [
        "large in-place update",
        Array.from({ length: 50 }, (_, i) => ({ id: i * 2, value: 1 })),
      ],
      [
        "large move",
        Array.from({ length: 50 }, (_, i) => ({ id: i * 2, tick: 99 - i })),
      ],
    ])("a reaction observes %s once per batch", (_, updates) => {
      const array = createLarge()
      let runs = 0
      let seen: Item[] = []
      const dispose = reaction(
        () => array.getArray().map((e) => e),
        (items) => {
          runs++
          seen = items
        },
      )
      runInAction(() => array.updateMany(updates))
      dispose()
      expect(runs).toBe(1)
      for (const u of updates) {
        expect(seen.find((e) => e.id === u.id)).toBe(array.get(u.id))
      }
    })

    test("distant moved regions are spliced separately, nearby ones together", () => {
      const items: Item[] = []
      for (let i = 0; i < 3000; i++) {
        items.push({ id: i, tick: i, value: 0 })
      }
      const array = new OrderedArray<Item>(items, (item) => item.tick)
      const reference = new SequentialReference<Item>(
        items.map((item) => ({ ...item })),
        (item) => item.tick,
      )
      const changes: { type: string; index: number }[] = []
      const dispose = observe(
        array.getArray() as IObservableArray<Item>,
        (change) => changes.push({ type: change.type, index: change.index }),
      )
      const updates = [
        // three nearby moves -> one region
        ...[100, 105, 110].map((id) => ({ id, tick: id + 12.5 })),
        // six distant moves (300 slots apart) -> one region each
        ...Array.from({ length: 6 }, (_, i) => ({
          id: 1000 + i * 300,
          tick: 1000 + i * 300 - 3.5,
        })),
      ]
      runInAction(() => array.updateMany(updates))
      dispose()
      updates.forEach((u) => reference.update(u.id, u))
      expectConsistent(array, reference)
      expect(changes.length).toBe(7)
      expect(changes.every((c) => c.type === "splice")).toBe(true)
    })

    test.each([
      ["remove", 100, 100],
      ["remove", 150, 1],
      ["add", 100, 100],
      ["add", 150, 1],
    ] as const)("scattered %s of %i elements: one splice per distant region, or one splice beyond the limit", (type, count, expectedChanges) => {
      const items: Item[] = []
      for (let i = 0; i < 40_000; i++) {
        items.push({ id: i, tick: i, value: 0 })
      }
      const array = new OrderedArray<Item>(items, (item) => item.tick)
      const reference = new SequentialReference<Item>(
        items.map((item) => ({ ...item })),
        (item) => item.tick,
      )
      const changes: string[] = []
      const dispose = observe(
        array.getArray() as IObservableArray<Item>,
        (change) => changes.push(change.type),
      )
      const spacing = Math.floor(40_000 / count)
      if (type === "remove") {
        const ids = Array.from({ length: count }, (_, i) => i * spacing + 7)
        runInAction(() => array.removeMany(ids))
        ids.forEach((id) => reference.remove(id))
      } else {
        const added = Array.from({ length: count }, (_, i) => ({
          id: 100_000 + i,
          tick: (count - i) * spacing + 0.5,
          value: 1,
        }))
        runInAction(() => array.addMany(added))
        added.forEach((item) => reference.add(item))
      }
      dispose()
      expectConsistent(array, reference)
      expect(changes.length).toBe(expectedChanges)
    })

    test("batches that touch most of the array emit a single array change", () => {
      const array = createLarge()
      expect(isObservableArray(array.getArray())).toBe(true)
      const changes: string[] = []
      const dispose = observe(
        array.getArray() as IObservableArray<Item>,
        (change) => changes.push(change.type),
      )
      runInAction(() => {
        array.updateMany(
          Array.from({ length: 50 }, (_, i) => ({ id: i * 3, value: 1 })),
        )
        array.updateMany(
          Array.from({ length: 50 }, (_, i) => ({ id: i * 3, tick: 3 + i })),
        )
        array.removeMany(Array.from({ length: 50 }, (_, i) => i * 2))
        array.addMany(
          Array.from({ length: 50 }, (_, i) => ({
            id: 1000 + i,
            tick: i,
            value: 0,
          })),
        )
      })
      dispose()
      expect(changes).toEqual(["splice", "splice", "splice", "splice"])
    })
  })
})
