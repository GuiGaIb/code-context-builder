import { useCallback, useEffect, useState } from 'react';

interface VirtualWindowOptions {
  count: number;
  rowHeight: number;
  overscan: number;
  initialHeight?: number;
}

export function useVirtualWindow(options: VirtualWindowOptions) {
  const { count, rowHeight, overscan, initialHeight = 320 } = options;
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [metrics, setMetrics] = useState({
    scrollTop: 0,
    height: initialHeight,
  });

  const ref = useCallback((node: HTMLDivElement | null) => {
    setElement(node);
  }, []);

  useEffect(() => {
    if (element === null) {
      return;
    }
    const measure = (): void => {
      setMetrics((current) => ({ ...current, height: element.clientHeight }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [element]);

  useEffect(() => {
    if (element === null) {
      return;
    }
    const maxScroll = Math.max(0, count * rowHeight - element.clientHeight);
    if (element.scrollTop > maxScroll) {
      element.scrollTop = maxScroll;
      setMetrics((current) => ({ ...current, scrollTop: maxScroll }));
    }
  }, [count, element, rowHeight]);

  const maxScroll = Math.max(0, count * rowHeight - metrics.height);
  const scrollTop = Math.min(metrics.scrollTop, maxScroll);
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const end = Math.min(
    count,
    start + Math.ceil(metrics.height / rowHeight) + overscan * 2,
  );

  const onScroll = useCallback(() => {
    if (element === null) {
      return;
    }
    setMetrics((current) =>
      current.scrollTop === element.scrollTop
        ? current
        : { ...current, scrollTop: element.scrollTop },
    );
  }, [element]);

  const reveal = useCallback(
    (index: number) => {
      if (element === null || count <= 0) {
        return;
      }
      const clamped = Math.min(count - 1, Math.max(0, index));
      const limit = Math.max(0, count * rowHeight - element.clientHeight);
      const nextTop = Math.min(limit, clamped * rowHeight);
      element.scrollTop = nextTop;
      setMetrics((current) => ({
        ...current,
        scrollTop: nextTop,
        height: element.clientHeight,
      }));
    },
    [count, element, rowHeight],
  );

  return {
    ref,
    start,
    end,
    offset: start * rowHeight,
    totalHeight: count * rowHeight,
    onScroll,
    reveal,
  };
}
