import { sameIndexedRow, type HistoryCursor, type HistoryIndex, type HistoryPage, type HistoryRow } from "./historyIndex";
import { sameScreenshot, type DeviceRef, type ScreenshotDoc } from "./types";

export const RECENT_SCREENSHOTS = 16;
export const HISTORY_PAGE_SIZE = 32;
const VIEWPORT_LIMIT = 24;
const RICH_HISTORY_LIMIT = 96;
const RETRY_MS = 2_000;

export interface HistorySnapshot {
  rows: HistoryRow[];
  fromCache: boolean;
  pending?: boolean;
}

export interface HistoryFeed {
  watchRecent(next: (snapshot: HistorySnapshot) => void): () => void;
  watchPins(next: (snapshot: HistorySnapshot) => void): () => void;
  watchVisible(ids: string[], next: (snapshot: HistorySnapshot) => void): () => void;
  older(after: HistoryCursor): Promise<HistoryPage>;
  lookup(ids: string[]): Promise<HistoryRow[]>;
}

export function compareHistory(a: HistoryCursor, b: HistoryCursor): number {
  if (a.time && b.time) {
    const byTime = b.time[0] - a.time[0] || b.time[1] - a.time[1];
    if (byTime) return byTime;
  } else if (a.time || b.time) {
    return a.time ? -1 : 1;
  }
  return a.id === b.id ? 0 : a.id > b.id ? -1 : 1;
}

export interface HistorySubscription {
  unsubscribe(): void;
  loadMore(): void;
  setViewport(ids: string[]): void;
  remove(id: string): void;
}

interface HistoryOptions {
  feed: HistoryFeed;
  index: HistoryIndex;
  onChange(items: ScreenshotDoc[], hasMore: boolean): void;
  onRecent(items: ScreenshotDoc[]): void;
  seedPreview(item: ScreenshotDoc): void;
  onError?(error: unknown): void;
}

/** Only the head, pins and visible historic IDs are live. The accumulated
 * catalog keeps compact metadata, with historical previews in the thumbnail LRU. */
