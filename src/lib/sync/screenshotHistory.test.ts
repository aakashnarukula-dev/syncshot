import { afterEach, describe, expect, it, vi } from "vitest";
import type { HistoryCursor, HistoryIndex, HistoryPage, HistoryRow } from "./historyIndex";
import { compareHistory, createScreenshotHistory, type HistoryFeed, type HistorySnapshot } from "./screenshotHistory";
import type { ScreenshotDoc } from "./types";

const row = (number: number, overrides: Partial<ScreenshotDoc> = {}): HistoryRow => {
  const id = String(number).padStart(3, "0");
  return {
    cursor: { id, time: [number, 0] },
    item: {
      id, sha256: id, createdAt: number * 1000, width: 100, height: 100, bytes: 10,
      mime: "image/png", status: "full", device: { uid: "test", deviceId: "device", platform: "mac", name: "Mac" },
      thumbPath: "thumb", fullPath: "full", preview: "data:image/png;base64,AAAA", ...overrides,
    },
  };
};
const recentRows = (top: number) => Array.from({ length: 16 }, (_, index) => row(top - index));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(finish => { resolve = finish; });
  return { promise, resolve };
}
async function settle() {
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.splice(0).forEach(stop => stop());
  vi.useRealTimers();
});

function fixture() {
  let recent!: (snapshot: HistorySnapshot) => void;
  let pins!: (snapshot: HistorySnapshot) => void;
  let visible!: (snapshot: HistorySnapshot) => void;
  let items: ScreenshotDoc[] = [];
  let hasMore = false;
  const older = vi.fn<HistoryFeed["older"]>().mockResolvedValue({ rows: [], hasMore: false });
  const lookup = vi.fn<HistoryFeed["lookup"]>().mockResolvedValue([]);
  const stopVisible = vi.fn();
  const watchVisible = vi.fn<HistoryFeed["watchVisible"]>((_ids, next) => {
    visible = next;
    return stopVisible;
  });
  const feed: HistoryFeed = {
    watchRecent: next => { recent = next; return vi.fn(); },
    watchPins: next => { pins = next; return vi.fn(); },
    watchVisible, older, lookup,
  };
  const index = {
    read: vi.fn<HistoryIndex["read"]>().mockResolvedValue(undefined),
    write: vi.fn<HistoryIndex["write"]>().mockResolvedValue(undefined),
    invalidate: vi.fn<HistoryIndex["invalidate"]>().mockResolvedValue(undefined),
  };
  const onRecent = vi.fn();
  const onChange = vi.fn((all: ScreenshotDoc[], more: boolean) => { items = all; hasMore = more; });
  const sub = createScreenshotHistory({ feed, index, onRecent, onChange, seedPreview: vi.fn() });
  cleanup.push(sub.unsubscribe);
  return {
    ...sub, index, older, lookup, watchVisible, stopVisible, onRecent, onChange,
    recent: (rows: HistoryRow[], fromCache = false) => recent({ rows, fromCache }),
    pins: (rows: HistoryRow[]) => pins({ rows, fromCache: false }),
    visible: (rows: HistoryRow[], fromCache = false) => visible({ rows, fromCache }),
    items: () => items, hasMore: () => hasMore, ids: () => items.map(item => item.id),
  };
}

