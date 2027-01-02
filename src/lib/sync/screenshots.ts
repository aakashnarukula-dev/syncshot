/**
 * SyncShot sync — Firestore listener + thumbnail-first publisher.
 *
 * Publish path (capturing device):
 *   read PNG bytes -> sha256 -> dedupe query -> 320px WebP thumb (canvas)
 *   -> upload thumb -> setDoc(status:'thumb') -> upload full.png
 *   -> updateDoc(status:'full', fullPath, bytes)
 *
 * Receive path: subscribe to a small newest-first page. Tiles stream the tiny
 * cloud thumbnail directly. Dragging stages a small window of originals on disk.
 */

import { clearDragFiles, dragFileSession, parkDragFile } from "./dragFiles";
import { Channel, invoke } from "@tauri-apps/api/core";
import {
  collection,
  deleteDoc,
  doc,
  documentId,
  getDocsFromServer,
  runTransaction,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  startAfter,
  updateDoc,
  where,
  Timestamp,
  type DocumentData,
  type Query,
  type QueryDocumentSnapshot,
} from "firebase/firestore";
import { deleteObject, getDownloadURL, ref, uploadBytes } from "firebase/storage";
import { removeHistoryScreenshot, renameCapturePath, useSyncStore } from "@/stores/syncStore";
import {
  cloudScreenshotId,
  cloudScreenshotPath,
  isCloudScreenshotPath,
  isImportScreenshotPath,
  isSyncedCacheFile,
  screenshotById,
} from "./order";
import { db, storage } from "./firebase";
import { sha256Hex } from "./hash";
import { retryWatch } from "./retryWatch";
import { screenshotHistoryIndex, type HistoryCursor, type HistoryRow } from "./historyIndex";
import { createScreenshotHistory, HISTORY_PAGE_SIZE, RECENT_SCREENSHOTS, type HistorySnapshot } from "./screenshotHistory";
import { makeInlineThumb, makeThumb } from "./thumbs";
import { createDownloadUrlCache } from "./downloadUrlCache";
import { cacheThumbBlob, cacheThumbDataUrl, getCachedThumbUrl, requestRemoteThumbUrl, thumbnailSession } from "@/lib/thumbCache";
import { RAIL_THUMB_BUFFER } from "@/lib/railWindow";
import { TaskGate } from "@/lib/taskGate";
import {
  imageSizeError,
  type DeviceRef,
  type ScreenshotDoc,
} from "./types";

function screenshotsCol(uid: string) {
  return collection(db, "users", uid, "screenshots");
}

/**
 * Read a LOCAL cache file's raw, full-res bytes via Rust IPC.
 *
 * We do NOT use `fetch(convertFileSrc(path))` here: the RELEASE webview runs on
 * the `http://localhost:38217` origin, which CANNOT CORS-load an `asset://`
 * URL, so that fetch REJECTS for local files in release (it only happened to
 * work in `tauri dev`, whose `tauri://localhost` origin is exempt). Reading the
 * bytes in Rust is origin-independent — works in dev AND release — and is the
 * own-capture twin of how RECEIVED shots already avoid CORS (Rust HTTP fetch in
 * `saveReceivedScreenshot`). `read_image_bytes` returns a `tauri::ipc::Response`
 * so this resolves to an ArrayBuffer, not a JSON number array.
 */
async function readLocalBytes(path: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>("read_image_bytes", { path });
}

function tsToMillis(value: unknown): number | null {
  return value instanceof Timestamp ? value.toMillis() : null;
}

