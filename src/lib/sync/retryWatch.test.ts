import { afterEach, expect, it, vi } from "vitest";
import { retryWatch } from "./retryWatch";

afterEach(() => { vi.useRealTimers(); });

it("recovers terminal errors and cancels reconnects on account or page changes", () => {
  vi.useFakeTimers();
  const detach = vi.fn();
  const start = vi.fn((_healthy: () => void, _failed: (e: Error) => void) => detach);
  const stop = retryWatch(start);
  const error = new Error("temporary loss of access");
  start.mock.calls[0][1](error);
  vi.advanceTimersByTime(1000);
  expect(start).toHaveBeenCalledTimes(2);
  start.mock.calls[1][1](error);
  vi.advanceTimersByTime(1000);
  expect(start).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(1000);
  start.mock.calls[2][0]();
  start.mock.calls[2][1](error);
  vi.advanceTimersByTime(1000);
  expect(start).toHaveBeenCalledTimes(4);
  start.mock.calls[3][1](error);
  stop();
  vi.runAllTimers();
  expect(start).toHaveBeenCalledTimes(4);
  expect(detach).toHaveBeenCalledTimes(4);
});

it("retries a synchronous registration failure and ignores obsolete callbacks", () => {
  vi.useFakeTimers();
  const start = vi.fn((_healthy: () => void, _failed: (e: Error) => void) => () => {});
  const error = new Error("registration failed");
  start.mockImplementationOnce(() => { throw error; });
  const stop = retryWatch(start);
  vi.advanceTimersByTime(1000);
  start.mock.calls[0][1](error);
  vi.advanceTimersByTime(5000);
  expect(start).toHaveBeenCalledTimes(2);
  stop();
});