export function createScreenshotHistory({ feed, index, onChange, onRecent, seedPreview, onError }: HistoryOptions): HistorySubscription {
  const history = new Map<string, HistoryRow>();
  // The complete visited order is lightweight. Keep Storage capabilities only
  // for a small working set; old rows still carry their original object paths.
  const richHistory = new Map<string, ScreenshotDoc>();
  let ordered: HistoryCursor[] | undefined;
  const devices = new Map<string, DeviceRef>();
  const recent = new Map<string, HistoryRow>();
  let pins = new Map<string, HistoryRow>();
  const tentative = new Set<string>();
  let previous: ScreenshotDoc[] = [];
  let previousHasMore = false;
  let active = true;
  let authoritativeHead = false;
  let authoritativePins = false;
  let headTop: HistoryCursor | undefined;
  // Undefined is exhausted. Network and cache cursors are independent so a
  // cached page never skips a server range after a reconnect.
  let serverCursor: HistoryCursor | undefined;
  let cacheCursor: HistoryCursor | undefined;
  let epoch = 0;
  let pagesFromHead = 0;
  let pageChanges: Set<string> | undefined;
  let cacheChanges: Set<string> | undefined;
  let retryAt = 0;
  let retryDelay = RETRY_MS;
  let requested = false;
  let viewport: string[] = [];
  let watched: string[] = [];
  let stopVisible: (() => void) | undefined;
  let viewportTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let mutationClock = 0;
  const resolving = new Map<string, number>();

  const cacheOp = (work: Promise<void>) => void work.catch(() => {});
  function compact(row: HistoryRow): HistoryRow {
    const { device } = row.item;
    const key = device.deviceId;
    let shared = devices.get(key);
    if (!shared || shared.uid !== device.uid || shared.name !== device.name || shared.platform !== device.platform) {
      shared = device;
      devices.delete(key);
      devices.set(key, shared);
      if (devices.size > 64) devices.delete(devices.keys().next().value!);
    }
    if (shared === device && !row.item.preview && !row.item.thumbUrl && !row.item.fullUrl) return row;
    const { preview: _preview, thumbUrl: _thumbUrl, fullUrl: _fullUrl, ...item } = row.item;
    return { ...row, item: { ...item, device: shared } };
  }

  function remember(row: HistoryRow): boolean {
    const id = row.item.id;
    const current = history.get(id);
    const next = compact(row);
    const moved = !current || compareHistory(current.cursor, row.cursor) !== 0;
    if (moved && ordered) {
      const tail = ordered[ordered.length - 1];
      if (!current && (!tail || compareHistory(tail, row.cursor) < 0)) ordered.push(row.cursor);
      else ordered = undefined;
    }
    const changed = moved || !sameScreenshot(current!.item, next.item);
    if (moved) ordered = undefined;
    if (changed) history.set(id, next);
    const existing = richHistory.get(id);
    if (row.item.thumbUrl || row.item.fullUrl) {
      richHistory.delete(id);
      const { preview: _preview, ...withoutPreview } = row.item;
      richHistory.set(id, existing && sameScreenshot(existing, withoutPreview) ? existing : withoutPreview);
      if (richHistory.size > RICH_HISTORY_LIMIT) {
        const protectedIds = new Set(viewport);
        for (const key of richHistory.keys()) {
          if (!protectedIds.has(key)) {
            richHistory.delete(key);
            return true;
          }
        }
      }
    } else if (changed) {
      richHistory.delete(id);
    }
    return changed || existing !== richHistory.get(id);
  }

  function forget(id: string) {
    if (history.delete(id)) ordered = undefined;
    richHistory.delete(id);
  }

  function emit() {
    if (!active) return;
    if (!ordered) {
      ordered = [...history.values(), ...recent.values()].map(row => row.cursor).sort(compareHistory);
    }
    const ordinary: ScreenshotDoc[] = [];
    const pinned: ScreenshotDoc[] = [];
    for (const { id } of ordered) {
      const item = recent.get(id)?.item ?? richHistory.get(id) ?? history.get(id)?.item;
      if (!item) continue;
      const pin = pins.get(id)?.item;
      if (pin) {
        pinned.push(item.pinned && item.pinnedAt === pin.pinnedAt ? item : { ...item, pinned: true, pinnedAt: pin.pinnedAt });
      } else if (item.pinned && (!authoritativePins || recent.has(id))) {
        pinned.push(item);
      } else {
        ordinary.push(item.pinned ? { ...item, pinned: false, pinnedAt: null } : item);
      }
    }
    for (const [id, row] of pins) if (!history.has(id) && !recent.has(id)) pinned.push(row.item);
    pinned.sort((a, b) =>
      (b.pinnedAt ?? b.createdAt ?? 0) - (a.pinnedAt ?? a.createdAt ?? 0) || b.id.localeCompare(a.id));
    const merged = pinned.length ? pinned.concat(ordinary) : ordinary;
    const hasMore = Boolean(serverCursor || cacheCursor);
    if (hasMore === previousHasMore && merged.length === previous.length &&
        merged.every((item, i) => item === previous[i] || sameScreenshot(item, previous[i]))) return;
    previous = merged;
    previousHasMore = hasMore;
    onChange(merged, hasMore);
  }

  function drop(id: string) {
    if (recent.delete(id)) ordered = undefined;
    forget(id);
    pins.delete(id);
    tentative.delete(id);
    resolving.delete(id);
    pageChanges?.add(id);
    cacheChanges?.add(id);
  }

  function mergeCached(after: HistoryCursor | null, page: HistoryPage, changed?: Set<string>) {
    for (const row of page.rows) {
      const id = row.item.id;
      if ((after && compareHistory(row.cursor, after) <= 0) ||
          recent.has(id) || history.has(id) || changed?.has(id) || pageChanges?.has(id)) continue;
      tentative.add(id);
      remember(row);
    }
    emit();
  }

  function mergeServer(after: HistoryCursor | null, page: HistoryPage, changed: Set<string>) {
    const tail = page.rows[page.rows.length - 1]?.cursor;
    const ids = new Set(page.rows.map(row => row.item.id));
    for (const id of tentative) {
      const row = history.get(id);
      if (row && (!after || compareHistory(row.cursor, after) > 0) &&
          (!page.hasMore || (tail && compareHistory(row.cursor, tail) <= 0))) {
        tentative.delete(id);
        if (!ids.has(id)) forget(id);
      }
    }
    for (const row of page.rows) {
      const id = row.item.id;
      if (changed.has(id) || recent.has(id)) continue;
      seedPreview(row.item);
      remember(row);
      tentative.delete(id);
    }
  }

  /** Realtime query removal at the head can mean spill, deletion or unpin.
   * Read the small changed set by ID before updating the catalog. */
  function reconcile(ids: string[]) {
    const unique = [...new Set(ids)];
    if (!unique.length) return;
    const check = ++mutationClock;
    for (const id of unique) resolving.set(id, check);
    for (let offset = 0; offset < unique.length; offset += VIEWPORT_LIMIT) {
      const batch = unique.slice(offset, offset + VIEWPORT_LIMIT);
      void feed.lookup(batch).then(rows => {
        if (!active) return;
        const byId = new Map(rows.map(row => [row.item.id, row]));
        const stale: string[] = [];
        const updates: HistoryRow[] = [];
        for (const id of batch) {
          if (resolving.get(id) !== check) continue;
          resolving.delete(id);
          if (recent.has(id)) continue;
          const row = byId.get(id);
          if (row) {
            const existing = history.get(id);
            if (existing && !sameIndexedRow(existing, row)) {
              stale.push(id);
              updates.push(row);
            }
            remember(row);
            tentative.delete(id);
            pageChanges?.add(id);
          } else {
            drop(id);
            stale.push(id);
          }
        }
        if (stale.length) cacheOp(index.invalidate(stale, updates));
        emit();
      }).catch(error => {
        if (!active) return;
        for (const id of batch) if (resolving.get(id) === check) resolving.delete(id);
        onError?.(error);
      });
    }
  }

  function updateVisible() {
    const ids = viewport.filter(id => !recent.has(id) && !pins.has(id) && history.has(id)).sort();
    if (ids.length === watched.length && ids.every((id, i) => id === watched[i])) return;
    stopVisible?.();
    watched = ids;
    stopVisible = ids.length ? feed.watchVisible(ids, snapshot => {
      if (!active || watched !== ids || snapshot.fromCache || snapshot.pending) return;
      const byId = new Map(snapshot.rows.map(row => [row.item.id, row]));
      const stale: string[] = [];
      const updates: HistoryRow[] = [];
      let changed = false;
      for (const id of ids) {
        if (recent.has(id) || pins.has(id)) continue;
        resolving.delete(id);
        const row = byId.get(id);
        if (row) {
          const existing = history.get(id);
          seedPreview(row.item);
          if (existing && !sameIndexedRow(existing, row)) {
            stale.push(id);
            updates.push(row);
          }
          changed = remember(row) || changed;
          tentative.delete(id);
          pageChanges?.add(id);
        } else {
          changed = changed || !!history.get(id);
          drop(id);
          stale.push(id);
        }
      }
      if (stale.length) cacheOp(index.invalidate(stale, updates));
      if (changed) emit();
    }) : undefined;
  }

  function viewportNeedsPage(): boolean {
    const boundary = serverCursor;
    return !!boundary && viewport.some(id => {
      const row = history.get(id) ?? recent.get(id);
      return row && compareHistory(row.cursor, boundary) >= 0;
    });
  }

  function setViewport(ids: string[]) {
    const next = [...new Set(ids)].slice(0, VIEWPORT_LIMIT);
    if (next.length === viewport.length && next.every((id, i) => id === viewport[i])) return;
    viewport = next;
    clearTimeout(viewportTimer);
    if (!viewport.length) updateVisible();
    else viewportTimer = setTimeout(() => {
      updateVisible();
      if (viewportNeedsPage()) loadMore();
    }, 160);
  }

  function retryWhenNeeded() {
    if (retryTimer || !viewport.length) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (viewport.length && viewportNeedsPage()) loadMore();
    }, Math.max(0, retryAt - Date.now()));
  }

  function extendCache() {
    const after = cacheCursor;
    if (!after || cacheChanges) return;
    const generation = epoch;
    const changed = new Set<string>();
    cacheChanges = changed;
    let followBridge = false;
    void index.read(after).then(page => {
      if (!active || generation !== epoch || cacheCursor !== after) return;
      cacheCursor = page?.hasMore ? page.next ?? page.rows[page.rows.length - 1]?.cursor : undefined;
      followBridge = !!cacheCursor && !!page && page.rows.length < HISTORY_PAGE_SIZE &&
        compareHistory(after, cacheCursor) < 0;
      if (page) mergeCached(after, page, changed);
      else emit();
    }).catch(() => {}).finally(() => {
      cacheChanges = undefined;
      if (followBridge && active && generation === epoch) extendCache();
    });
  }

  function loadMore() {
    if (!active) return;
    extendCache();
    if (pageChanges) {
      requested = true;
      return;
    }
    const network = authoritativeHead && Date.now() >= retryAt ? serverCursor : undefined;
    if (!network) return;
    const generation = epoch;
    const changed = new Set<string>();
    pageChanges = changed;
    let serverApplied = false;
    void feed.older(network).then(page => {
      if (!active || generation !== epoch) return;
      serverApplied = true;
      retryAt = 0;
      retryDelay = RETRY_MS;
      serverCursor = page.hasMore ? page.rows[page.rows.length - 1]?.cursor : undefined;
      if (!cacheCursor || compareHistory(cacheCursor, network) <= 0 || !serverCursor) cacheCursor = serverCursor;
      mergeServer(network, page, changed);
      // Concurrent authoritative edits and deletions also win in the index.
      const nearHead = pagesFromHead++ < 3;
      if (!page.rows.some(row => changed.has(row.item.id))) cacheOp(index.write(network, page, nearHead));
      emit();
    }).catch(error => {
      if (!active || generation !== epoch) return;
      retryAt = Date.now() + retryDelay;
      retryDelay = Math.min(30_000, retryDelay * 2);
      onError?.(error);
      retryWhenNeeded();
    }).finally(() => {
      pageChanges = undefined;
      if (!active) return;
      const again = requested;
      requested = false;
      if (generation !== epoch || (serverApplied && again && viewportNeedsPage())) {
        loadMore();
      }
    });
  }

  void index.read(null).then(page => {
    if (!active || authoritativeHead || !page) return;
    cacheCursor = page.hasMore ? page.next ?? page.rows[page.rows.length - 1]?.cursor : undefined;
    mergeCached(null, page);
  }).catch(() => {});
  const stopRecent = feed.watchRecent(snapshot => {
    if (!active || (snapshot.fromCache && !snapshot.pending)) return;
    const nextIds = new Set(snapshot.rows.map(row => row.item.id));
    if (snapshot.pending) {
      for (const row of snapshot.rows) {
        if (!recent.has(row.item.id)) {
          forget(row.item.id);
          recent.set(row.item.id, row);
          ordered = undefined;
        }
      }
      emit();
      return;
    }
    if (authoritativeHead && snapshot.rows.length === recent.size &&
        snapshot.rows.every(row => {
          const existing = recent.get(row.item.id);
          return existing && compareHistory(existing.cursor, row.cursor) === 0 && sameScreenshot(existing.item, row.item);
        })) return;
    const previousTop = headTop;
    const tail = snapshot.rows[snapshot.rows.length - 1]?.cursor;
    const more = snapshot.rows.length === RECENT_SCREENSHOTS;
    const gap = !!previousTop && !!tail && compareHistory(tail, previousTop) < 0;
    if (!authoritativeHead || gap || !more) {
      pagesFromHead = 0;
      epoch++;
      serverCursor = more ? tail : undefined;
      cacheCursor = serverCursor;
    } else if (tail && serverCursor && compareHistory(serverCursor, tail) < 0) {
      serverCursor = tail;
      cacheCursor = tail;
      epoch++;
    }
    headTop = snapshot.rows[0]?.cursor;
    authoritativeHead = true;
    const left: string[] = [];
    const removed: string[] = [];
    for (const [id, row] of recent) {
      if (!nextIds.has(id)) {
        pageChanges?.add(id);
        if (tail && compareHistory(row.cursor, tail) > 0 && more) {
          remember(row);
          left.push(id);
        } else {
          forget(id);
          tentative.delete(id);
          removed.push(id);
        }
      }
    }
    ordered = undefined;
    recent.clear();
    for (const row of snapshot.rows) {
      forget(row.item.id);
      tentative.delete(row.item.id);
      resolving.delete(row.item.id);
      recent.set(row.item.id, row);
      pageChanges?.add(row.item.id);
    }
    if (!more) {
      // A short authoritative head covers the complete ordered collection.
      removed.push(...history.keys());
      history.clear();
      richHistory.clear();
      tentative.clear();
    }
    // A cached first page was provisional. New rows can bump cached IDs across
    // the boundary, but a missing ID inside the authoritative range is gone.
    for (const id of tentative) {
      const row = history.get(id);
      if (row && (!more || (tail && compareHistory(row.cursor, tail) <= 0))) {
        tentative.delete(id);
        forget(id);
        removed.push(id);
      }
    }
    if (removed.length) cacheOp(index.invalidate(removed));
    cacheOp(index.write(null, { rows: snapshot.rows, hasMore: more }));
    reconcile(left);
    emit();
    onRecent(snapshot.rows.map(row => row.item));
    updateVisible();
    if (gap && viewport.length) loadMore();
  });

  const stopPins = feed.watchPins(snapshot => {
    if (!active || snapshot.fromCache || snapshot.pending) return;
    if (authoritativePins && snapshot.rows.length === pins.size && snapshot.rows.every(row => {
      const existing = pins.get(row.item.id);
      return existing && sameScreenshot(existing.item, compact(row).item);
    })) return;
    const next = new Map(snapshot.rows.map(row => [row.item.id, compact(row)]));
    const left = [...pins.keys()].filter(id => !next.has(id) && (history.has(id) || recent.has(id)));
    pins = next;
    authoritativePins = true;
    reconcile(left);
    emit();
    updateVisible();
  });
  const online = () => {
    retryAt = 0;
    retryDelay = RETRY_MS;
    if (viewport.length && viewportNeedsPage()) loadMore();
  };
  window.addEventListener("online", online);
  return {
    unsubscribe() {
      active = false;
      clearTimeout(viewportTimer);
      clearTimeout(retryTimer);
      window.removeEventListener("online", online);
      stopRecent();
      stopPins();
      stopVisible?.();
    },
    loadMore,
    setViewport,
    remove(id) {
      if (!active) return;
      drop(id);
      cacheOp(index.invalidate([id]));
      emit();
    },
  };
}
