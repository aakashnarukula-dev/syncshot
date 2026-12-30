/**
 * Module-level thumbnail blob-URL cache + request pipeline for the edge rail.
 *
 * Why module-level: the column used to mint (and revoke) every blob URL inside
 * each tile's effect, so every collapse/re-expand replayed the full
 * IPC → decode → blob cycle for the whole visible column. URLs now live here,
 * survive any mount cycle, and are revoked ONLY on LRU eviction — reopening
 * the rail costs zero IPC for cached thumbs.
 *
 * Request hygiene: at most MAX_INFLIGHT `get_screenshot_thumbnail` calls run at
 * once (Rust gates decodes too, but an unbounded frontend fan-out still floods
 * the IPC channel and keeps abandoned work queued). Requests for tiles that
 * scroll away are cancelled while still queued. There is deliberately NO
 * timeout on the local call: abandoning it left the Rust decode running AND
 * fell through to a per-tile Firebase fetch — the remote fallback is now only
 * taken on a definite local error (the invoke rejecting).
 */

import { invoke } from "@tauri-apps/api/core";
import { LruCache } from "./lruCache";
import { TaskGate } from "./taskGate";

/** Longest side of the cached column thumbnail. ~2x the 240px column width so
 * it stays crisp on Retina while decoding ~50-100x faster than a full shot. */
export const THUMB_MAX_PX = 512;

// Keep a few viewport buffers hot even when the user browses a long library.
const CACHE_CAP = 64;
// Cloud thumbnails are tiny (~320px WebP). Eight parallel slots fill the rail
// quickly on a cold open without letting the 16-item Firestore page fan out
// without a bound.
const MAX_INFLIGHT = 8;

/** Definite local-thumbnail failure (Rust rejected) — the only case where the
 * tile may fall back to the remote Firebase URL. */
export class ThumbLocalError extends Error {}

const cache = new LruCache<string, { url: string; bytes: number; blob?: Blob }>(CACHE_CAP, (_path, entry) => {
  if (entry.url.startsWith("blob:")) URL.revokeObjectURL(entry.url);
}, { max: 6 * 1024 * 1024, sizeOf: entry => entry.bytes });
const gate = new TaskGate(MAX_INFLIGHT);

interface InflightEntry {
  promise: Promise<string | null>;
  refs: number;
  cancel: () => void;
  prioritize: () => void;
}
const inflight = new Map<string, InflightEntry>();

let session = 0;
export function thumbnailSession(): number { return session; }

function requestBytes(
  path: string,
  load: () => Promise<ArrayBuffer>,
  mime: string,
  visible = false,
  upgradePreview = false,
): ThumbRequest {
  const cached = cache.get(path);
  if (cached && !(upgradePreview && cached.url.startsWith("data:"))) {
    return { promise: Promise.resolve(cached.url), release: () => {}, prioritize: () => {} };
  }

  let entry = inflight.get(path);
  if (!entry) {
    const handle = gate.schedule(load, visible);
    const promise = handle.promise.then(
      (bytes) => {
        if (inflight.get(path) !== entry) return null;
        inflight.delete(path);
        if (bytes === null) return null;
        if (bytes.byteLength === 0) throw new ThumbLocalError("empty thumbnail");
        // Older WebKit thumbnails can be PNG despite the .webp object key.
        const header = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
        const type = header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff ? "image/jpeg"
          : header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 ? "image/png"
          : mime;
        const blob = new Blob([bytes], { type });
        const url = URL.createObjectURL(blob);
        cache.delete(path);
        cache.set(path, { url, blob, bytes: bytes.byteLength });
        return url;
      },
      (err) => {
        if (inflight.get(path) !== entry) return null;
        inflight.delete(path);
        throw err instanceof ThumbLocalError ? err : new ThumbLocalError(String(err));
      },
    );
    entry = { promise, refs: 0, cancel: handle.cancel, prioritize: handle.prioritize };
    inflight.set(path, entry);
  }

  if (visible) entry.prioritize();
  entry.refs += 1;
  let released = false;
  const tracked = entry;
  return {
    promise: entry.promise,
    prioritize: entry.prioritize,
    release: () => {
      if (released) return;
      released = true;
      tracked.refs -= 1;
      if (tracked.refs <= 0) tracked.cancel();
    },
  };
}

/** Synchronous cache hit (refreshes LRU recency) — lets a remounting tile
 * commit its thumbnail in its initial render, before any effect runs. */