// New clients carry small previews in the owner-only realtime snapshot.
// Keep large previews and legacy clients on the existing Storage path.
export function inlinePreview(value: unknown): string | null {
  return typeof value === "string" && value.length <= 22_000 &&
    /^data:image\/(?:webp|jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null;
}

async function encodePreview(thumb: Blob): Promise<string | null> {
  if (!thumb.size) return null;
  if (thumb.size > 3000) return inlinePreview(await makeInlineThumb(thumb));
  const bytes = new Uint8Array(await readBlobArrayBuffer(thumb));
  return inlinePreview(`data:${thumb.type};base64,${btoa(String.fromCharCode(...bytes))}`);
}

function mapDoc(id: string, data: DocumentData): ScreenshotDoc {
  return {
    id,
    sha256: data.sha256 ?? "",
    createdAt: tsToMillis(data.createdAt),
    device: (data.device ?? { uid: "", name: "", platform: "mac" }) as DeviceRef,
    width: data.width ?? 0,
    height: data.height ?? 0,
    bytes: data.bytes ?? 0,
    // Honor the uploader's REAL type — a phone (e.g. Samsung) screenshot is
    // JPEG (mime "image/jpeg", full.jpg). Forcing "image/png" here is what made
    // the save/paste/download path write `.png` over JPEG bytes → no preview.
    mime: typeof data.mime === "string" && data.mime ? data.mime : "image/png",
    thumbPath: data.thumbPath ?? "",
    thumbUrl: data.thumbUrl ?? null,
    preview: inlinePreview(data.preview),
    fullPath: data.fullPath ?? null,
    fullUrl: data.fullUrl ?? null,
    status: data.status === "full" ? "full" : "thumb",
    pinned: data.pinned === true,
    pinnedAt: tsToMillis(data.pinnedAt),
  };
}

function historyRow(snapshot: QueryDocumentSnapshot): HistoryRow {
  const data = snapshot.data({ serverTimestamps: "estimate" });
  const createdAt = data.createdAt;
  return {
    item: mapDoc(snapshot.id, data),
    cursor: {
      id: snapshot.id,
      time: createdAt instanceof Timestamp ? [createdAt.seconds, createdAt.nanoseconds] : null,
    },
  };
}

function afterScreenshot(cursor: HistoryCursor) {
  const value = cursor.time ? new Timestamp(...cursor.time) : null;
  return startAfter(value, cursor.id);
}

/** One small live feed, a pin query, and one viewport watch for older rows.
 * Paging uses the complete Firestore cursor, including the doc ID tie-breaker. */
export function subscribeScreenshots(
  uid: string,
  onChange: (items: ScreenshotDoc[], hasMore: boolean) => void,
  onRecent: (items: ScreenshotDoc[]) => void,
  onError?: (err: unknown) => void,
) {
  const col = screenshotsCol(uid);
  const ordered = [orderBy("createdAt", "desc"), orderBy(documentId(), "desc")];
  const byIds = (ids: string[]) => query(col, where(documentId(), "in", ids));
  const watch = (source: Query<DocumentData>, next: (snapshot: HistorySnapshot) => void) =>
    retryWatch((healthy, failed) => onSnapshot(source, { includeMetadataChanges: true }, snapshot => {
      if (!snapshot.metadata.fromCache) healthy();
      next({
        rows: snapshot.docs.map(historyRow),
        fromCache: snapshot.metadata.fromCache,
        pending: snapshot.metadata.hasPendingWrites,
      });
    }, failed), onError);
  return createScreenshotHistory({
    feed: {
      watchRecent: next => watch(query(col, ...ordered, limit(RECENT_SCREENSHOTS)), next),
      watchPins: next => watch(query(col, where("pinned", "==", true)), next),
      watchVisible: (ids, next) => watch(byIds(ids), next),
      async older(after) {
        const snapshot = await getDocsFromServer(query(col, ...ordered, afterScreenshot(after), limit(HISTORY_PAGE_SIZE)));
        // These are already-published historical rows. A locally pending
        // mutation must not become a durable cursor or an authoritative absence.
        if (snapshot.metadata.hasPendingWrites) throw new Error("Screenshot history has pending changes");
        return { rows: snapshot.docs.map(historyRow), hasMore: snapshot.size === HISTORY_PAGE_SIZE };
      },
      async lookup(ids) {
        const snapshot = await getDocsFromServer(byIds(ids));
        if (snapshot.metadata.hasPendingWrites) throw new Error("Screenshot history has pending changes");
        return snapshot.docs.map(historyRow);
      },
    },
    index: screenshotHistoryIndex(uid),
    onChange,
    onRecent,
    seedPreview(item) {
      const path = cloudScreenshotPath(item.id, item.sha256);
      if (item.preview && !getCachedThumbUrl(path)) cacheThumbDataUrl(path, item.preview);
    },
    onError,
  });
}

export async function setScreenshotPinned(uid: string, id: string, pinned: boolean, pinnedAt?: number | null): Promise<void> {
  const timestamp = pinnedAt == null ? serverTimestamp() : Timestamp.fromMillis(pinnedAt);
  await updateDoc(doc(screenshotsCol(uid), id), { pinned, pinnedAt: pinned ? timestamp : null });
}

/**
 * Adopt the doc-id filename for a locally-captured cache file: rename its
 * on-disk file IN PLACE from the capture name (`shot_{ts}.png`, no embedded id)
 * to `{docId}.png`, then swap the pill column's path reference to match.
 *
 * This is the real fix for own-device captures showing "Unavailable" / their
 * copy-link copying nothing. The pill column renders LOCAL cache files; a
 * RECEIVED shot is cached as `{docId}.png`, so the tile resolves its backing
 * cloud doc straight from the filename (`cacheDocId` -> `findDocForCachePath`)
 * and the render fallback / copy-link doc lookup / tap-open all work. An own
 * capture was stuck as `shot_{ts}.png` (no id), so those recovery paths had
 * nothing to resolve. Giving it the SAME `{docId}.png` name closes the gap.
 *
 * We RENAME rather than write a SECOND `{docId}.png` (the naive "obvious fix"):
 * the column polls the cache dir, so two files for one capture would DOUBLE the
 * tile. The path swap keeps the live column consistent without the poll
 * mistaking the rename for a brand-new shot. Best-effort: returns the new path,
 * or the original if the rename is a no-op / fails (the path->docId map below
 * still backs the cloud fallback). The bytes are NOT re-read — a rename reuses
 * the file already on disk.
 */
async function adoptCloudIdentity(path: string, docId: string, version?: string): Promise<string> {
  const cloudPath = cloudScreenshotPath(docId, version);
  useSyncStore.getState().mapLocalCapture(path, docId);
  renameCapturePath(path, cloudPath);
  return cloudPath;
}

/** What a publish attempt resolved to — used by backfill to feed its ledger. */
interface PublishOutcome {
  /** True when a NEW doc was created (false = sha256 dupe no-op). */
  published: boolean;
  /** The backing cloud doc id (new or pre-existing dupe). */
  docId: string;
  sha256: string;
  /** The file's path AFTER the doc-id rename (== input path if rename failed). */
  finalPath: string;
  fullPath: string;
  fullUrl?: string;
}

const IMPORT_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

function normalizedImageMime(mime: string): string {
  const normalized = mime.toLowerCase();
  if (!IMPORT_IMAGE_MIMES.has(normalized)) {
    throw new Error("Choose a PNG, JPEG, GIF, or WebP image");
  }
  return normalized;
}

function extensionForMime(mime: string): string {
  if (mime === "image/jpeg") return "jpg";
  return mime.slice("image/".length);
}

function readBlobArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === "function") return blob.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error("Could not read image"));
    reader.readAsArrayBuffer(blob);
  });
}

async function uploadFullImage(uid: string, id: string, blob: Blob, mime: string) {
  const fullRef = ref(storage, `users/${uid}/screenshots/${id}/full.${extensionForMime(mime)}`);
  await uploadBytes(fullRef, blob, { contentType: mime });
  const fullUrl = await getDownloadURL(fullRef);
  return { status: "full", fullPath: fullRef.fullPath, fullUrl, bytes: blob.size };
}

async function publishForHash(
  uid: string,
  device: DeviceRef,
  path: string,
  sha256: string,
  blob: Blob,
  mime: string,
  eagerThumb = true,
  adoptAfterFull = false,
  completeBeforePublish = false,
): Promise<PublishOutcome> {
  const thumbPromise = eagerThumb ? makeThumb(blob) : null;
  // Hash lookup can take longer than decoding. Observe early decode failures
  // even when a complete duplicate makes a thumbnail unnecessary.
  void thumbPromise?.catch(() => {});
  const dupes = await getDocsFromServer(query(screenshotsCol(uid), where("sha256", "==", sha256)));
  const existing = dupes.docs.find((item) => {
    const data = item.data();
    return data.fullPath && data.status !== "thumb";
  }) ?? dupes.docs[0];
  if (existing) {
    const data = existing.data();
    let fullPath: string = data.fullPath;
    let fullUrl: string | undefined = data.fullUrl;
    if (!data.fullPath || data.status === "thumb") {
      // A previous upload stopped after its preview. Keep its ID and timestamp,
      // and keep the local original until the full object and metadata exist.
      const full = await uploadFullImage(uid, existing.id, blob, mime);
      await updateDoc(existing.ref, full);
      ({ fullUrl, fullPath } = full);
    }
    const cloudPath = cloudScreenshotPath(existing.id, sha256);
    const preview = thumbPromise ? await thumbPromise.catch(() => null) : null;
    if (preview) cacheThumbBlob(cloudPath, preview.thumb);
    const finalPath = await adoptCloudIdentity(path, existing.id, sha256);
    return { published: false, docId: existing.id, sha256, finalPath, fullPath, fullUrl };
  }

  const { width, height, thumb } = await (thumbPromise ?? makeThumb(blob));
  const id = `sha256-${sha256}`;
  const docRef = doc(screenshotsCol(uid), id);
  useSyncStore.getState().mapLocalCapture(path, id);

  const thumbRef = ref(storage, `users/${uid}/screenshots/${id}/thumb.webp`);
  const thumbnailUpload = uploadBytes(thumbRef, thumb, { contentType: thumb.type || "image/webp" });
  const originalUpload = uploadFullImage(uid, id, blob, mime);
  void originalUpload.catch(() => {});
  await thumbnailUpload;
  const thumbUrl = await getDownloadURL(thumbRef);

  const cloudPath = cloudScreenshotPath(id, sha256);
  cacheThumbBlob(cloudPath, thumb);
  let finalPath = cloudPath;

  const metadata = {
    sha256,
    createdAt: serverTimestamp(),
    device,
    width,
    height,
    bytes: blob.size,
    mime,
    thumbPath: thumbRef.fullPath,
    preview: await encodePreview(thumb).catch(() => null),
    thumbUrl,
    fullPath: null,
    fullUrl: null,
    status: "thumb",
  };

  // Android uses the same content ID. Never downgrade a concurrent full
  // document or reset its original timestamp when both devices publish.
  // Imports and editor replacements become visible only once both objects exist.
  const completed = completeBeforePublish ? await originalUpload : null;
  const created = await runTransaction(db, async (transaction) => {
    const snapshot = await transaction.get(docRef);
    if (snapshot.exists()) {
      transaction.update(docRef, { thumbUrl, ...completed });
      return false;
    }
    transaction.set(docRef, { ...metadata, ...completed });
    return true;
  });

  // Keep the optimistic staging identity until Firestore contains its cloud
  // replacement. Renaming before setDoc let the rail synchronizer observe a
  // cloud path absent from the snapshot and briefly remove it (or show both).
  if (!adoptAfterFull) finalPath = await adoptCloudIdentity(path, id, sha256);

  const full = completed ?? await originalUpload;
  if (!completed) await updateDoc(docRef, full);
  if (adoptAfterFull) finalPath = await adoptCloudIdentity(path, id, sha256);
  return { published: created, docId: id, sha256, finalPath, fullUrl: full.fullUrl, fullPath: full.fullPath };
}