describe("screenshot history", () => {
  it("keeps the fixed head independent of cursor pages and deduplicates head spill", async () => {
    const h = fixture();
    h.recent(recentRows(40));
    h.older.mockResolvedValueOnce({ rows: [row(24), row(23)], hasMore: true });
    h.loadMore();
    h.loadMore();
    await settle();
    expect(h.older).toHaveBeenCalledExactlyOnceWith(row(25).cursor);
    expect(h.items().find(item => item.id === "024")?.preview).toBeFalsy();
    h.lookup.mockResolvedValueOnce([row(25), row(26)]);
    h.recent(recentRows(42));
    await settle();
    expect(h.ids()).toEqual(Array.from({ length: 20 }, (_, i) => row(42 - i).item.id));
    h.loadMore();
    await settle();
    expect(h.older).toHaveBeenLastCalledWith(row(23).cursor);
    expect(h.hasMore()).toBe(false);
    expect(h.onRecent).toHaveBeenCalledTimes(2);
  });

  it("shows disk metadata while the server is still pending and advances using the server cursor", async () => {
    const h = fixture();
    const cached = { rows: [row(24), row(23)], hasMore: true };
    h.recent(recentRows(40));
    h.index.read.mockResolvedValueOnce(cached);
    const remote = deferred<HistoryPage>();
    h.older.mockReturnValueOnce(remote.promise);
    h.loadMore();
    await settle();
    expect(h.ids()).toContain("023");
    remote.resolve({ rows: [row(23), row(22)], hasMore: true });
    await settle();
    expect(h.ids()).not.toContain("024");
    expect(h.ids()).toContain("022");
    h.loadMore();
    await settle();
    expect(h.older).toHaveBeenLastCalledWith(row(22).cursor);
    expect(h.onRecent).toHaveBeenCalledTimes(1);
  });

  it("continues through cached pages while the first server page is stalled", async () => {
    const h = fixture();
    h.recent(recentRows(40));
    h.index.read.mockResolvedValueOnce({ rows: [row(24), row(23)], hasMore: true });
    h.index.read.mockResolvedValueOnce({ rows: [row(22), row(21)], hasMore: true });
    h.older.mockReturnValueOnce(deferred<HistoryPage>().promise);
    h.loadMore();
    await settle();
    h.loadMore();
    await settle();
    expect(h.ids().slice(-4)).toEqual(["024", "023", "022", "021"]);
    expect(h.older).toHaveBeenCalledExactlyOnceWith(row(25).cursor);
  });

  it("rewinds to fill a history gap when a burst replaces the entire head", async () => {
    const h = fixture();
    h.recent(recentRows(40));
    const stale = deferred<HistoryPage>();
    h.older.mockReturnValueOnce(stale.promise);
    h.loadMore();
    h.lookup.mockResolvedValueOnce(recentRows(40));
    h.older.mockResolvedValueOnce({ rows: [row(54), row(53)], hasMore: true });
    h.recent(recentRows(70));
    stale.resolve({ rows: [row(24)], hasMore: false });
    await settle();
    expect(h.older).toHaveBeenLastCalledWith(row(55).cursor);
    expect(h.ids()).toContain("054");
    expect(h.ids()).toContain("040");
    expect(h.ids()).not.toContain("024");
  });

  it("refreshes only the visible older rows, ignores cache absences, and keeps pins available", async () => {
    vi.useFakeTimers();
    const h = fixture();
    h.recent(recentRows(40));
    h.older.mockResolvedValueOnce({ rows: [row(24), row(23), row(22)], hasMore: false });
    h.loadMore();
    await settle();
    h.pins([row(12, { pinned: true, pinnedAt: 1000 })]);
    expect(h.ids()[0]).toBe("012");
    h.setViewport(["040", "024", "023", "012"]);
    vi.advanceTimersByTime(200);
    expect(h.watchVisible.mock.calls[0][0]).toEqual(["023", "024"]);
    h.visible([], true);
    expect(h.ids()).toContain("024");
    h.visible([row(24, { sha256: "edited" })]);
    expect(h.items().find(item => item.id === "024")?.sha256).toBe("edited");
    expect(h.ids()).not.toContain("023");
    expect(h.ids()).toContain("022");
    expect(h.index.invalidate).toHaveBeenLastCalledWith(["023", "024"], [row(24, { sha256: "edited" })]);
    h.setViewport([]);
    expect(h.stopVisible).toHaveBeenCalledOnce();
  });

  it("does not resurrect a locally deleted ID from a page already in flight", async () => {
    const h = fixture();
    h.recent(recentRows(40));
    const pending = deferred<HistoryPage>();
    h.older.mockReturnValueOnce(pending.promise);
    h.loadMore();
    h.remove("024");
    pending.resolve({ rows: [row(24), row(23)], hasMore: false });
    await settle();
    expect(h.ids()).not.toContain("024");
    expect(h.ids()).toContain("023");
    expect(h.index.write).toHaveBeenCalledTimes(1);
  });

  it("invalidates old history when the server head covers the entire collection", async () => {
    const h = fixture();
    h.recent(recentRows(40));
    h.older.mockResolvedValueOnce({ rows: [row(24), row(23)], hasMore: true });
    h.loadMore();
    await settle();
    h.recent([row(40)]);
    expect(h.ids()).toEqual(["040"]);
    expect(h.hasMore()).toBe(false);
  });

  it("ignores a late disk or network response after switching account", async () => {
    const h = fixture();
    h.recent(recentRows(40));
    const pending = deferred<HistoryPage>();
    h.older.mockReturnValueOnce(pending.promise);
    h.loadMore();
    h.unsubscribe();
    pending.resolve({ rows: [row(24)], hasMore: false });
    await settle();
    expect(h.ids()).not.toContain("024");
    expect(h.index.write).toHaveBeenCalledTimes(1);
  });

  it("keeps only a bounded working set of original download capabilities", async () => {
    const h = fixture();
    h.recent(recentRows(512));
    for (let start = 496; start >= 17; start -= 32) {
      h.older.mockResolvedValueOnce({
        rows: Array.from({ length: 32 }, (_, i) => row(start - i, {
          thumbUrl: "thumb-token", fullUrl: "original-token",
        })),
        hasMore: true,
      });
      h.loadMore();
      await settle();
    }
    expect(h.items()).toHaveLength(496);
    expect(h.items().filter(item => item.fullUrl || item.thumbUrl)).toHaveLength(96);
    expect(h.items().find(item => item.id === "496")).toMatchObject({ fullPath: "full" });
    expect(h.items().find(item => item.id === "496")?.fullUrl).toBeUndefined();
  });

  it("compares nanoseconds and document IDs without rounding the cursor", () => {
    const cursor = (id: string, nanos: number): HistoryCursor => ({ id, time: [1234, nanos] });
    expect(compareHistory(cursor("a", 2000), cursor("z", 1000))).toBeLessThan(0);
    expect(compareHistory(cursor("z", 1000), cursor("a", 1000))).toBeLessThan(0);
  });
});
