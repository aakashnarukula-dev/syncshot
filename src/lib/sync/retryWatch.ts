/** Firestore reconnects transient interruptions itself, but a listener error
 * callback is terminal. Keep the current UI and subscription window intact
 * while reconnecting. Never resurrect a previous account or page. */
export function retryWatch(
  start: (healthy: () => void, failed: (error: Error) => void) => () => void,
  report?: (error: Error) => void,
): () => void {
  let generation = 0;
  let delay = 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detach: (() => void) | undefined;
  const connect = () => {
    const current = ++generation;
    timer = undefined;
    detach?.();
    detach = undefined;
    const failed = (error: Error) => {
      if (current !== generation || timer !== undefined) return;
      timer = setTimeout(connect, delay);
      delay = Math.min(30_000, delay * 2);
      report?.(error);
    };
    try {
      detach = start(() => {
        if (current === generation && timer === undefined) delay = 1000;
      }, failed);
    } catch (error) {
      failed(error instanceof Error ? error : new Error(String(error)));
    }
  };
  connect();
  return () => {
    generation++;
    clearTimeout(timer);
    detach?.();
    detach = undefined;
  };
}
