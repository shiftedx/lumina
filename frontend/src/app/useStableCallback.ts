import { useCallback, useInsertionEffect, useRef } from 'react';

// Returns a referentially stable wrapper that always calls the latest callback,
// so handlers closing over changing state can be passed to memoized rows without
// defeating their memoization. The latest callback is captured in an insertion
// effect (the useEvent RFC pattern) rather than during render, so a discarded
// concurrent render can never leave a stale callback behind. The wrapper is only
// invoked from event handlers, after the effect has committed.
export function useStableCallback<A extends unknown[], R>(callback: (...args: A) => R): (...args: A) => R {
  const ref = useRef(callback);
  useInsertionEffect(() => {
    ref.current = callback;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}
