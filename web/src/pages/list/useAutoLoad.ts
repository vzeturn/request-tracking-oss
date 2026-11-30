import { useEffect, useRef } from 'react';

/** Calls `load` when the returned element nears the viewport, for as long as there is more to load. */
export function useAutoLoad(active: boolean, load: () => void) {
  const ref = useRef<HTMLDivElement | null>(null);
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    const node = ref.current;
    if (!active || !node || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) latest.current();
    }, { rootMargin: '200px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [active]);
  return ref;
}
