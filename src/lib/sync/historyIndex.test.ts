/* @vitest-environment node */
import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { screenshotHistoryIndex, type HistoryRow } from "./historyIndex";

const row: HistoryRow = {
  cursor: { id: "screenshot", time: [1234, 567] },
  item: {
    id: "screenshot", sha256: "hash", createdAt: 1234000, width: 100, height: 200, bytes: 1,
    mime: "image/png", status: "full", device: { uid: "owner", deviceId: "dev", name: "Mac", platform: "mac" },
    thumbPath: "thumb", fullPath: "full", preview: "data:image/png;base64,AAAA",
    thumbUrl: "thumbnail-token", fullUrl: "original-token",
  },
};

it("restores exact cursor pages per account and omits images and download capabilities", async () => {
  const index = screenshotHistoryIndex("owner");
  await index.write(null, { rows: [row], hasMore: true });
  await index.write(row.cursor, { rows: [], hasMore: false });
  const reopened = screenshotHistoryIndex("owner");
  const saved = await reopened.read(null);
  expect(saved?.rows[0].cursor).toEqual(row.cursor);
  expect(saved?.rows[0].item).toMatchObject({ sha256: "hash", fullPath: "full" });
  expect(saved?.rows[0].item).not.toHaveProperty("preview");
  expect(saved?.rows[0].item).not.toHaveProperty("fullUrl");
  expect(saved?.rows[0].item).not.toHaveProperty("thumbUrl");
  expect(await reopened.read(row.cursor)).toEqual({ rows: [], hasMore: false });
  expect(await screenshotHistoryIndex("other").read(null)).toBeUndefined();
  await index.invalidate([row.item.id]);
  expect(await reopened.read(null)).toBeUndefined();
  expect(await reopened.read(row.cursor)).toEqual({ rows: [], hasMore: false });
});

it("retains a bounded number of indexed pages across accounts", async () => {
  const index = screenshotHistoryIndex("large");
  const cursors = Array.from({ length: 72 }, (_, i) => ({ id: String(i).padStart(3, "0"), time: null }));
  for (const cursor of cursors) await index.write(cursor, { rows: [row], hasMore: true });
  const pages = await Promise.all(cursors.map(cursor => index.read(cursor)));
  expect(pages.filter(Boolean)).toHaveLength(64);
  expect(pages[0]).toBeUndefined();
  expect(pages[71]?.rows).toHaveLength(1);
});
