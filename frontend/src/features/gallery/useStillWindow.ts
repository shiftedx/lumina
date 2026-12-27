import { type RefObject, useLayoutEffect, useRef, useState } from 'react';

const OVERSCAN = 3;

/** Keep the document as the scroll owner. Explicit grid tracks reserve even unmounted rows. */
export function useStillWindow(count: number, columns: number, rowHeight: number, gap: number, enabled: boolean, container: RefObject<HTMLElement | null>) {
  const ref = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ start: 0, end: 0 });
  const [focused, setFocused] = useState<number | null>(null);
  const stride = rowHeight + gap;
  useLayoutEffect(() => {
    const grid = ref.current;
    if (!enabled || !grid) return;
    const measure = () => {
      const offset = -grid.getBoundingClientRect().top;
      const start = Math.max(0, Math.floor(offset / stride) - OVERSCAN);
      const end = Math.ceil((offset + window.innerHeight) / stride) + OVERSCAN;
      setRange(previous => previous.start === start && previous.end === end ? previous : { start, end });
    };
    measure();
    window.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    const wall = container.current?.parentElement;
    if (wall) observer?.observe(wall);
    return () => {
      window.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [container, enabled, stride, count]);

  const rows = Math.ceil(count / columns);
  const indices: number[] = [];
  const appendRows = (start: number, end: number) => {
    const limit = Math.min(count, end * columns);
    for (let i = Math.max(0, start) * columns; i < limit; i++) indices.push(i);
  };
  if (!enabled || focused === null) {
    appendRows(enabled ? range.start : 0, enabled ? range.end : rows);
  } else {
    // Keep adjacent Tab and arrow targets in document order even after a scrollbar jump.
    const row = Math.floor(focused / columns);
    appendRows(row - 1, Math.min(row + 2, range.start));
    appendRows(range.start, range.end);
    appendRows(Math.max(row - 1, range.end), row + 2);
  }
  // Tab from the toolbar and Shift+Tab from the next section must enter
  // at the logical ends, even when the document is scrolled halfway down.
  if (enabled && count > 0) {
    if (indices[0] !== 0) indices.unshift(0);
    if (indices.at(-1) !== count - 1) indices.push(count - 1);
  }
  return {
    ref, indices, setFocused,
    gridTemplateRows: enabled ? `repeat(${rows}, ${rowHeight}px)` : undefined,
  };
}
