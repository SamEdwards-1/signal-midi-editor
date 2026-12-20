import {
  EventSystem,
  EventSystemContext,
  Renderer,
  RendererContext,
  Transform,
  TransformContext,
} from "@ryohey/webgl-react"
import { NoteEvent, TrackEvent } from "@signal-app/core"
import { act, render } from "@testing-library/react"
import { mat4 } from "gl-matrix"
import { FC, ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { KeyTransform } from "../../../entities/transform/KeyTransform"
import { NoteCoordTransform } from "../../../entities/transform/NoteCoordTransform"
import { TickTransform } from "../../../entities/transform/TickTransform"
import { StableTransform } from "../../GLNodes/StableTransform"
import { Notes } from "./Notes"

// A tiny external store standing in for the jotai/mobx stores so that the
// mocked hooks subscribe (and re-render) exactly like the real ones do.
const mock = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const state = {
    events: [] as unknown[],
    selectedNoteIds: [] as number[],
    transform: null as unknown,
    isRhythmTrack: false,
    mouseMode: "pencil" as "pencil" | "selection",
  }
  return {
    state,
    set(patch: Partial<typeof state>) {
      Object.assign(state, patch)
      for (const l of listeners) l()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    removeEvent: vi.fn(),
    hitAreaRenders: 0,
    useNotesRuns: 0,
    bufferUploads: 0,
    uploadedNotes: 0,
    GLNode: null as unknown as (props: {
      buffer: unknown[]
      uniforms: object
      zIndex?: number
    }) => null,
    gestures: {
      left: vi.fn(),
      center: vi.fn(),
      right: vi.fn(),
      add: vi.fn(),
      remove: vi.fn(),
    },
  }
})

vi.mock("@ryohey/webgl-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ryohey/webgl-react")>()
  const { Component } = await vi.importActual<typeof import("react")>("react")

  type GLNodeProps = { buffer: unknown[]; uniforms: object; zIndex?: number }

  // Same update rule as webgl-react's GLNodeInternal, which re-uploads the
  // whole buffer (NoteBuffer.update + bufferData) whenever the buffer,
  // uniforms or zIndex prop changes. jsdom has no WebGL, so count instead.
  class GLNode extends Component<GLNodeProps> {
    override shouldComponentUpdate(next: GLNodeProps) {
      return (
        this.props.buffer !== next.buffer ||
        this.props.uniforms !== next.uniforms ||
        this.props.zIndex !== next.zIndex
      )
    }
    override componentDidMount() {
      this.upload()
    }
    override componentDidUpdate() {
      this.upload()
    }
    private upload() {
      mock.bufferUploads++
      mock.uploadedNotes += this.props.buffer.length
    }
    override render() {
      return null
    }
  }
  mock.GLNode = GLNode as unknown as typeof mock.GLNode

  return {
    ...actual,
    GLNode,
    // Count HitArea renders while delegating to the real implementation
    HitArea: (props: Parameters<typeof actual.HitArea>[0]) => {
      mock.hitAreaRenders++
      return actual.HitArea(props)
    },
  }
})

// The real NoteLabels loads a font texture through WebGL; keep only what
// matters here: a GLNode with the note buffer and per-render uniforms.
vi.mock("./NoteLabels", async () => {
  const { createElement } =
    await vi.importActual<typeof import("react")>("react")
  const { useTransform } = await vi.importActual<
    typeof import("@ryohey/webgl-react")
  >("@ryohey/webgl-react")
  return {
    NoteLabels: ({ rects, zIndex }: { rects: unknown[]; zIndex?: number }) => {
      const projectionMatrix = useTransform()
      return createElement(mock.GLNode, {
        buffer: rects,
        uniforms: { projectionMatrix },
        zIndex,
      })
    },
  }
})

// Like the real hook, this returns new color vectors on every call
vi.mock("../../../hooks/useNoteColor", () => ({
  useNoteColor: () => ({
    borderColor: [0, 0, 0, 1],
    inactiveColor: [1, 1, 1, 1],
    activeColor: [0, 0, 1, 1],
    selectedColor: [1, 0, 0, 1],
  }),
}))

