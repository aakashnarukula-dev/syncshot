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
  expect(await reopened.read(null)).toEqual({ rows: [], hasMore: true, next: row.cursor });
  expect(await reopened.read(row.cursor)).toEqual({ rows: [], hasMore: false });
});

it("retains a bounded number of indexed pages across accounts", async () => {
  const index = screenshotHistoryIndex("large");
  const cursors = Array.from({ length: 72 }, (_, i) => ({ id: String(i).padStart(3, "0"), time: null }));
  for (const cursor of cursors) await index.write(cursor, { rows: [row], hasMore: true });
  const pages = await Promise.all(cursors.map(cursor => index.read(cursor)));
  expect(pages.filter(Boolean)).toHaveLength(63);
  expect(pages[0]).toBeUndefined();
  expect(pages[71]?.rows).toHaveLength(1);
});

it("bridges a shifted live tail to previously cached history after reopening", async () => {
  const index = screenshotHistoryIndex("bridge-test");
  const older: HistoryRow = {
    ...row, cursor: { id: "older", time: [1000, 0] }, item: { ...row.item, id: "older" },
  };
  const previous: HistoryRow = {
    ...row, cursor: { id: "previous", time: [900, 0] }, item: { ...row.item, id: "previous" },
  };
  const fresh: HistoryRow = {
    ...row, cursor: { id: "fresh", time: [1300, 0] }, item: { ...row.item, id: "fresh" },
  };
  await index.write(null, { rows: [row, older], hasMore: true });
  await index.write(older.cursor, { rows: [previous], hasMore: false }, true);
  for (let i = 0; i < 70; i++) {
    await index.write({ id: `deep-${i}`, time: null }, { rows: [], hasMore: false });
  }
  await index.write(null, { rows: [fresh, row], hasMore: true });
  const reopened = screenshotHistoryIndex("bridge-test");
  const bridged = await reopened.read(row.cursor);
  expect(bridged?.rows.map(entry => entry.item.id)).toEqual(["older"]);
  expect(bridged?.next).toEqual(older.cursor);
  expect((await reopened.read(older.cursor))?.rows.map(entry => entry.item.id)).toEqual(["previous"]);
  await index.invalidate(["older"]);
  expect(await reopened.read(row.cursor)).toEqual({ rows: [], hasMore: true, next: older.cursor });
  expect((await reopened.read(older.cursor))?.rows).toHaveLength(1);
});
