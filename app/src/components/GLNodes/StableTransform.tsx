import { TransformContext, useTransform } from "@ryohey/webgl-react"
import { mat4 } from "gl-matrix"
import { FC, ReactNode, useMemo } from "react"

/**
 * Drop-in replacement for webgl-react's `Transform` that memoizes the combined
 * matrix. The library version allocates a new matrix on every render, which
 * changes the TransformContext value and forces every consumer (GLNodes and
 * each HitArea, which then re-registers itself) to re-render, even inside
 * memoized subtrees.
 */
export const StableTransform: FC<{ matrix: mat4; children: ReactNode }> = ({
  matrix,
  children,
}) => {
  const parent = useTransform()
  const transform = useMemo(
    () => mat4.multiply(mat4.create(), parent, matrix),
    [parent, matrix],
  )
  return (
    <TransformContext.Provider value={transform}>
      {children}
    </TransformContext.Provider>
  )
}
