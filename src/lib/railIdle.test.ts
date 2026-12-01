import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { createRailIdleTimer, useRailAutoHide } from "./railIdle";

afterEach(() => vi.useRealTimers());
describe("rail idle deadline", () => {
  it("stays open during stationary hover and closes after the pointer leaves", async () => {
    vi.useFakeTimers();
    let lastHover = Date.now();
    const close = vi.fn();
    const timer = createRailIdleTimer(3000, async () => Date.now() - lastHover < 3000, close);
    timer.restart();
    for (let tick = 0; tick < 16; tick++) {
      lastHover = Date.now();
      await vi.advanceTimersByTimeAsync(250);
      expect(close).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(2749);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledOnce();
  });
  it("rechecks a held drag and recovers after a missing release event", async () => {
    vi.useFakeTimers();
    const occupied = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const close = vi.fn();
    const timer = createRailIdleTimer(3000, occupied, close);
    timer.restart();
    await vi.advanceTimersByTimeAsync(3000);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(close).toHaveBeenCalledOnce();
  });
  it("ignores an old drag query after a fresh capture resets the deadline", async () => {
    vi.useFakeTimers();
    let resolve!: (busy: boolean) => void;
    const close = vi.fn();
    const timer = createRailIdleTimer(3000, () => new Promise(r => { resolve = r; }), close);
    timer.restart();
    await vi.advanceTimersByTimeAsync(3000);
    timer.restart();
    resolve(false);
    await Promise.resolve();
    expect(close).not.toHaveBeenCalled();
    timer.stop();
    await vi.advanceTimersByTimeAsync(3000);
    expect(close).not.toHaveBeenCalled();
  });
  it("closes after native drag query fails", async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    const timer = createRailIdleTimer(3000, async () => { throw Error("window moved"); }, close);
    timer.restart();
    await vi.advanceTimersByTimeAsync(3000);
    expect(close).toHaveBeenCalledOnce();
  });
});

it("arms on every open and reveal, and gives real activity a fresh three seconds", async () => {
  vi.useFakeTimers();
  const busy = vi.fn().mockResolvedValue(false);
  const close = vi.fn();
  const { result, rerender, unmount } = renderHook(
    ({ expanded, reveal }) => useRailAutoHide(expanded, reveal, 3000, busy, close),
    { initialProps: { expanded: false, reveal: 0 } },
  );
  result.current();
  await vi.advanceTimersByTimeAsync(6000);
  expect(busy).not.toHaveBeenCalled();

  rerender({ expanded: true, reveal: 0 }); // Reopen without a capture callback.
  await vi.advanceTimersByTimeAsync(3000);
  expect(close).toHaveBeenCalledTimes(1);
  rerender({ expanded: false, reveal: 0 });
  rerender({ expanded: true, reveal: 0 });
  await vi.advanceTimersByTimeAsync(2000);
  rerender({ expanded: true, reveal: 1 }); // Another capture arrives.
  await vi.advanceTimersByTimeAsync(2000);
  act(() => result.current()); // Scroll or native pointer movement, then leave pointer parked.
  await vi.advanceTimersByTimeAsync(2999);
  expect(close).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(close).toHaveBeenCalledTimes(2);
  act(() => result.current());
  unmount();
  await vi.advanceTimersByTimeAsync(4000);
  expect(close).toHaveBeenCalledTimes(2);
});
