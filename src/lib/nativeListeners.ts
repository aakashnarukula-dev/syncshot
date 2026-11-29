// Native IPC can finish registering after React has already run cleanup.
export function nativeListeners() {
  let disposed = false;
  const stops = new Set<() => void>();
  return {
    async add(registration: Promise<() => void>) {
      const stop = await registration;
      if (disposed) stop();
      else stops.add(stop);
    },
    dispose() {
      disposed = true;
      for (const stop of stops) stop();
      stops.clear();
    },
  };
}
