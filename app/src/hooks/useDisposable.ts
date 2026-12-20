import { useEffect, useMemo } from "react"

// Creates a disposable resource and disposes it after it has been replaced
// (when `factory` changes) or when the component unmounts. Disposal happens in
// an effect cleanup, never during render, so an abandoned render cannot
// dispose the instance that is still committed. Under Strict Mode the
// simulated unmount disposes the instance once and the remount keeps using it,
// so resources must stay usable after dispose() (EventView does).
export function useDisposable<T extends { dispose: () => void }>(
  factory: () => T,
) {
  const instance = useMemo(factory, [factory])

  useEffect(() => () => instance.dispose(), [instance])

  return instance
}
