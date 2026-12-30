import { sameScreenshot, type ScreenshotDoc } from "./types";

/** Keep Firestore's timestamp precision and the second sort key across launches. */
export interface HistoryCursor {
  id: string;
  time: readonly [seconds: number, nanoseconds: number] | null;
}

export interface HistoryRow {
  item: ScreenshotDoc;
  cursor: HistoryCursor;
}

export interface HistoryPage {
  rows: HistoryRow[];
  hasMore: boolean;
}

export interface HistoryIndex {
  read(after: HistoryCursor | null): Promise<HistoryPage | undefined>;
  write(after: HistoryCursor | null, page: HistoryPage): Promise<void>;
  invalidate(ids: string[]): Promise<void>;
}

const PAGE_LIMIT = 64;
const ENTRY_LIMIT = 32;
const MAX_PAGE_CHARS = 64 * 1024;

interface StoredPage extends HistoryPage {
  uid: string;
  anchor: string;
  savedAt: number;
  priority: number;
  refs: string[];
}

const cursorKey = (after: HistoryCursor | null) => JSON.stringify(after && [after.time, after.id]);
const refKey = (uid: string, id: string) => JSON.stringify([uid, id]);

/** Keep an account-scoped catalog only. Cloud bearer URLs and preview pixels
 * stay in RAM, and a cache entry never grants access or authorizes an action. */
function metadataOnly(row: HistoryRow): HistoryRow {
  const { preview: _preview, thumbUrl: _thumbUrl, fullUrl: _fullUrl, ...item } = row.item;
  return { item, cursor: row.cursor };
}

export function sameIndexedRow(a: HistoryRow, b: HistoryRow): boolean {
  return cursorKey(a.cursor) === cursorKey(b.cursor) &&
    sameScreenshot(metadataOnly(a).item, metadataOnly(b).item);
}

let opening: Promise<IDBDatabase> | undefined;
function database(): Promise<IDBDatabase> {
  if (!opening) {
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("syncshot-screenshot-history", 2);
      request.onupgradeneeded = event => {
        if (event.oldVersion === 1) request.result.deleteObjectStore("pages");
        const pages = request.result.createObjectStore("pages", { keyPath: ["uid", "anchor"] });
        pages.createIndex("retention", ["priority", "savedAt"]);
        pages.createIndex("refs", "refs", { multiEntry: true });
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => {
          request.result.close();
          opening = undefined;
        };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("Screenshot history index is blocked"));
    }).catch(error => {
      opening = undefined;
      throw error;
    });
  }
  return opening;
}

function complete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

export function screenshotHistoryIndex(uid: string): HistoryIndex {
  return {
    async read(after) {
      const db = await database();
      return new Promise((resolve, reject) => {
        const request = db.transaction("pages").objectStore("pages").get([uid, cursorKey(after)]);
        request.onsuccess = () => {
          const page: StoredPage | undefined = request.result;
          resolve(page && { rows: page.rows, hasMore: page.hasMore });
        };
        request.onerror = () => reject(request.error);
      });
    },
    async write(after, page) {
      if (page.rows.length > ENTRY_LIMIT) return;
      const rows = page.rows.map(metadataOnly);
      const entry: StoredPage = {
        uid, anchor: cursorKey(after), savedAt: Date.now(), priority: after ? 0 : 1, rows, hasMore: page.hasMore,
        refs: rows.map(row => refKey(uid, row.item.id)),
      };
      if (JSON.stringify(entry).length > MAX_PAGE_CHARS) return;
      const db = await database();
      const transaction = db.transaction("pages", "readwrite");
      const done = complete(transaction);
      const pages = transaction.objectStore("pages");
      pages.put(entry);
      const count = pages.count();
      count.onsuccess = () => {
        let excess = count.result - PAGE_LIMIT;
        if (excess <= 0) return;
        const request = pages.index("retention").openKeyCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          pages.delete(cursor.primaryKey);
          if (--excess > 0) cursor.continue();
        };
      };
      await done;
    },
    async invalidate(ids) {
      if (!ids.length) return;
      const db = await database();
      const transaction = db.transaction("pages", "readwrite");
      const done = complete(transaction);
      const pages = transaction.objectStore("pages");
      for (const id of ids) {
        const keys = pages.index("refs").getAllKeys(IDBKeyRange.only(refKey(uid, id)));
        keys.onsuccess = () => keys.result.forEach(key => pages.delete(key));
      }
      await done;
    },
  };
}