const uploadsByHash = new Map<string, Promise<PublishOutcome>>();

async function publishBlobDetailed(
  uid: string, device: DeviceRef, path: string, buf: ArrayBuffer,
  blob: Blob, mime: string, eagerThumb: boolean, adoptAfterFull: boolean,
  completeBeforePublish = false,
): Promise<PublishOutcome> {
  const sizeError = imageSizeError(blob.size);
  if (sizeError) throw new Error(sizeError);
  const sha = await sha256Hex(buf);
  const key = `${uid}/${sha}`;
  const active = uploadsByHash.get(key);
  if (active) {
    const result = await active;
    await adoptCloudIdentity(path, result.docId, sha);
    return { ...result, published: false };
  }
  const upload = publishForHash(uid, device, path, sha, blob, mime, eagerThumb, adoptAfterFull, completeBeforePublish);
  uploadsByHash.set(key, upload);
  try { return await upload; }
  finally { uploadsByHash.delete(key); }
}

export interface PublishScreenshotResult {
  published: boolean;
  docId: string;
  cloudPath: string;
}

async function publishScreenshotDetailed(
  uid: string,
  device: DeviceRef,
  path: string,
  eagerThumb = true,
  adoptAfterFull = false,
  completeBeforePublish = false,
): Promise<PublishOutcome> {
  const buf = await readLocalBytes(path);
  return publishBlobDetailed(
    uid,
    device,
    path,
    buf,
    new Blob([buf], { type: "image/png" }),
    "image/png",
    eagerThumb,
    adoptAfterFull,
    completeBeforePublish,
  );
}

/** Upload a manually selected image straight from browser memory. The source
 * file is never copied into SyncShot's Application Support directory. */
export async function publishImportedImage(
  uid: string,
  device: DeviceRef,
  stagingPath: string,
  file: File,
): Promise<PublishScreenshotResult> {
  const sizeError = imageSizeError(file.size);
  if (sizeError) throw new Error(sizeError);
  const mime = normalizedImageMime(file.type);
  const buf = await readBlobArrayBuffer(file);
  const outcome = await publishBlobDetailed(
    uid,
    device,
    stagingPath,
    buf,
    file,
    mime,
    true,
    true,
    true,
  );
  return {
    published: outcome.published,
    docId: outcome.docId,
    cloudPath: outcome.finalPath,
  };
}

/**
 * Publish a locally-captured screenshot file at `path` to the library.
 * No-op (returns false) if an identical image (same sha256) already exists.
 */
const capturePublications = new Map<string, Promise<boolean>>();

/** A crop can finish before the original capture upload. Deletion must wait
 * for that upload so a late setDoc cannot bring the original back. */
export async function waitForScreenshotPublish(path: string): Promise<void> {
  await capturePublications.get(path);
}

export function publishScreenshot(
  uid: string,
  device: DeviceRef,
  path: string,
): Promise<boolean> {
  const existing = capturePublications.get(path);
  if (existing) return existing;
  const pending = (async () => {
    const outcome = await publishScreenshotDetailed(uid, device, path, true, true);
    await invoke("delete_file", { path }).catch(() => {});
    return outcome.published;
  })();
  capturePublications.set(path, pending);
  void pending.finally(() => {
    if (capturePublications.get(path) === pending) capturePublications.delete(path);
  }).catch(() => {});
  return pending;
}

/** Publish an editor replacement and reveal which cloud document owns it.
 * The doc id matters when the edited bytes dedupe to the original: callers
 * must not delete that same document after the upload resolves. */
export async function publishScreenshotReplacement(
  uid: string,
  device: DeviceRef,
  path: string,
): Promise<PublishScreenshotResult> {
  const outcome = await publishScreenshotDetailed(uid, device, path, true, true, true);
  await invoke("delete_file", { path }).catch(() => {});
  return {
    published: outcome.published,
    docId: outcome.docId,
    cloudPath: outcome.finalPath,
  };
}

/**
 * Resolve a PUBLIC, shareable download URL for a locally-captured screenshot
 * at `path`, uploading it to the library first if it isn't synced yet.
 *
 * Reuses the publisher's content-addressed dedup (same sha256): if a doc for
 * this image already exists with its full.png uploaded, we reuse that Storage
 * object; if only the thumb exists we finish the full upload onto the same doc;
 * otherwise we run the full thumb+doc+full publish. The returned URL carries a
 * long-lived download token that anyone can open (capability, not rule-gated).
 */
export async function shareScreenshotLink(
  uid: string,
  device: DeviceRef,
  path: string,
): Promise<string> {
  const cloudDoc = await waitForScreenshotOriginal(path);
  if (cloudDoc?.status === "full" && cloudDoc.fullPath) return cloudDoc.fullUrl ?? downloadUrls.get(cloudDoc.fullPath);
  if (isCloudScreenshotPath(path)) {
    throw new Error("Screenshot is still uploading");
  }
  const result = await publishScreenshotDetailed(uid, device, path, false, true);
  return result.fullUrl ?? downloadUrls.get(result.fullPath);
}

