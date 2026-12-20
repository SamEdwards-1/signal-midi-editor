import { isObservableArray, makeObservable, observable } from "mobx"
import { createModelSchema, list, mapAsArray, primitive } from "serializr"
import { pojo } from "../pojo"

/**
 * Batches up to this size locate their elements by binary search on the
 * observable array itself. Larger batches search a plain snapshot instead,
 * which is cheaper than reading the observable array proxy many times.
 */
const SMALL_BATCH_SIZE = 16

/**
 * Updates that keep their ordering key are written in place (one O(1) write
 * per element) when the batch is small or touches at most 1/IN_PLACE_RATIO
 * of the array; otherwise the touched region is rebuilt and spliced once.
 */
const IN_PLACE_RATIO = 32

/**
 * Changed regions of a batch that are at most this many elements apart are
 * rebuilt together with one splice; regions further apart are spliced
 * separately so that a scattered selection does not copy the whole array.
 */
const SEGMENT_MERGE_GAP = 256

/**
 * Batches that change the element count (add / remove) shift the rest of the
 * array once per splice, so when they would need more separate splices than
 * this they are applied as one rebuilt region instead, bounding the cost to
 * one pass over the touched span.
 */
const SEPARATE_SPLICE_LIMIT = 128

interface PendingUpdate<T> {
  readonly original: T
  next: T
}

interface Change<T> {
  /** position of the original element in the array, or -1 for an insertion */
  readonly index: number
  /** replacement or inserted element, or null to remove the element */
  readonly next: T | null
  /** whether `next` has to be (re)positioned by its ordering key */
  readonly moves: boolean
}

/** A region of the array that is rebuilt and spliced as a unit. */
interface Segment<T> {
  start: number
  end: number
  readonly changes: Change<T>[]
}

/**
 * A class that efficiently maintains array order using a key extractor
 *
 * Elements are ordered by key (ascending, or descending when `descending` is
 * set) and then by ascending id, so that elements with equal keys keep a
 * stable order. Elements are treated as immutable: updates replace the element
 * with a new object instead of mutating it.
 */
export class OrderedArray<
  T extends { id: number },
  K extends number | string = number,
