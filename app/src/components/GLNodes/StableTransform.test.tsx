import { TransformContext, useTransform } from "@ryohey/webgl-react"
import { render } from "@testing-library/react"
import { mat4 } from "gl-matrix"
import { FC } from "react"
import { describe, expect, it } from "vitest"
import { StableTransform } from "./StableTransform"

describe("StableTransform", () => {
  const parent = mat4.fromScaling(mat4.create(), [2, 3, 1])

  function setup(matrix: mat4) {
    const seen: mat4[] = []
    const Consumer: FC<{ frame: number }> = () => {
      seen.push(useTransform())
      return null
    }
    const element = (matrix: mat4, frame: number) => (
      <TransformContext.Provider value={parent}>
        <StableTransform matrix={matrix}>
          <Consumer frame={frame} />
        </StableTransform>
      </TransformContext.Provider>
    )
    const view = render(element(matrix, 0))
    return {
      seen,
      rerender: (matrix: mat4, frame: number) =>
        view.rerender(element(matrix, frame)),
    }
  }

  it("provides the parent transform multiplied by the matrix", () => {
    const matrix = mat4.fromTranslation(mat4.create(), [-10, -20, 0])
    const { seen } = setup(matrix)
    expect(seen[0]).toEqual(mat4.multiply(mat4.create(), parent, matrix))
  })

  it("keeps the same value across re-renders with the same inputs", () => {
    const matrix = mat4.fromTranslation(mat4.create(), [-10, -20, 0])
    const { seen, rerender } = setup(matrix)
    rerender(matrix, 1)
    rerender(matrix, 2)
    expect(seen).toHaveLength(3)
    expect(seen[1]).toBe(seen[0])
    expect(seen[2]).toBe(seen[0])
  })

  it("updates when the matrix changes", () => {
    const { seen, rerender } = setup(mat4.create())
    const scrolled = mat4.fromTranslation(mat4.create(), [-50, 0, 0])
    rerender(scrolled, 1)
    expect(seen[1]).not.toBe(seen[0])
    expect(seen[1]).toEqual(mat4.multiply(mat4.create(), parent, scrolled))
  })
})
