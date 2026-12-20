import { IEqualsComparer } from "mobx"
import {
  DependencyList,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react"
import { MobxExternalStore } from "../observer/MobxExternalStore"

type Selector<T> = () => T

/**
 * Subscribes to the value of a MobX selector.
 *
 * The returned value keeps its identity until the selection changes according
 * to `equals` (default `Object.is`), including on the first render before
 * React has subscribed, so selectors may allocate arrays or objects. A
 * comparer such as lodash `isEqual` also keeps the previous value when `deps`
 * change but the new selection is equal to it.
 *
 * `selector` and `equals` are captured when `deps` (or `equals`) change; list
 * every non-observable value the selector closes over in `deps`.
 */
export function useMobxSelector<T>(
  selector: Selector<T>,
  deps: DependencyList,
  equals: IEqualsComparer<T> = Object.is,
): T {
  const committed = useRef<{ value: T }>(undefined)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the caller lists the selector's dependencies
  const store = useMemo(
    () => new MobxExternalStore(selector, equals, committed.current),
    [equals, ...deps],
  )
  const value = useSyncExternalStore(store.subscribe, store.getSnapshot)
  useEffect(() => {
    committed.current = { value }
  }, [value])
  return value
}

export function useMobxGetter<T, K extends keyof T>(
  store: T,
  prop: K,
  equals?: IEqualsComparer<T[K]>,
): T[K]
export function useMobxGetter<T, K extends keyof T>(
  store: T | undefined,
  prop: K,
  equals?: IEqualsComparer<T[K] | undefined>,
): T[K] | undefined
export function useMobxGetter<T, K extends keyof T>(
  store: T | undefined,
  prop: K,
  equals?: IEqualsComparer<T[K] | undefined>,
): T[K] | undefined {
  return useMobxSelector(() => store?.[prop], [store, prop], equals)
}

export function useMobxSetter<T, K extends keyof T>(
  store: T,
  prop: K,
): (value: T[K]) => void {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useCallback((value: T[K]) => (store[prop] = value), [store])
}