vi.mock("../../../hooks/useSettings", () => ({
  useSettings: () => ({ showNoteLabels: true }),
}))

vi.mock("../../../hooks/usePianoRoll", async () => {
  const { useSyncExternalStore } =
    await vi.importActual<typeof import("react")>("react")
  const use = <T,>(get: () => T) => useSyncExternalStore(mock.subscribe, get)
  return {
    usePianoRoll: () => ({
      get mouseMode() {
        return use(() => mock.state.mouseMode)
      },
      get selectedNoteIds() {
        return use(() => mock.state.selectedNoteIds)
      },
      get selectedTrackId() {
        return 1
      },
      get selectedTrack() {
        // Like the real getter, this doesn't subscribe to the drum mode
        return { isRhythmTrack: mock.state.isRhythmTrack }
      },
      get transform() {
        return use(() => mock.state.transform)
      },
    }),
  }
})

vi.mock("../../../hooks/useTrack", async () => {
  const { useSyncExternalStore } =
    await vi.importActual<typeof import("react")>("react")
  return {
    useTrack: () => ({
      get isRhythmTrack() {
        return useSyncExternalStore(
          mock.subscribe,
          () => mock.state.isRhythmTrack,
        )
      },
      removeEvent: mock.removeEvent,
    }),
  }
})

vi.mock("../../../hooks/useEventView", async () => {
  const { useSyncExternalStore } =
    await vi.importActual<typeof import("react")>("react")
  return {
    useEventView: () => {
      // useNotes calls this exactly once per run
      mock.useNotesRuns++
      return useSyncExternalStore(mock.subscribe, () => mock.state.events)
    },
  }
})

// Like the real gesture hooks, each call returns a fresh object.
vi.mock("../MouseHandler/gestures/useDragNoteEdgeGesture", () => ({
  useDragNoteLeftGesture: () => ({ onMouseDown: mock.gestures.left }),
  useDragNoteCenterGesture: () => ({ onMouseDown: mock.gestures.center }),
  useDragNoteRightGesture: () => ({ onMouseDown: mock.gestures.right }),
}))
vi.mock("../MouseHandler/gestures/useAddNoteToSelectionGesture", () => ({
  useAddNoteToSelectionGesture: () => ({ onMouseDown: mock.gestures.add }),
}))
vi.mock("../MouseHandler/gestures/useRemoveNoteFromSelectionGesture", () => ({
  useRemoveNoteFromSelectionGesture: () => ({
    onMouseDown: mock.gestures.remove,
  }),
}))

const NOTE_COUNT = 200

const createTransform = (pixelsPerTick = 0.1, pixelsPerKey = 10) =>
  new NoteCoordTransform(
    new TickTransform(pixelsPerTick),
    new KeyTransform(pixelsPerKey, 127),
  )

const createNote = (id: number): NoteEvent => ({
  id,
  type: "channel",
  subtype: "note",
  tick: id * 120,
  duration: 100,
  noteNumber: 40 + (id % 40),
  velocity: 100,
})

// Mimics EventView: every recomputation clones the events (toJS)
const cloneEvents = (events: readonly unknown[]) =>
  (events as TrackEvent[]).map((e) => ({ ...e }))

const editNote = (id: number, patch: Partial<NoteEvent>) =>
  cloneEvents(mock.state.events).map((e) =>
    e.id === id ? { ...e, ...patch } : e,
  )

type HitAreaData = Parameters<EventSystem["addHitArea"]>[0]

class FakeEventSystem {
  readonly hitAreas = new Map<string, HitAreaData>()
  addCount = 0
  addHitArea(hitArea: HitAreaData) {
    this.addCount++
    this.hitAreas.set(hitArea.id, hitArea)
  }
  removeHitArea(id: string) {
    this.hitAreas.delete(id)
  }
}

type TransformComponent = FC<{ matrix: mat4; children: ReactNode }>

