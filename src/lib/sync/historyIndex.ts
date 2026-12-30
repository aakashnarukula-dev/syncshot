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
  /** The original query boundary, which still works if its row was deleted. */
  next?: HistoryCursor;
}

export interface HistoryIndex {
  read(after: HistoryCursor | null): Promise<HistoryPage | undefined>;
  write(after: HistoryCursor | null, page: HistoryPage, nearHead?: boolean): Promise<void>;
  invalidate(ids: string[], replacements?: HistoryRow[]): Promise<void>;
}

const PAGE_LIMIT = 64;
const NEAR_HEAD_LIMIT = 4;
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

function pageBoundary(page: HistoryPage): HistoryCursor | undefined {
  return page.hasMore ? page.next ?? page.rows[page.rows.length - 1]?.cursor : undefined;
}

function cachedPage(page: StoredPage, rows = page.rows): HistoryPage {
  const next = pageBoundary(page);
  return { rows, hasMore: page.hasMore, ...(next && { next }) };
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
        const pages = db.transaction("pages").objectStore("pages");
        const request = pages.get([uid, cursorKey(after)]);
        request.onsuccess = () => {
          const page: StoredPage | undefined = request.result;
          if (page || !after) {
            resolve(page && cachedPage(page));
            return;
          }
          // A new screenshot can shift a boundary into the middle of a
          // cached page. Use its known suffix before asking the server.
          const candidates = pages.index("refs").getAll(IDBKeyRange.only(refKey(uid, after.id)));
          candidates.onsuccess = () => {
            let best: HistoryPage | undefined;
            for (const entry of candidates.result as StoredPage[]) {
              const position = entry.rows.findIndex(row => cursorKey(row.cursor) === cursorKey(after));
              if (position < 0 || position === entry.rows.length - 1) continue;
              const matched = cachedPage(entry, entry.rows.slice(position + 1));
              if (!best || matched.rows.length > best.rows.length) best = matched;
            }
            resolve(best);
          };
          candidates.onerror = () => reject(candidates.error);
        };
        request.onerror = () => reject(request.error);
      });
    },
    async write(after, page, nearHead = false) {
      if (page.rows.length > ENTRY_LIMIT) return;
      const rows = page.rows.map(metadataOnly);
      const entry: StoredPage = {
        uid, anchor: cursorKey(after), savedAt: Date.now(), priority: after ? Number(nearHead) : 2, rows,
        hasMore: page.hasMore, next: pageBoundary(page),
        refs: rows.map(row => refKey(uid, row.item.id)),
      };
      if (JSON.stringify(entry).length > MAX_PAGE_CHARS) return;
      const db = await database();
      const transaction = db.transaction("pages", "readwrite");
      const done = complete(transaction);
      const pages = transaction.objectStore("pages");
      const prune = () => {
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
      };
      const save = (bridged = false) => {
        pages.put(entry);
        if (!nearHead && !bridged) {
          prune();
          return;
        }
        // Retain the first few older pages for a relaunch even if the user
        // browses thousands of screenshots. Older head boundaries yield space.
        const range = IDBKeyRange.bound([1, 0], [1, Number.MAX_SAFE_INTEGER]);
        const protectedPages = pages.index("retention").openCursor(range, "prev");
        let retained = 0;
        protectedPages.onsuccess = () => {
          const cursor = protectedPages.result;
          if (!cursor) {
            prune();
            return;
          }
          const old = cursor.value as StoredPage;
          if (old.uid === uid && old.anchor !== "null" && ++retained > NEAR_HEAD_LIMIT) {
            cursor.update({ ...old, priority: 0 });
          }
          cursor.continue();
        };
      };
      if (!after && entry.next) {
        const previous = pages.get([uid, entry.anchor]);
        previous.onsuccess = () => {
          const old: StoredPage | undefined = previous.result;
          const matching = old?.rows.findIndex(row => cursorKey(row.cursor) === cursorKey(entry.next!)) ?? -1;
          if (old && matching >= 0 && matching < old.rows.length - 1) {
            const suffix = old.rows.slice(matching + 1);
            const key = cursorKey(entry.next!);
            // A previous complete page at this anchor is better than a bridge.
            const existing = pages.get([uid, key]);
            existing.onsuccess = () => {
              if (!existing.result) pages.put({
                ...old, anchor: key, priority: 1, savedAt: entry.savedAt, rows: suffix, next: pageBoundary(old),
                refs: suffix.map(row => refKey(uid, row.item.id)),
              });
              save(!existing.result);
            };
          } else save();
        };
      } else save();
      await done;
    },
    async invalidate(ids, replacements = []) {
      if (!ids.length) return;
      const db = await database();
      const transaction = db.transaction("pages", "readwrite");
      const done = complete(transaction);
      const pages = transaction.objectStore("pages");
      const refs = pages.index("refs");
      const dirty = new Set(ids);
      const updated = new Map(replacements.map(row => [row.item.id, metadataOnly(row)]));
      const seen = new Set<string>();
      for (const id of dirty) {
        const request = refs.getAll(IDBKeyRange.only(refKey(uid, id)));
        request.onsuccess = () => {
          for (const entry of request.result as StoredPage[]) {
            if (seen.has(entry.anchor)) continue;
            seen.add(entry.anchor);
            const rows = entry.rows.flatMap(row => {
              if (!dirty.has(row.item.id)) return [row];
              const replacement = updated.get(row.item.id);
              return replacement && cursorKey(row.cursor) === cursorKey(replacement.cursor) ? [replacement] : [];
            });
            pages.put({
              ...entry, rows, next: pageBoundary(entry),
              refs: rows.map(row => refKey(uid, row.item.id)),
            });
          }
        };
      }
      await done;
    },
  };
}