/** Image extensions the cache / save / paste path recognizes (lowercase, no
 *  dot). `jpeg` normalizes to `jpg`. Mirrors the Rust sniff set. */
const KNOWN_IMAGE_EXTS: Record<string, string> = {
  png: "png",
  jpg: "jpg",
  jpeg: "jpg",
  gif: "gif",
  webp: "webp",
  heic: "heic",
  heif: "heic",
};

/** Map an image MIME type to its file extension, or null if unrecognized. */
function extFromMime(mime?: string | null): string | null {
  if (!mime) return null;
  const sub = mime.toLowerCase().replace(/^image\//, "");
  return KNOWN_IMAGE_EXTS[sub] ?? null;
}

/** Extract a known image extension from a Storage object path (e.g. the
 *  uploader's `…/full.jpg`), or null if absent/unrecognized. */
function extFromStoragePath(path?: string | null): string | null {
  if (!path) return null;
  const base = path.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return null;
  return KNOWN_IMAGE_EXTS[base.slice(dot + 1).toLowerCase()] ?? null;
}

/**
 * The on-disk cache filename a received shot should be saved under, deriving the
 * extension from the screenshot's REAL type rather than hardcoding `.png`:
 * `doc.mime` first (the uploader's content type), then the Storage object's own
 * extension (`full.jpg`), falling back to `png`. Rust still re-sniffs the bytes
 * and corrects the extension if needed (see `synced_filename_for`), but starting
 * from the true type means a valid format Rust's magic-byte sniff doesn't cover
 * still lands with a sensible extension — never a JPEG written as `.png` (which
 * is what stripped the Finder/QuickLook preview on phone screenshots).
 */
export function receivedCacheName(item: ScreenshotDoc): string {
  const ext = extFromMime(item.mime) ?? extFromStoragePath(item.fullPath) ?? "png";
  return `${item.id}.${ext}`;
}

/**
 * Materialize a received full screenshot in the system temp directory for a
 * short-lived native operation. No persistent SyncShot cache is written.
 *
 * The raw bytes are fetched in RUST, not the webview: we resolve the full
 * image's tokenized `getDownloadURL` (a capability that bypasses Storage rules
 * AND CORS) and hand the URL to the `download_synced_image` command. The
 * webview's `getBytes()`/`getBlob()` would issue a cross-origin XHR the bucket
 * blocks without CORS config, so a 2nd device's upload (e.g. Android) could not
 * be saved here; Rust HTTP is not subject to webview CORS, making cross-device
 * receive work with zero bucket-CORS setup.
 */
export async function saveReceivedScreenshot(
  item: ScreenshotDoc,
): Promise<string> {
  if (!item.fullPath) throw new Error("Screenshot has no full image yet");
  const url = await downloadUrls.get(item.fullPath);
  try {
    return await invoke<string>("download_temporary_image", {
      url,
      name: receivedCacheName(item),
    });
  } catch (err) {
    // The cached URL may be stale (object replaced/revoked) — drop it so the
    // caller's retry resolves a fresh one.
    downloadUrls.invalidate(item.fullPath);
    throw err;
  }
}

/**
 * Module-level download-URL cache: tokenized URLs are long-lived capabilities,
 * so N tiles resolving the same Storage path within an hour cost ONE RPC
 * total (in-flight dedup included) instead of one per tile per mount.
 */
const downloadUrls = createDownloadUrlCache((p) => getDownloadURL(ref(storage, p)));
const pendingThumbUrlBackfills = new Set<string>();

/** Upgrade older visible docs with direct thumbnail URLs. This only
 * resolves Storage metadata; it does not download or persist image bytes.
 * Later rail paints skip Storage RPCs entirely. Full-image URL resolution is
 * deliberately action-only so it never competes with visible thumbnails. */
export function backfillScreenshotThumbUrls(uid: string, items: ScreenshotDoc[]): void {
  // Every item here belongs to the bounded, lazy Firestore window (16 docs per
  // page), never the whole library. Backfill every loaded legacy doc once so
  // later scrolling can render its direct URL immediately instead of repeating
  // a slow Storage metadata lookup for each remounted tile.
  for (const item of items) {
    const needsThumb = !!item.thumbPath && !item.thumbUrl && !item.preview;
    if (!needsThumb || pendingThumbUrlBackfills.has(item.id)) continue;
    pendingThumbUrlBackfills.add(item.id);
    void storageDownloadUrl(item.thumbPath, item.sha256)
      .then((thumbUrl) => updateDoc(doc(screenshotsCol(uid), item.id), { thumbUrl }))
      .catch(() => {})
      .finally(() => pendingThumbUrlBackfills.delete(item.id));
  }
}

/**
 * Resolve a tokenized download URL for a Storage object (thumb or full image).
 * The `?token=` is a capability that bypasses Storage security rules AND CORS,
 * so the URL renders directly in an `<img src>` with NO bucket-CORS config —
 * unlike getBytes()/getBlob(), whose cross-origin XHR the bucket blocks without
 * CORS. The webview's CSP img-src must allow firebasestorage.googleapis.com.
 *
 * Cached (~1h TTL + in-flight dedup) — call freely per tile render.
 */
export async function storageDownloadUrl(
  storagePath: string,
  contentVersion?: string,
): Promise<string> {
  const url = await downloadUrls.get(storagePath);
  if (!contentVersion) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}syncshotVersion=${encodeURIComponent(contentVersion)}`;
}

// Five screenshots fit in the rail. Keep twelve more tiny thumbnails hot below
// the viewport so a fast trackpad scroll never outruns the download queue.
// Full-resolution bytes are action-only: eager full-image prefetch consumed the
// same network as thumbnails and fresh mobile auto-copy, producing minute-long
// stalls on slower links.
export const RAIL_VISIBLE_SCREENSHOTS = 5;
export const RAIL_THUMB_BUFFER_SCREENSHOTS = RAIL_THUMB_BUFFER;

function versionedDirectUrl(url: string, version: string): string {
  if (!version || url.includes("syncshotVersion=")) return url;
  return `${url}${url.includes("?") ? "&" : "?"}syncshotVersion=${encodeURIComponent(version)}`;
}

/** Resolve exact versioned thumbnail URL used by both rail preloader and
 * editor. Sharing one resolver matters because Rust's RAM cache is URL-keyed:
 * an unversioned editor URL would miss bytes already warmed under the
 * versioned URL and download the same image again on click. */
export async function resolveScreenshotThumbnailUrl(
  item: ScreenshotDoc,
): Promise<string | null> {
  if (item.thumbPath) {
    return item.thumbUrl
      ? versionedDirectUrl(item.thumbUrl, item.sha256)
      : storageDownloadUrl(item.thumbPath, item.sha256);
  }
  // Legacy documents predate cloud thumbnails. They remain lazy and bounded,
  // but use the full object as a last-resort source until rewritten by an edit.
  if (!item.fullPath) return null;
  return item.fullUrl
    ? versionedDirectUrl(item.fullUrl, item.sha256)
    : storageDownloadUrl(item.fullPath, item.sha256);
}

/** Resolve the exact versioned full-image URL shared by open/copy/download. */
export async function resolveScreenshotFullImageUrl(
  item: ScreenshotDoc,
): Promise<string | null> {
  if (item.status !== "full" || !item.fullPath) return null;
  return item.fullUrl
    ? versionedDirectUrl(item.fullUrl, item.sha256)
    : storageDownloadUrl(item.fullPath, item.sha256);
}

async function primeCloudThumbnail(item: ScreenshotDoc): Promise<void> {
  const path = cloudScreenshotPath(item.id, item.sha256);
  if (getCachedThumbUrl(path)) return;
  if (item.preview) {
    cacheThumbDataUrl(path, item.preview);
    return;
  }
  const session = thumbnailSession();
  const url = await resolveScreenshotThumbnailUrl(item);
  if (!url || thumbnailSession() !== session) return;
  const request = requestRemoteThumbUrl(
    cloudScreenshotPath(item.id, item.sha256),
    url,
  );
  try {
    await request.promise;
  } finally {
    request.release();
  }
}

/** Queue visible WebP previews first, then a small forward scroll buffer.
 * Full originals are fetched for an action or an onscreen tile's drag. */
export function preloadScreenshotImages(
  items: ScreenshotDoc[],
  visibleCount = RAIL_VISIBLE_SCREENSHOTS,
): void {
  const visible = items.slice(0, Math.max(0, visibleCount));
  const buffer = items.slice(
    visible.length,
    visible.length + RAIL_THUMB_BUFFER_SCREENSHOTS,
  );

  for (const item of [...visible, ...buffer]) void primeCloudThumbnail(item).catch(() => {});
}

// A phone can commit the Storage object without updating its catalog row.
// Reconcile a small live window, including the first snapshot after restart.
const phoneOriginalChecks = new Map<string, AbortController>();
const phoneOriginalGate = new TaskGate(1);
const recentOriginalRetry = [800, 1400, 2400, 3500, 4500, 7000, 10_000, 15_000, 20_000, 30_000, 30_000, 30_000];

export function recoverPendingPhoneOriginals(items: ScreenshotDoc[]): void {
  const owner = useSyncStore.getState().uid;
  if (!owner) return;
  const recent = new Map(items.map(item => [cloudScreenshotPath(item.id, item.sha256), item]));
  const candidates = items.slice(0, 8).filter(item => item.device.uid === owner &&
    item.device.platform === "android" && item.status === "thumb" &&
    /^[a-f0-9]{64}$/.test(item.sha256) && item.id === ("sha256-" + item.sha256) &&
    item.fullPath?.startsWith("users/" + owner + "/screenshots/" + item.id + "/full.") &&
    Number.isSafeInteger(item.bytes) && item.bytes > 0 && item.bytes <= 6 * 1024 * 1024,
  ).slice(0, 3);
  const wanted = new Set(candidates.map(item => cloudScreenshotPath(item.id, item.sha256)));
  for (const [path, controller] of phoneOriginalChecks) {
    if (wanted.has(path)) continue;
    // A completed row can arrive during our own repair. Let that job finish
    // parking its verified file for the clipboard and first drag.
    if (recent.get(path)?.status !== "full") controller.abort();
    phoneOriginalChecks.delete(path);
  }
  for (const item of candidates) {
    const path = cloudScreenshotPath(item.id, item.sha256);
    if (!phoneOriginalChecks.has(path)) checkPhoneOriginal(item, owner, path);
  }
}

function checkPhoneOriginal(item: ScreenshotDoc, owner: string, path: string): void {
  const controller = new AbortController();
  const { signal } = controller;
  phoneOriginalChecks.set(path, controller);
  const session = dragFileSession();
  const delays = item.createdAt !== null && Date.now() - item.createdAt > 180_000
    ? [0] : recentOriginalRetry;

  void (async () => {
    for (const waitMs of delays) {
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        signal.addEventListener("abort", done, { once: true });
      });
      try {
        await phoneOriginalGate.schedule(async () => {
          const current = findDocForCachePath(path);
          if (signal.aborted || owner !== useSyncStore.getState().uid ||
              current?.status !== "thumb" || current.sha256 !== item.sha256 || current.fullPath !== item.fullPath) return;
          const source = await prepareScreenshotDragSource(path, { signal, onProgress: () => {}, recoverUpload: true });
          try {
            if (await waitForScreenshotOriginal(path, signal) && await parkDragFile(path, source, session)) return;
          } catch { /* Catalog or account changed during recovery. */ }
          await releaseScreenshotDragSource(source);
        }).promise;
        return;
      } catch (error) {
        if (signal.aborted || (error as { code?: string } | undefined)?.code !== "storage/object-not-found") return;
      }
    }
  })().catch(() => {});
}

/** Clear native full-image bytes at an auth boundary. */
export function clearPreloadedScreenshotImages(): void {
  for (const controller of phoneOriginalChecks.values()) controller.abort();
  phoneOriginalChecks.clear();
  clearDragFiles();
  for (const [path, link] of recentDragCaptures) releaseRecentCapture(path, link);
  void invoke("clear_remote_image_cache").catch(() => {});
}

// Inline pixels can arrive before Storage has the original. Only explicit
// actions wait for the matching live document. Never poll, substitute a
// preview for original bytes, or complete across an edit or account change.
export async function waitForScreenshotOriginal(
  path: string,
  signal?: AbortSignal,
  timeoutMs: number | null = 15_000,
): Promise<ScreenshotDoc | null> {
  signal?.throwIfAborted();
  const item = findDocForCachePath(path);
  if (!isCloudScreenshotPath(path) || item?.status !== "thumb") return item;
  const owner = useSyncStore.getState().uid;
  return new Promise((resolve) => {
    const abort = () => finish(null);
    const finish = (result: ScreenshotDoc | null) => {
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      unsubscribe();
      resolve(result);
    };
    const timer = timeoutMs === null ? undefined : setTimeout(() => finish(null), timeoutMs);
    const unsubscribe = useSyncStore.subscribe((state) => {
      const next = findDocForCachePath(path);
      if (state.uid !== owner || next?.id !== item.id || next.sha256 !== item.sha256) finish(null);
      else if (next.status === "full" && next.fullPath) finish(next);
    });
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Copy full-resolution screenshot bytes to NSPasteboard without persisting a
 * Mac cache file. Local staging captures still use the existing file command. */
export async function copyScreenshotToClipboard(path: string, expectedRevision?: number): Promise<boolean> {
  const item = await waitForScreenshotOriginal(path);
  if (item?.fullPath) {
    const url = await resolveScreenshotFullImageUrl(item);
    if (!url) throw new Error("Screenshot is still uploading");
    return invoke<boolean>("copy_remote_image_to_clipboard", {
      url, expectedRevision,
      ...(expectedRevision !== undefined && { syncOwner: item.device.uid, syncHash: item.sha256 }),
    });
  }
  if (isCloudScreenshotPath(path)) {
    throw new Error("Screenshot is still uploading");
  }
  try {
    await invoke("copy_to_clipboard", { path });
    return true;
  } catch (localError) {
    // A local capture/editor export is only staging. If its Firebase publisher
    // removed it between tile click and native fs::read, retry from the cloud
    // document that replaced it instead of making the copy action flaky.
    const replacement = findDocForCachePath(path);
    if (!replacement?.fullPath) throw localError;
    const url = await resolveScreenshotFullImageUrl(replacement);
    if (!url) throw localError;
    return invoke<boolean>("copy_remote_image_to_clipboard", { url, expectedRevision });
  }
}

/** Save the original full-resolution image to the user's Downloads directory.
 * Cloud screenshots stay cloud-only until this explicit user action and reuse
 * the native in-memory preload buffer instead of downloading through WebKit. */
export async function downloadScreenshotToDownloads(path: string): Promise<string> {
  const saveCloudItem = async (item: ScreenshotDoc): Promise<string> => {
    const url = await resolveScreenshotFullImageUrl(item);
    if (!url) throw new Error("Screenshot is still uploading");
    return invoke<string>("save_image_to_downloads", {
      path: null,
      url,
      name: `SyncShot-${receivedCacheName(item)}`,
    });
  };

  const item = await waitForScreenshotOriginal(path);
  if (item?.fullPath) return saveCloudItem(item);
  if (isCloudScreenshotPath(path)) {
    throw new Error("Screenshot is still uploading");
  }

  const name = path.split(/[\\/]/).pop() || "SyncShot.png";
  try {
    return await invoke<string>("save_image_to_downloads", {
      path,
      url: null,
      name,
    });
  } catch (localError) {
    // Publisher may remove a staging file between click and native read. Retry
    // from its replacement cloud document, matching copy/open race handling.
    const replacement = findDocForCachePath(path);
    if (!replacement?.fullPath) throw localError;
    return saveCloudItem(replacement);
  }
}

/** Drop a cached download URL (e.g. after a consumer's <img> load 404'd). */
export function invalidateStorageDownloadUrl(storagePath: string): void {
  downloadUrls.invalidate(storagePath);
}

/**
 * The pill column knows screenshots by their local CACHE PATH, not their
 * Firestore id. A screenshot RECEIVED from another device is written to the
 * cache as `{docId}.png` (see `saveReceivedScreenshot`), so its doc id is
 * recoverable from the filename. Locally-captured shots use a generated
 * filename (no embedded id) and return their basename, which simply won't
 * match any doc id — the caller falls back to a content hash.
 */
export function cacheDocId(path: string): string | null {
  const cloudId = cloudScreenshotId(path);
  if (cloudId) return cloudId;
  const base = path.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  const id = dot > 0 ? base.slice(0, dot) : base;
  return id || null;
}

/**
 * Resolve the Firestore screenshot doc backing a local cache PATH, for either
 * kind of cached shot:
 *   • RECEIVED — cached as `{docId}.png`, so the id is in the filename.
 *   • OWN-DEVICE CAPTURE — cached as `shot_{ts}.png` (no embedded id); its doc id
 *     was recorded at publish time in `syncStore.localCaptureDocIds`.
 *
 * Returns the matching loaded `ScreenshotDoc`, or null if neither lookup hits a
 * doc in the current subscription window. This is what lets an own-device shot
 * fall back to its cloud thumb/full (render) and be re-materialized on open —
 * the same safety net synced shots already had — so it never strands on
 * "Unavailable".
 */
export function findDocForCachePath(path: string): ScreenshotDoc | null {
  const { screenshots, localCaptureDocIds } = useSyncStore.getState();
  const byName = cacheDocId(path);
  if (byName) {
    const match = screenshotById(screenshots, byName);
    if (match) return match;
  }
  const mappedId = localCaptureDocIds[path];
  if (mappedId) {
    const match = screenshotById(screenshots, mappedId);
    if (match) return match;
  }
  return null;
}

/**
 * Return a LOCAL path whose file is present for the screenshot at `path`, so the
 * editor/preview always has bytes to open. The captured/cached file is used
 * as-is when it exists; if it's gone (e.g. an own-device shot whose local copy
 * was evicted) we re-download the cloud full image into the cache and open that.
 * Falls back to the original path when no cloud doc can be resolved.
 */
const temporaryCloudFiles = new Map<string, Promise<string>>();

export async function ensureLocalScreenshot(path: string): Promise<string> {
  try {
    // Cheap existence probe in Rust — NOT a CORS `asset://` fetch (which always
    // rejects from the release localhost origin, forcing a needless cloud
    // re-download even when the file is right there on disk).
    if (await invoke<boolean>("file_exists", { path })) return path;
  } catch {
    /* probe failed → treat as missing, try the cloud copy below */
  }
  const docMatch = await waitForScreenshotOriginal(path);
  if (docMatch?.fullPath) {
    const ownStagingPath = Object.entries(useSyncStore.getState().localCaptureDocIds)
      .find(([, id]) => id === docMatch.id)?.[0];
    if (ownStagingPath) {
      try {
        if (await invoke<boolean>("file_exists", { path: ownStagingPath })) {
          return ownStagingPath;
        }
      } catch {
        /* staging probe failed → use cloud materialization below */
      }
    }
    let pending = temporaryCloudFiles.get(path);
    if (!pending) {
      pending = (async () => {
        const url = await resolveScreenshotFullImageUrl(docMatch);
        if (!url) throw new Error("Screenshot is still uploading");
        const localPath = await invoke<string>("download_temporary_image", {
          url,
          name: receivedCacheName(docMatch),
        });
        useSyncStore.getState().mapLocalCapture(localPath, docMatch.id);
        return localPath;
      })().catch((error) => {
        temporaryCloudFiles.delete(path);
        throw error;
      });
      temporaryCloudFiles.set(path, pending);
    }
    try {
      return await pending;
    } catch {
      /* download failed — fall through to the cloud identity */
    }
  }
  return path;
}