const rootMatrix = mat4.create()
const initialScrollMatrix = mat4.create()

// Mirrors the note layer of PianoRollCanvas
const Harness: FC<{
  renderer: Renderer
  eventSystem: FakeEventSystem
  scrollMatrix: mat4
  TransformComponent: TransformComponent
  frame: number
}> = ({ renderer, eventSystem, scrollMatrix, TransformComponent }) => (
  <RendererContext.Provider value={renderer}>
    <EventSystemContext.Provider value={eventSystem as unknown as EventSystem}>
      <TransformContext.Provider value={rootMatrix}>
        <TransformComponent matrix={scrollMatrix}>
          <Notes zIndex={3} />
        </TransformComponent>
      </TransformContext.Provider>
    </EventSystemContext.Provider>
  </RendererContext.Provider>
)

function setup(TransformComponent: TransformComponent = StableTransform) {
  // GLFallback renders the WebGL2 note layer for this fake context
  const renderer = { gl: new WebGL2RenderingContext() } as unknown as Renderer
  const eventSystem = new FakeEventSystem()
  const getRect = vi.spyOn(NoteCoordTransform.prototype, "getRect")
  const getDrumRect = vi.spyOn(NoteCoordTransform.prototype, "getDrumRect")
  let frame = 0
  let scrollMatrix = initialScrollMatrix

  const element = () => (
    <Harness
      renderer={renderer}
      eventSystem={eventSystem}
      scrollMatrix={scrollMatrix}
      TransformComponent={TransformComponent}
      frame={frame}
    />
  )
  const view = render(element())

  const counts = () => ({
    useNotesRuns: mock.useNotesRuns,
    rectDerivations: getRect.mock.calls.length + getDrumRect.mock.calls.length,
    hitAreaRenders: mock.hitAreaRenders,
    hitAreaRegistrations: eventSystem.addCount,
    glBufferUploads: mock.bufferUploads,
    glUploadedNotes: mock.uploadedNotes,
  })

  return {
    eventSystem,
    getRect,
    getDrumRect,
    // Re-render the parent like PianoRollCanvas does on every cursor move
    rerenderParent(nextScrollMatrix = scrollMatrix) {
      scrollMatrix = nextScrollMatrix
      frame++
      act(() => view.rerender(element()))
    },
    measure(fn: () => void) {
      const before = counts()
      fn()
      const after = counts()
      return {
        useNotesRuns: after.useNotesRuns - before.useNotesRuns,
        rectDerivations: after.rectDerivations - before.rectDerivations,
        hitAreaRenders: after.hitAreaRenders - before.hitAreaRenders,
        hitAreaRegistrations:
          after.hitAreaRegistrations - before.hitAreaRegistrations,
        glBufferUploads: after.glBufferUploads - before.glBufferUploads,
        glUploadedNotes: after.glUploadedNotes - before.glUploadedNotes,
      }
    },
    // Hit areas of a note, found by the bounds they cover
    hitAreasOf(rect: { x: number; y: number; width: number }) {
      const areas = [...eventSystem.hitAreas.values()].filter(
        (a) =>
          a.bounds.y === rect.y &&
          a.bounds.x >= rect.x - 1e-6 &&
          a.bounds.x + a.bounds.width <= rect.x + rect.width + 1e-6,
      )
      const byCursor = (cursor: string) => {
        const area = areas.find((a) => a.cursor === cursor)
        if (area === undefined) {
          throw new Error(`no ${cursor} hit area at ${JSON.stringify(rect)}`)
        }
        return area
      }
      return {
        count: areas.length,
        left: byCursor("w-resize"),
        center: byCursor("move"),
        right: byCursor("e-resize"),
      }
    },
    unmount: () => view.unmount(),
  }
}

type Harnessed = ReturnType<typeof setup>

const update = (patch: Partial<typeof mock.state>) => act(() => mock.set(patch))

