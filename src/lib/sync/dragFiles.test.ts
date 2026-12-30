import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSyncStore } from "@/stores/syncStore";
import { cloudScreenshotPath } from "./order";
import type { ScreenshotDoc } from "./types";
import { clearDragFiles, dragFileSession, hasDragFile, parkDragFile, takeDragFile } from "./dragFiles";

const { stat, remove } = vi.hoisted(() => ({ stat: vi.fn(), remove: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, { path }: { path: string }) => {
    if (command === "stat_file") return stat(path);
    if (command === "delete_file") return remove(path);
    throw Error(command);
  },
}));

const docs = Array.from({ length: 15 }, (_, i) => ({
  id: String(i), sha256: "v1", device: { uid: "a" }, status: "full", fullPath: `full-${i}`,
} as ScreenshotDoc));
const key = (id: number) => cloudScreenshotPath(String(id), "v1");
const file = (id: number) => ({ path: `/tmp/test-${id}.png`, temporary: true });
const park = (id: number) => parkDragFile(key(id), file(id), dragFileSession());

describe("temporary shelf originals", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stat.mockReset().mockReturnValue({ size: 100, mtimeMs: 100 });
    remove.mockClear();
    useSyncStore.setState({ uid: "a", screenshots: docs });
  });
  afterEach(() => {
    clearDragFiles();
    useSyncStore.getState().reset();
    vi.useRealTimers();
  });

  it("hands off exactly once and never evicts a file now in use", async () => {
    expect(await park(0)).toBe(true);
    const claimed = takeDragFile(key(0));
    expect(takeDragFile(key(0))).toBeUndefined();
    expect(await claimed).toEqual(file(0));
    vi.advanceTimersByTime(130_000);
    expect(remove).not.toHaveBeenCalled();
  });

  it("expires after two minutes and evicts the oldest above twelve files", async () => {
    for (let i = 0; i < 13; i++) await park(i);
    expect(remove).toHaveBeenCalledExactlyOnceWith(file(0).path);
    vi.advanceTimersByTime(120_000);
    expect(remove).toHaveBeenCalledTimes(13);
    expect(hasDragFile(key(12))).toBe(false);
  });

  it("uses the actual file size to bound idle files to 48 MiB", async () => {
    stat.mockReturnValue({ size: 25 * 1024 * 1024, mtimeMs: 100 });
    await park(0);
    await park(1);
    expect(remove).toHaveBeenCalledExactlyOnceWith(file(0).path);
    stat.mockReturnValue({ size: 49 * 1024 * 1024, mtimeMs: 100 });
    expect(await park(2)).toBe(false);
    expect(hasDragFile(key(1))).toBe(true);
  });

  it("drops changed, missing, edited and deleted originals", async () => {
    for (let i = 0; i < 4; i++) await park(i);
    stat.mockRejectedValueOnce(Error("missing")).mockReturnValueOnce({ size: 100, mtimeMs: 101 });
    expect(await takeDragFile(key(0))).toBeNull();
    expect(await takeDragFile(key(1))).toBeNull();
    useSyncStore.setState({ screenshots: [{ ...docs[2], sha256: "v2" }] });
    expect(remove).toHaveBeenCalledTimes(4);
    expect(hasDragFile(key(2))).toBe(false);
    expect(hasDragFile(key(3))).toBe(false);
  });

  it("rejects stale handoffs across sign-out even after the same account returns", async () => {
    await park(0);
    await park(1);
    const claim = takeDragFile(key(0));
    const returning = park(2);
    useSyncStore.getState().setSignedOut();
    useSyncStore.setState({ uid: "a", screenshots: docs });
    expect(await claim).toBeNull();
    expect(await returning).toBe(false);
    expect(remove).toHaveBeenCalledTimes(2);
  });
});