export interface ScreenshotDragSource {
  path: string;
  temporary: boolean;
}

// Keep the newest captures available through upload's staging-file unlink.
// Most copies are hard links. Each drag takes its own link for the drop target.
const recentDragCaptures = new Map<string, Promise<string>>();

export async function retainedCapturePath(path: string): Promise<string | undefined> {
  return recentDragCaptures.get(path)?.catch(() => undefined);
}

function releaseRecentCapture(path: string, link: Promise<string>) {
  if (recentDragCaptures.get(path) !== link) return;
  recentDragCaptures.delete(path);
  void link.then(path => invoke("delete_file", { path })).catch(() => {});
}

export async function retainCaptureForImmediateDrag(path: string): Promise<void> {
  if (recentDragCaptures.has(path)) return;
  const link = invoke<string>("prepare_local_drag_image", { path });
  recentDragCaptures.set(path, link);
  void link.catch(() => releaseRecentCapture(path, link));
  setTimeout(() => releaseRecentCapture(path, link), 60_000);
  if (recentDragCaptures.size > 8) {
    const first = recentDragCaptures.entries().next().value;
    if (first) releaseRecentCapture(...first);
  }
  await link.catch(() => {});
}

/** A real file for an OS drag, independent of the lifetime of its source. */
export async function prepareScreenshotDragSource(
  path: string,
  transfer?: { signal: AbortSignal; onProgress: (percent: number) => void; recoverUpload?: boolean },
): Promise<ScreenshotDragSource> {
  transfer?.signal.throwIfAborted();
  const owner = useSyncStore.getState().uid;
  const item = findDocForCachePath(path);
  const id = item?.id ?? cloudScreenshotId(path);
  const aliases = useSyncStore.getState().localCaptureDocIds;
  const stagingPaths = isCloudScreenshotPath(path)
    ? Object.keys(aliases).filter(local => aliases[local] === id && !isImportScreenshotPath(local)).reverse()
    : [path];
  for (const local of stagingPaths) {
    try {
      const source = await (recentDragCaptures.get(local) ?? local);
      return { path: await invoke<string>("prepare_local_drag_image", { path: source }), temporary: true };
    } catch { /* Staging expired; try the next source or the cloud original. */ }
  }
  if (!item) throw new Error("Screenshot file is unavailable");
  // An explicit retry can finish an older Android upload whose Storage
  // write succeeded before the publisher could mark the document complete.
  const recover = transfer?.recoverUpload && item.status === "thumb" &&
    owner && item.fullPath?.startsWith(`users/${owner}/screenshots/${item.id}/full.`) &&
    /^[a-f0-9]{64}$/.test(item.sha256);
  const original = recover ? item : await waitForScreenshotOriginal(path, transfer?.signal);
  transfer?.signal.throwIfAborted();
  if (!original?.fullPath) throw new Error("Screenshot is still uploading");
  const fullPath = original.fullPath;
  // A retry should not replay a revoked token from the document or URL cache.
  if (transfer?.recoverUpload) downloadUrls.invalidate(fullPath);
  const url = transfer?.recoverUpload
    ? await storageDownloadUrl(fullPath, original.sha256)
    : await resolveScreenshotFullImageUrl(original);
  if (!url) throw new Error("Screenshot is still uploading");

  const assertCurrent = () => {
    transfer?.signal.throwIfAborted();
    const current = findDocForCachePath(path);
    if (owner !== useSyncStore.getState().uid || !current || current.id !== original.id ||
        current.sha256 !== original.sha256 || current.fullPath !== fullPath) {
      throw new Error("Screenshot changed during preparation");
    }
  };
  assertCurrent();
  const name = receivedCacheName(original);
  if (!transfer) {
    return { path: await invoke<string>("download_temporary_image", { url, name }), temporary: true };
  }
  const { signal, onProgress } = transfer;
  const progress = new Channel<number>();
  const cancel = () => { void invoke("cancel_drag_image", { id: progress.id }).catch(() => {}); };
  progress.onmessage = percent => {
    if (percent === 0) {
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
    } else if (!signal.aborted) onProgress(percent);
  };
  try {
    const localPath = await invoke<string>("stage_drag_image", { url, name, progress });
    const source = { path: localPath, temporary: true };
    try {
      assertCurrent();
      if (recover) {
        const bytes = await readLocalBytes(localPath);
        if (await sha256Hex(bytes) !== original.sha256) throw new Error("The uploaded original does not match");
        assertCurrent();
        const screenshot = doc(screenshotsCol(owner), original.id);
        await runTransaction(db, async transaction => {
          const current = (await transaction.get(screenshot)).data();
          assertCurrent();
          if (current?.sha256 !== original.sha256 || current.fullPath !== fullPath) {
            throw new Error("Screenshot changed during recovery");
          }
          if (current.status === "thumb") {
            transaction.update(screenshot, { status: "full", bytes: bytes.byteLength });
          }
        });
        assertCurrent();
      }
      return source;
    } catch (error) {
      await releaseScreenshotDragSource(source);
      throw error;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    progress.onmessage = () => {};
  }
}

export async function releaseScreenshotDragSource(source: ScreenshotDragSource): Promise<void> {
  if (source.temporary) {
    await invoke("delete_file", { path: source.path }).catch(() => {});
  }
}

/**
 * Backfill the Mac's EXISTING local screenshot library to the cloud on sign-in.
 *
 * The capture-time publisher (`publishScreenshot`, wired to the `new-screenshot`
 * event) only uploads shots taken WHILE signed in. Anything captured before the
 * first sign-in — or before this device ever published — would otherwise never
 * reach `users/{uid}/screenshots`, so a freshly-paired Mac shows up empty on
 * other devices. This walks the local cache and publishes each file.
 *
 * Dedup + idempotency come free: publishing content-addresses by sha256, so
 * re-running this is safe and never double-uploads. Successfully migrated
 * files are deleted; failures stay available for retry. Returns the count newly
 * published. A small concurrency pool bounds simultaneous work.
 *
 * PERF: files already named `{docId}.<ext>` (received shots AND published own
 * captures — renamed on publish) PROVABLY have a cloud doc, so they're skipped
 * up front. Without this filter every launch re-read the ENTIRE library's
 * bytes over IPC and re-hashed + dupe-queried each file (multi-GB of reads for
 * a few-hundred-shot library) just to no-op — the single biggest source of
 * "everything is laggy right after the rail opens". Only genuinely unpublished
 * names (`shot_…` etc.) are still checked, uploaded, and removed.
 */
export async function backfillScreenshots(
  uid: string,
  device: DeviceRef,
  allPaths: string[],
  concurrency = 3,
): Promise<number> {
  const candidates = allPaths.filter((p) => !isSyncedCacheFile(p));
  if (candidates.length === 0) return 0;

  let published = 0;
  let next = 0;
  async function worker(): Promise<void> {
    while (next < candidates.length) {
      const path = candidates[next++];
      try {
        // Backfill is duplicate-heavy by definition; never speculatively decode
        // thumbnails for files whose sha256 query will short-circuit.
        const outcome = await publishScreenshotDetailed(uid, device, path, false);
        if (outcome.published) published++;
        await invoke("delete_file", { path }).catch(() => {});
      } catch (err) {
        console.error("backfill publish failed:", path, err);
      }
    }
  }
  const workers = Math.max(1, Math.min(concurrency, candidates.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return published;
}

/**
 * Delete a screenshot's Firestore doc and BOTH Storage blobs (thumb + full).
 * The deterministic `users/{uid}/screenshots/{id}/{thumb.webp,full.png}` paths
 * are deleted in addition to whatever `thumbPath`/`fullPath` the doc carried, so
 * orphaned/corrupted docs whose fields are missing still get their blobs swept.
 * Storage deletes are best-effort (a missing object is not an error here).
 */
async function deleteDocAndBlobs(
  uid: string,
  id: string,
  thumbPath?: string | null,
  fullPath?: string | null,
): Promise<void> {
  const blobPaths = new Set<string>([
    `users/${uid}/screenshots/${id}/thumb.webp`,
    `users/${uid}/screenshots/${id}/full.png`,
    `users/${uid}/screenshots/${id}/full.jpg`,
    `users/${uid}/screenshots/${id}/full.gif`,
    `users/${uid}/screenshots/${id}/full.webp`,
  ]);
  if (thumbPath) blobPaths.add(thumbPath);
  if (fullPath) blobPaths.add(fullPath);
  for (const p of blobPaths) downloadUrls.invalidate(p);
  await Promise.all(
    [...blobPaths].map((p) => deleteObject(ref(storage, p)).catch((error) => {
      if (error?.code !== "storage/object-not-found") throw error;
    })),
  );
  await deleteDoc(doc(screenshotsCol(uid), id));
  removeHistoryScreenshot(uid, id);
}

/** Image extensions a received shot may be cached under. The receive path saves
 *  `{id}.<ext>` where the extension follows the type SNIFFED from the bytes (a
 *  phone JPEG is no longer forced to `.png` — see Rust `persist_synced_image`),
 *  so a delete must try every known extension. */
const CACHE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "heic"] as const;

/** Remove the local cache copy of a synced shot (`{id}.<ext>`), if present.
 *  Tries every known image extension since the cached file's extension follows
 *  its real, sniffed type — not always `.png`. */
export async function deleteLocalCacheById(id: string): Promise<void> {
  try {
    const dir = await invoke<string>("get_desktop_directory");
    await Promise.all(
      CACHE_EXTENSIONS.map((ext) =>
        invoke("delete_file", { path: `${dir}/${id}.${ext}` }).catch(() => {}),
      ),
    );
  } catch {
    /* best-effort: no cache copy or dir unavailable */
  }
}

/**
 * A SYNCED shot's cache file is named `{firestoreDocId}.<ext>`, and a Firestore
 * auto id is exactly 20 chars of [A-Za-z0-9] — no separators. This matches BOTH
 * a received shot AND a published own-device capture, which is renamed from its
 * capture name to `{docId}.<ext>` once it has a backing cloud doc (see
 * `adoptDocIdFilename`). An UNpublished local file — `shot_…` straight from
 * capture, plus `screenshot_…`, `region_…`, `syncshot_…`, `synced_…` — always
 * carries an underscore, so it never matches. The full-set reconcile uses this to
 * delete only files that DO have a cloud doc (and so should follow a cloud
 * delete), never an unpublished local-only capture.
 */
const RECEIVED_CACHE_ID = /^[A-Za-z0-9]{20}$/;

/**
 * FULL-SET cache reconcile against the authoritative server doc set.
 *
 * The per-snapshot reconcile only knew the ids it had SEEN in this session, so a
 * bulk cloud delete left ghost tiles for received shots cached in a PRIOR session
 * (or that had never paged into the live window). This sweeps the actual cache
 * directory: every synced-shot file (`{docId}.<ext>`) whose doc id is absent
 * from `keepIds` is gone from the server and its local copy is deleted, so the
 * edge rail (which polls the cache dir) drops it. Files carrying a cloud doc id
 * are touched (see RECEIVED_CACHE_ID) — received shots AND published own captures
 * (renamed to `{docId}.<ext>`), so a deleted own shot also drops; an UNpublished
 * local capture (`shot_…`) is never removed.
 *
 * MUST be called only with the set from an AUTHORITATIVE, COMPLETE server
 * snapshot (not Firestore's local cache, and not a capped/`hasMore` window), or
 * a still-present shot would be wrongly purged.
 */
export async function reconcileLocalCache(keepIds: Set<string>): Promise<void> {
  try {
    const dir = await invoke<string>("get_desktop_directory");
    const files = await invoke<string[]>("list_screenshots", { dir });
    const stale = files.filter((p) => {
      const id = cacheDocId(p);
      return id !== null && RECEIVED_CACHE_ID.test(id) && !keepIds.has(id);
    });
    await Promise.all(
      stale.map((p) => invoke("delete_file", { path: p }).catch(() => {})),
    );
  } catch {
    /* best-effort: cache dir unavailable or list failed */
  }
}

/**
 * Delete a screenshot KNOWN BY ITS DOC (Library grid). Removes the Firestore
 * doc, its Storage blobs, and any local cache copy so it disappears from this
 * device AND every other device's subscription — not just locally.
 */
export async function deleteScreenshotDoc(
  uid: string,
  item: ScreenshotDoc,
): Promise<void> {
  await deleteDocAndBlobs(uid, item.id, item.thumbPath, item.fullPath);
}

/**
 * Delete a screenshot KNOWN BY ITS LOCAL CACHE PATH (pill column).
 *
 * Resolves the matching Firestore doc(s) by content hash — robust for
 * locally-captured shots whose filename carries no doc id — and falls back to
 * the `{id}.png` filename convention when the file is already gone and can't be
 * hashed. Deleting the doc + blobs (not just the local file) is what stops the
 * subscription from re-downloading the shot on the next snapshot, so a deleted
 * tile stays deleted. The local cache file is removed last, after it's been
 * read for the hash.
 */
export async function deleteScreenshotByPath(
  uid: string,
  path: string,
): Promise<void> {
  const direct = findDocForCachePath(path);
  const knownId = direct?.id ?? cloudScreenshotId(path) ?? useSyncStore.getState().localCaptureDocIds[path];
  if (knownId) {
    await deleteDocAndBlobs(uid, knownId, direct?.thumbPath, direct?.fullPath);
    if (!isCloudScreenshotPath(path)) {
      await invoke("delete_file", { path }).catch(() => {});
    }
    return;
  }
  let matched: { id: string; thumbPath?: string | null; fullPath?: string | null }[] = [];
  const buf = await readLocalBytes(path).catch(() => null);
  if (buf) {
    const sha256 = await sha256Hex(buf);
    const snap = await getDocsFromServer(query(screenshotsCol(uid), where("sha256", "==", sha256)));
    matched = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        thumbPath: data.thumbPath ?? null,
        fullPath: data.fullPath ?? null,
      };
    });
  }

  // File gone / never synced under a hash we can read — fall back to the
  // doc id embedded in a received shot's `{id}.png` cache filename.
  if (matched.length === 0) {
    const id = cacheDocId(path);
    if (id) matched = [{ id }];
  }

  await Promise.all(
    matched.map((m) => deleteDocAndBlobs(uid, m.id, m.thumbPath, m.fullPath)),
  );

  await invoke("delete_file", { path }).catch(() => {});
}