const mouseEvent = (init: {
  button?: number
  buttons?: number
  shiftKey?: boolean
}) =>
  ({
    button: 0,
    buttons: 0,
    shiftKey: false,
    ...init,
    stopPropagation: vi.fn(),
  }) as unknown as MouseEvent & { stopPropagation: ReturnType<typeof vi.fn> }

function runScenarios(h: Harnessed, initialNotes: NoteEvent[]) {
  const results: Record<string, ReturnType<Harnessed["measure"]>> = {}
  const run = (name: string, fn: () => void) => {
    results[name] = h.measure(fn)
  }

  run("10 unrelated parent renders (playback cursor)", () => {
    for (let i = 0; i < 10; i++) h.rerenderParent()
  })
  run("same-content snapshot", () =>
    update({ events: cloneEvents(mock.state.events) }),
  )
  run("select 1 note", () => update({ selectedNoteIds: [5] }))
  run("select all", () =>
    update({ selectedNoteIds: initialNotes.map((n) => n.id) }),
  )
  run("clear selection", () => update({ selectedNoteIds: [] }))
  run("edit 1 pitch", () => update({ events: editNote(7, { noteNumber: 90 }) }))
  run("edit 1 velocity", () =>
    update({ events: editNote(8, { velocity: 20 }) }),
  )
  run("edit 1 duration", () =>
    update({ events: editNote(9, { duration: 480 }) }),
  )
  run("pan (10 notes in/out + scroll)", () => {
    update({
      events: [
        ...cloneEvents(mock.state.events).slice(10),
        ...Array.from({ length: 10 }, (_, i) => createNote(NOTE_COUNT + i)),
      ],
    })
    h.rerenderParent(mat4.fromTranslation(mat4.create(), [-50, 0, 0]))
  })
  run("zoom (new transform)", () => update({ transform: createTransform(0.2) }))
  run("drum mode on", () => update({ isRhythmTrack: true }))
  return results
}