export function getCachedThumbUrl(path: string): string | null {
  return cache.get(path)?.url ?? null;
}

/** Historical snapshots put inline hints in the bounded LRU, not the
 * catalog. An already mounted row can pick them up on the catalog update. */
export function peekInlineThumb(path: string): string | undefined {
  const url = cache.peek(path)?.url;
  return url?.startsWith("data:image/") ? url : undefined;
}

/** A blob URL cannot cross WebViews. Serialize only a single small preview
 * on open, reusing the same Blob backing the rail, never a full import. */
export async function editorThumbnail(path: string): Promise<string | undefined> {
  const entry = cache.get(path);
  if (!entry || entry.bytes > 192 * 1024) return;
  if (!entry.blob) return peekInlineThumb(path);
  const blob = entry.blob;
  const url = await new Promise<string | undefined>(resolve => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : undefined);
    reader.readAsDataURL(blob);
  });
  return cache.peek(path) === entry ? url : undefined;
}

/** Seed an in-memory preview without writing the selected image to disk. */
export function cacheThumbBlob(path: string, blob: Blob): string {
  const url = URL.createObjectURL(blob);
  cache.delete(path);
  cache.set(path, { url, blob, bytes: blob.size });
  return url;
}

/** Seed a tiny editor-generated preview synchronously across webviews. */
export function cacheThumbDataUrl(path: string, dataUrl: string): string {
  cache.delete(path);
  cache.set(path, { url: dataUrl, bytes: dataUrl.length * 2 });
  return dataUrl;
}

export interface ThumbRequest {
  /** Resolves to a blob URL, or null if the request was cancelled before it
   * started. Rejects with ThumbLocalError on a definite local failure. */
  promise: Promise<string | null>;
  /** The requesting tile went away. The queued IPC is dropped once no tile
   * still wants this path; an already-running request completes and caches. */
  release: () => void;
  prioritize: () => void;
}

export function requestThumbUrl(path: string, visible = false): ThumbRequest {
  return requestBytes(
    path,
    () => invoke<ArrayBuffer>("get_screenshot_thumbnail", { path, maxPx: THUMB_MAX_PX }),
    "image/png",
    visible,
  );
}

/**
 * Fetch a cloud thumbnail through Rust and keep the resulting blob URL in the
 * same bounded memory cache as local thumbnails. This avoids two WKWebView
 * problems at once: remote image requests no longer compete with full-image
 * prefetches, and a remounted tile paints synchronously from a stable blob URL
 * instead of waiting for a second cross-origin image load/onLoad cycle.
 *
 * `path` includes the screenshot content version, so an edited screenshot can
 * never reuse its predecessor's pixels. No screenshot bytes are persisted.
 */
export function requestRemoteThumbUrl(path: string, url: string, visible = false): ThumbRequest {
  return requestBytes(
    path,
    () => invoke<ArrayBuffer>("read_remote_image_bytes", { url }),
    "image/webp",
    visible,
    true,
  );
}

/** Warm a local staging screenshot's thumbnail before swapping it into the
 * rail. Keeping the previous tile visible until this resolves removes the
 * editor-save blank/shimmer frame. */
export async function primeThumb(path: string): Promise<string | null> {
  const request = requestThumbUrl(path);
  try {
    return await request.promise;
  } finally {
    request.release();
  }
}

/** Transfer a ready optimistic thumbnail to its stable cloud rail identity. */
export async function cloneThumb(from: string, to: string): Promise<void> {
  // The publisher may already have seeded the destination with its compact
  // WebP. Keep that instead of copying a full-size optimistic import preview.
  if (cache.get(to)) return;
  const started = session;
  const source = cache.get(from)?.url ?? await primeThumb(from);
  if (!source) return;
  const blob = await fetch(source).then((response) => response.blob());
  if (session === started && !cache.get(to) && cache.get(from)?.url === source) {
    cache.set(to, { url: URL.createObjectURL(blob), blob, bytes: blob.size });
  }
}

/** Shot deleted — drop (and revoke) its cached thumbnail immediately. */
export function dropThumb(path: string): void {
  inflight.get(path)?.cancel();
  inflight.delete(path);
  cache.delete(path);
}

/** Library wiped (sign-out) — drop and revoke everything. */
export function clearThumbs(): void {
  session++;
  for (const request of inflight.values()) request.cancel();
  inflight.clear();
  cache.clear();
}
