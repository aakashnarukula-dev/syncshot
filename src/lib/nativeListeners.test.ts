import { expect, it, vi } from "vitest";
import { nativeListeners } from "./nativeListeners";

it("unsubscribes registrations that finish before and after cleanup", async () => {
  const listeners = nativeListeners();
  const early = vi.fn(), late = vi.fn();
  await listeners.add(Promise.resolve(early));
  const pending = listeners.add(Promise.resolve(late));
  listeners.dispose();
  await pending;
  listeners.dispose();
  expect(early).toHaveBeenCalledOnce();
  expect(late).toHaveBeenCalledOnce();
});