> {
  private readonly lookupMap: Map<number, T>
  private _mutationCount = 0

  constructor(
    readonly array: T[],
    private readonly keyExtractor: (item: T) => K,
    private readonly descending: boolean = false,
    private readonly generateId: () => number = () => Math.random() * 1000000,
  ) {
    this.lookupMap = new Map(array.map((item) => [item.id, item]))
    this.sort()

    makeObservable(this, {
      array: observable.shallow,
    })
  }

  getArray(): readonly T[] {
    return this.array
  }

  /**
   * Number of mutating operations (add/remove/update and their batch
   * variants) that changed the array of this instance. Calls that change
   * nothing (unknown ids, empty batches) do not count. Lets owners detect
   * whether an operation changed anything without comparing contents.
   * Runtime-only: not observable and not serialized.
   */
  get mutationCount(): number {
    return this._mutationCount
  }

  /**
   * Get an element by its id in O(1) time
   */
  get(id: number): T | undefined {
    return this.lookupMap.get(id)
  }

  /**
   * Compare elements by key (honouring `descending`) and then by id.
   */
  private compare(a: T, b: T): number {
    const keyA = this.keyExtractor(a)
    const keyB = this.keyExtractor(b)
    if (keyA !== keyB) {
      const comparison = keyA < keyB ? -1 : keyA > keyB ? 1 : 0
      if (comparison !== 0) {
        return this.descending ? -comparison : comparison
      }
    }
    return a.id - b.id
  }

  private findInsertionIndex(element: T): number {
    let low = 0
    let high = this.array.length - 1

    while (low <= high) {
      const mid = (low + high) >>> 1
      const comparison = this.compare(element, this.array[mid])

      if (comparison < 0) {
        high = mid - 1
      } else if (comparison > 0) {
        low = mid + 1
      } else {
        return mid
      }
    }

    return low
  }

  /** First index whose element is not ordered before `element`. */
  private lowerBound(source: readonly T[], element: T): number {
    let low = 0
    let high = source.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (this.compare(source[mid], element) < 0) {
        low = mid + 1
      } else {
        high = mid
      }
    }
    return low
  }

  /**
   * Find the position of `element` (an object from the lookup map) in
   * `source` by binary search on its key and id. Returns -1 when the element
   * is not in the array.
   *
   * If the slot holds a different object with the same key and id (for
   * example after the lookup map was restored from JSON), that slot is
   * returned. If the array order was broken by an external mutation, falls
   * back to a linear identity search.
   */
  private locate(source: readonly T[], element: T): number {
    let low = 0
    let high = source.length - 1
    while (low <= high) {
      const mid = (low + high) >>> 1
      const comparison = this.compare(element, source[mid])
      if (comparison < 0) {
        high = mid - 1
      } else if (comparison > 0) {
        low = mid + 1
      } else {
        if (source[mid] === element) {
          return mid
        }
        // duplicate ids: prefer the identical object among equal neighbours
        for (
          let i = mid - 1;
          i >= 0 && this.compare(element, source[i]) === 0;
          i--
        ) {
          if (source[i] === element) {
            return i
          }
        }
        for (
          let i = mid + 1;
          i < source.length && this.compare(element, source[i]) === 0;
          i++
        ) {
          if (source[i] === element) {
            return i
          }
        }
        return mid
      }
    }
    return source.indexOf(element)
  }

  /**
   * Replace `deleteCount` elements at `start` with `items` as a single
   * observable change.
   */
  private spliceArray(start: number, deleteCount: number, items: T[]) {
    const array = this.array
    if (isObservableArray(array)) {
      array.spliceWithArray(start, deleteCount, items)
      return
    }
    // plain array: avoid spreading a large argument list
    const tail = array.slice(start + deleteCount)
    array.length = start
    for (const item of items) {
      array.push(item)
    }
    for (const item of tail) {
      array.push(item)
    }
  }

  /**
   * Apply changes (at most one per index; insertions have index -1).
   *
   * Every change covers the slot of its element and, for an element that
   * has to be positioned by key, the slots up to its destination (an
   * insertion covers just its destination). Overlapping regions, and regions
   * at most SEGMENT_MERGE_GAP slots apart, form segments; each segment is
   * rebuilt by merging the positioned elements into its remaining elements
   * and spliced in with a single observable change. A positioned element
   * always lands in its own segment, so segments are independent.
   */
  private applyChanges(
    source: readonly T[],
    changes: readonly Change<T>[],
    preservesCount: boolean,
  ) {
    const regions = changes.map((change) => {
      if (!change.moves || change.next === null) {
        return { start: change.index, end: change.index + 1, change }
      }
      const destination = this.lowerBound(source, change.next)
      if (change.index < 0) {
        return { start: destination, end: destination, change }
      }
      return {
        start: Math.min(change.index, destination),
        end: Math.max(change.index + 1, destination),
        change,
      }
    })
    // stable: insertions with the same destination keep their order
    regions.sort((a, b) => a.start - b.start)

    let segments: Segment<T>[] = []
    let current: Segment<T> | undefined
    for (const { start, end, change } of regions) {
      if (current !== undefined && start <= current.end + SEGMENT_MERGE_GAP) {
        current.end = Math.max(current.end, end)
        current.changes.push(change)
      } else {
        current = { start, end, changes: [change] }
        segments.push(current)
      }
    }
    if (!preservesCount && segments.length > SEPARATE_SPLICE_LIMIT) {
      segments = [
        {
          start: segments[0].start,
          end: segments[segments.length - 1].end,
          changes: segments.flatMap((segment) => segment.changes),
        },
      ]
    }

    // right to left, so that the indices of earlier segments stay valid
    for (let s = segments.length - 1; s >= 0; s--) {
      this.rebuildSegment(source, segments[s])
    }
  }

  private rebuildSegment(source: readonly T[], segment: Segment<T>) {
    const { start, end } = segment
    // changes of existing slots, in slot order
    const changes = segment.changes.filter((change) => change.index >= 0)
    if (changes.length > 1) {
      changes.sort((a, b) => a.index - b.index)
    }
    // elements to position by key (stable sort keeps insertion order on ties)
    const movers: T[] = []
    for (const change of segment.changes) {
      if (change.moves && change.next !== null) {
        movers.push(change.next)
      }
    }
    if (movers.length > 1) {
      movers.sort((a, b) => this.compare(a, b))
    }

    // read the window once instead of indexing the observable array per item
    const isLive = source === this.array
    const window = isLive ? this.array.slice(start, end) : source
    const offset = isLive ? start : 0

    const result: T[] = []
    let moverIndex = 0
    let changeIndex = 0
    for (let i = start; i < end; i++) {
      let item: T
      if (changeIndex < changes.length && changes[changeIndex].index === i) {
        const change = changes[changeIndex++]
        if (change.next === null || change.moves) {
          continue
        }
        item = change.next
      } else {
        item = window[i - offset]
      }
      while (
        moverIndex < movers.length &&
        this.compare(movers[moverIndex], item) <= 0
      ) {
        result.push(movers[moverIndex++])
      }
      result.push(item)
    }
    while (moverIndex < movers.length) {
      result.push(movers[moverIndex++])
    }

    this.spliceArray(start, end - start, result)
  }

  /** Sort changes by index and drop entries that resolve to the same slot. */
  private static normalizeChanges<T>(changes: Change<T>[]): Change<T>[] {
    changes.sort((a, b) => a.index - b.index)
    return changes.filter(
      (change, i) => i === 0 || change.index !== changes[i - 1].index,
    )
  }

  add(element: T): ReadonlyArray<T> {
    const insertionIndex = this.findInsertionIndex(element)
    this.spliceArray(insertionIndex, 0, [element])
    this.lookupMap.set(element.id, element)
    this._mutationCount++
    return this.array
  }

  /**
   * Insert several elements with sorted merges (one splice per region of
   * the array they land in). The result is the same as calling `add()` for
   * each element in order.
   */
  addMany(elements: readonly T[]): ReadonlyArray<T> {
    if (elements.length <= 1) {
      if (elements.length === 1) {
        this.add(elements[0])
      }
      return this.array
    }

    const source =
      elements.length <= SMALL_BATCH_SIZE ? this.array : this.array.slice()
    // Reversed input: among elements with the same key and id the later one
    // comes first, as with repeated add().
    const changes: Change<T>[] = []
    for (let i = elements.length - 1; i >= 0; i--) {
      changes.push({ index: -1, next: elements[i], moves: true })
    }
    this.applyChanges(source, changes, false)
    for (const element of elements) {
      this.lookupMap.set(element.id, element)
    }
    this._mutationCount++
    return this.array
  }

  create(element: Omit<T, "id">): T {
    const newElement = { ...element, id: this.generateId() } as T
    this.add(newElement)
    return newElement
  }

  /**
   * Create several elements, generating their ids in order.
   * The result is the same as calling `create()` for each element in order.
   */
  createMany(elements: readonly Omit<T, "id">[]): T[] {
    const newElements = elements.map(
      (element) => ({ ...element, id: this.generateId() }) as T,
    )
    this.addMany(newElements)
    return newElements
  }

  remove(id: number): ReadonlyArray<T> {
    return this.removeMany([id])
  }

  /**
   * Remove the elements with the given ids in a single pass.
   * Unknown and repeated ids are ignored.
   */
  removeMany(ids: Iterable<number>): ReadonlyArray<T> {
    const originals = new Map<number, T>()
    for (const id of ids) {
      const original = this.lookupMap.get(id)
      if (original !== undefined) {
        originals.set(id, original)
      }
    }
    if (originals.size === 0) {
      return this.array
    }

    const source =
      originals.size <= SMALL_BATCH_SIZE ? this.array : this.array.slice()
    const changes: Change<T>[] = []
    for (const original of originals.values()) {
      const index = this.locate(source, original)
      if (index >= 0) {
        changes.push({ index, next: null, moves: false })
      }
    }
    if (changes.length > 0) {
      this.applyChanges(source, OrderedArray.normalizeChanges(changes), false)
      this._mutationCount++
    }
    for (const id of originals.keys()) {
      this.lookupMap.delete(id)
    }
    return this.array
  }

  /**
   * Replace the element with a copy merged with `updatedElement`.
   * The id of the element is kept. Unknown ids are ignored.
   */
  update(id: number, updatedElement: Partial<T>): ReadonlyArray<T> {
    const original = this.lookupMap.get(id)
    if (original === undefined) {
      return this.array
    }
    return this.applyUpdates([
      { original, next: { ...original, ...updatedElement, id: original.id } },
    ])
  }

  /**
   * Apply several partial updates in a single pass.
   *
   * The result is the same as calling `update(u.id, u)` for each update in
   * order: unknown ids are ignored and repeated ids are merged in order.
   * Every updated element is replaced with a new object; elements whose key
   * is unchanged keep their position.
   */
  updateMany(
    updates: readonly (Partial<T> & { id: number })[],
  ): ReadonlyArray<T> {
    const pending = new Map<number, PendingUpdate<T>>()
    for (const update of updates) {
      const entry = pending.get(update.id)
      if (entry !== undefined) {
        entry.next = { ...entry.next, ...update }
        continue
      }
      const original = this.lookupMap.get(update.id)
      if (original !== undefined) {
        pending.set(update.id, {
          original,
          next: { ...original, ...update },
        })
      }
    }
    return this.applyUpdates(Array.from(pending.values()))
  }

  /** Replace each `original` element (if present) with its `next` element. */
  private applyUpdates(updates: readonly PendingUpdate<T>[]): ReadonlyArray<T> {
    if (updates.length === 0) {
      return this.array
    }

    const isSmall = updates.length <= SMALL_BATCH_SIZE
    const source = isSmall ? this.array : this.array.slice()
    let changes: Change<T>[] = []
    let hasMoves = false
    for (const { original, next } of updates) {
      const index = this.locate(source, original)
      if (index < 0) {
        // the lookup map refers to an element that is not in the array
        continue
      }
      const moves = this.keyExtractor(original) !== this.keyExtractor(next)
      hasMoves = hasMoves || moves
      changes.push({ index, next, moves })
    }
    if (changes.length === 0) {
      return this.array
    }
    changes = OrderedArray.normalizeChanges(changes)

    if (
      !hasMoves &&
      (isSmall || changes.length * IN_PLACE_RATIO <= source.length)
    ) {
      // keys are unchanged, so positions are too: replace in place
      for (const { index, next } of changes) {
        this.array[index] = next as T
      }
    } else {
      // updates keep the element count, so distant regions can be spliced
      // separately without shifting the rest of the array
      this.applyChanges(source, changes, true)
    }
    for (const { next } of changes) {
      if (next !== null) {
        this.lookupMap.set(next.id, next)
      }
    }
    this._mutationCount++
    return this.array
  }

  private sort(): void {
    this.array.sort((a, b) => this.compare(a, b))
  }
}

createModelSchema(OrderedArray, {
  array: list(pojo),
  descending: primitive(),
  lookupMap: mapAsArray(pojo, "id"),
})
