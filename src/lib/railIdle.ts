import { useCallback, useEffect, useMemo, useRef } from "react";

/** Invalidate an in-flight drag check when newer input resets the deadline. */
export function createRailIdleTimer(
  delay: number,
  shouldWait: () => Promise<boolean>,
  collapse: () => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const stop = () => {
    generation++;
    clearTimeout(timer);
    timer = undefined;
  };
  const schedule = (wait: number) => {
    const current = generation;
    timer = setTimeout(async () => {
      timer = undefined;
      let waiting = false;
      try { waiting = await shouldWait(); } catch { /* A failed native drag check should not pin the rail. */ }
      if (generation !== current) return;
      if (waiting) schedule(250);
      else collapse();
    }, wait);
  };
  const restart = () => {
    stop();
    schedule(delay);
  };
  return { restart, stop };
}

/** Every expansion owns a deadline, including Dock restores and fresh captures
 * that reveal an already open rail. Background activity cannot arm a closed rail. */
export function useRailAutoHide(
  expanded: boolean,
  reveal: number,
  delay: number,
  gestureInProgress: () => Promise<boolean>,
  collapse: () => void,
) {
  const timer = useMemo(() => createRailIdleTimer(delay, gestureInProgress, collapse), [delay, gestureInProgress, collapse]);
  const active = useRef(false);
  useEffect(() => {
    active.current = expanded;
    if (expanded) timer.restart();
    return () => {
      active.current = false;
      timer.stop();
    };
  }, [timer, expanded, reveal]);

  return useCallback(() => {
    if (active.current) timer.restart();
  }, [timer]);
}