describe("Notes", () => {
  let initialNotes: NoteEvent[]

  beforeEach(() => {
    // jsdom has no WebGL; GLFallback only checks `instanceof` on the fake
    // context, and the GLNode mock above counts buffer uploads instead
    vi.stubGlobal("WebGL2RenderingContext", class {})
    initialNotes = Array.from({ length: NOTE_COUNT }, (_, i) => createNote(i))
    mock.state.events = initialNotes
    mock.state.selectedNoteIds = []
    mock.state.transform = createTransform()
    mock.state.isRhythmTrack = false
    mock.state.mouseMode = "pencil"
    mock.removeEvent.mockReset()
    for (const g of Object.values(mock.gestures)) g.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe("render work", () => {
    // Set PERF_REPORT=1 to print the tables
    it.each([
      ["webgl-react Transform", Transform],
      ["StableTransform", StableTransform],
    ] as const)("measures render work with %s", (name, TransformComponent) => {
      const h = setup(TransformComponent)
      const results = runScenarios(h, initialNotes)
      if (process.env.PERF_REPORT) {
        console.log(`Notes render work with ${name}, ${NOTE_COUNT} notes`)
        console.table(results)
      }
      h.unmount()

      // Geometry is never recomputed for unrelated renders, whatever the
      // transform component does
      expect(
        results["10 unrelated parent renders (playback cursor)"]
          .rectDerivations,
      ).toBe(0)
    })

    it("skips unchanged notes entirely", () => {
      const h = setup()
      const results = runScenarios(h, initialNotes)
      h.unmount()

      const nothing = {
        useNotesRuns: 0,
        rectDerivations: 0,
        hitAreaRenders: 0,
        hitAreaRegistrations: 0,
        glBufferUploads: 0,
        glUploadedNotes: 0,
      }
      expect(results["10 unrelated parent renders (playback cursor)"]).toEqual(
        nothing,
      )
      // useNotes runs, but returns the previous array
      expect(results["same-content snapshot"]).toEqual({
        ...nothing,
        useNotesRuns: 1,
      })
      // Neither geometry nor any hit area is touched; the note and label
      // buffers are uploaded once each for the new appearance
      const appearanceOnly = {
        ...nothing,
        useNotesRuns: 1,
        glBufferUploads: 2,
        glUploadedNotes: NOTE_COUNT * 2,
      }
      expect(results["select 1 note"]).toEqual(appearanceOnly)
      expect(results["select all"]).toEqual(appearanceOnly)
      expect(results["clear selection"]).toEqual(appearanceOnly)
      expect(results["edit 1 velocity"]).toEqual(appearanceOnly)
      // Only the edited note's geometry and hit areas are updated
      const oneNote = {
        ...appearanceOnly,
        rectDerivations: 1,
        hitAreaRenders: 3,
        hitAreaRegistrations: 3,
      }
      expect(results["edit 1 pitch"]).toEqual(oneNote)
      expect(results["edit 1 duration"]).toEqual(oneNote)
      // Only entering notes are derived. Scrolling changes the transform
      // context, so every hit area re-registers and the buffers are uploaded
      // again (both inherent to webgl-react).
      expect(results["pan (10 notes in/out + scroll)"].rectDerivations).toBe(10)
      // Everything is recomputed when the geometry inputs change
      expect(results["zoom (new transform)"]).toMatchObject({
        rectDerivations: NOTE_COUNT,
        hitAreaRegistrations: NOTE_COUNT * 3,
      })
      expect(results["drum mode on"]).toMatchObject({
        rectDerivations: NOTE_COUNT,
        hitAreaRegistrations: NOTE_COUNT * 3,
      })
    })
  })

  describe("geometry", () => {
    it("updates hit areas immediately on note edits", () => {
      const h = setup()
      const transform = mock.state.transform as NoteCoordTransform

      update({ events: editNote(7, { noteNumber: 90 }) })
      const moved = transform.getRect({ ...createNote(7), noteNumber: 90 })
      expect(h.hitAreasOf(moved).center.bounds.y).toBe(moved.y)

      update({ events: editNote(7, { duration: 960 }) })
      const resized = transform.getRect({
        ...createNote(7),
        noteNumber: 90,
        duration: 960,
      })
      const right = h.hitAreasOf(resized).right
      expect(right.bounds.x + right.bounds.width).toBeCloseTo(
        resized.x + resized.width,
      )

      update({ events: editNote(7, { tick: 50_000 }) })
      const shifted = transform.getRect({
        ...createNote(7),
        noteNumber: 90,
        duration: 960,
        tick: 50_000,
      })
      expect(h.hitAreasOf(shifted).left.bounds.x).toBe(shifted.x)
      h.unmount()
    })

    it("updates hit areas on transform and drum mode changes", () => {
      const h = setup()
      const note = initialNotes[3]

      const zoomed = createTransform(0.3, 14)
      update({ transform: zoomed })
      expect(h.hitAreasOf(zoomed.getRect(note)).count).toBe(3)

      update({ isRhythmTrack: true })
      const drumRect = zoomed.getDrumRect(note)
      const drumAreas = h.hitAreasOf(drumRect)
      expect(drumAreas.left.bounds.x).toBe(drumRect.x)
      expect(drumAreas.center.bounds.width).toBeCloseTo(
        drumRect.width - Math.min(drumRect.width / 3, 8) * 2,
      )

      update({ isRhythmTrack: false })
      expect(h.hitAreasOf(zoomed.getRect(note)).count).toBe(3)
      h.unmount()
    })

    it("does not render hit areas in selection mode", () => {
      const h = setup()
      expect(h.eventSystem.hitAreas.size).toBe(NOTE_COUNT * 3)
      update({ mouseMode: "selection" })
      expect(h.eventSystem.hitAreas.size).toBe(0)
      h.unmount()
    })
  })

  describe("interaction", () => {
    const rectOf = (note: NoteEvent) =>
      (mock.state.transform as NoteCoordTransform).getRect(note)

    it("splits each note into left, center and right zones", () => {
      const h = setup()
      const rect = rectOf(initialNotes[2])
      const edge = Math.min(rect.width / 3, 8)
      const { left, center, right } = h.hitAreasOf(rect)

      expect(left.bounds).toEqual({ ...rect, width: edge })
      expect(center.bounds).toEqual({
        ...rect,
        x: rect.x + edge,
        width: rect.width - edge * 2,
      })
      expect(right.bounds).toEqual({
        ...rect,
        x: rect.x + rect.width - edge,
        width: edge,
      })
      expect([left.zIndex, center.zIndex, right.zIndex]).toEqual([3, 3, 3])
      h.unmount()
    })

    it("starts the drag gesture of the clicked zone", () => {
      const h = setup()
      const { left, center, right } = h.hitAreasOf(rectOf(initialNotes[2]))

      const e1 = mouseEvent({})
      left.onMouseDown?.(e1)
      expect(mock.gestures.left).toHaveBeenCalledWith(e1, 2)
      expect(e1.stopPropagation).toHaveBeenCalled()

      const e2 = mouseEvent({})
      center.onMouseDown?.(e2)
      expect(mock.gestures.center).toHaveBeenCalledWith(e2, 2)

      const e3 = mouseEvent({})
      right.onMouseDown?.(e3)
      expect(mock.gestures.right).toHaveBeenCalledWith(e3, 2)

      expect(mock.gestures.add).not.toHaveBeenCalled()
      expect(mock.gestures.remove).not.toHaveBeenCalled()
      expect(mock.removeEvent).not.toHaveBeenCalled()
      h.unmount()
    })

    it("toggles selection with shift-click using the current selection", () => {
      const h = setup()
      const { center } = h.hitAreasOf(rectOf(initialNotes[4]))

      const e1 = mouseEvent({ shiftKey: true })
      center.onMouseDown?.(e1)
      expect(mock.gestures.add).toHaveBeenCalledWith(e1, 4)
      expect(mock.gestures.remove).not.toHaveBeenCalled()

      // The selection changes without re-registering the hit area...
      const registrations = h.eventSystem.addCount
      update({ selectedNoteIds: [1, 4] })
      expect(h.eventSystem.addCount).toBe(registrations)

      // ...but the existing handler sees the new selection
      const e2 = mouseEvent({ shiftKey: true })
      center.onMouseDown?.(e2)
      expect(mock.gestures.remove).toHaveBeenCalledWith(e2, 4)
      expect(mock.gestures.add).toHaveBeenCalledTimes(1)
      expect(mock.gestures.center).not.toHaveBeenCalled()
      h.unmount()
    })

    it("removes the note on right click and right drag", () => {
      const h = setup()
      const { left, center } = h.hitAreasOf(rectOf(initialNotes[6]))

      const e1 = mouseEvent({ button: 2 })
      left.onMouseDown?.(e1)
      expect(mock.removeEvent).toHaveBeenCalledWith(6)
      expect(e1.stopPropagation).toHaveBeenCalled()
      expect(mock.gestures.left).not.toHaveBeenCalled()

      // Moving without the right button held does nothing
      const e2 = mouseEvent({ buttons: 1 })
      center.onMouseMove?.(e2)
      expect(mock.removeEvent).toHaveBeenCalledTimes(1)
      expect(e2.stopPropagation).not.toHaveBeenCalled()

      const e3 = mouseEvent({ buttons: 2 })
      center.onMouseMove?.(e3)
      expect(mock.removeEvent).toHaveBeenCalledTimes(2)
      expect(mock.removeEvent).toHaveBeenLastCalledWith(6)
      expect(e3.stopPropagation).toHaveBeenCalled()
      h.unmount()
    })

    it("ignores other mouse buttons", () => {
      const h = setup()
      const { center } = h.hitAreasOf(rectOf(initialNotes[1]))
      center.onMouseDown?.(mouseEvent({ button: 1 }))
      for (const g of Object.values(mock.gestures)) {
        expect(g).not.toHaveBeenCalled()
      }
      expect(mock.removeEvent).not.toHaveBeenCalled()
      h.unmount()
    })
  })
})
