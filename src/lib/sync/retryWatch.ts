/** Firestore reconnects transient interruptions itself, but a listener error
 * callback is terminal. Keep the current UI and subscription window intact
 * while reconnecting. Never resurrect a previous account or page. */
export function retryWatch(
  start: (healthy: () => void, failed: (error: Error) => void) => () => void,
  report?: (error: Error) => void,
): () => void {
  let stopped = false;
  let delay = 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detach: (() => void) | undefined;
  const connect = () => {
    if (stopped) return;
    timer = undefined;
    detach?.();
    detach = start(
      () => { delay = 1000; },
      (error) => {
        if (stopped || timer !== undefined) return;
        report?.(error);
        timer = setTimeout(connect, delay);
        delay = Math.min(30_000, delay * 2);
      },
    );
  };
  connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    detach?.();
  };
}
