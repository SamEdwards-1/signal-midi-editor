import { isEqual } from "lodash"

const isEnumerable = Object.prototype.propertyIsEnumerable

/**
 * Same result as `isEqual({ ...current, ...update }, current)`, without
 * building the merged object or comparing the properties that `update` does
 * not touch.
 */
export const isNoopUpdate = (current: object, update: object): boolean => {
  if (
    Object.getPrototypeOf(current) !== Object.prototype ||
    Object.getOwnPropertySymbols(update).length > 0
  ) {
    return isEqual({ ...current, ...update }, current)
  }
  const a = current as Record<string, unknown>
  const b = update as Record<string, unknown>
  for (const key of Object.keys(b)) {
    // a new key changes the merged object even if its value is undefined
    if (!isEnumerable.call(a, key)) {
      return false
    }
    if (a[key] !== b[key] && !isEqual(a[key], b[key])) {
      return false
    }
  }
  return true
}
