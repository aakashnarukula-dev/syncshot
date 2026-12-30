/**
 * Shared types for the Firebase realtime sync engine.
 *
 * These mirror the Firestore document shapes defined in the binding spec
 * (the CONTRACT). Field names/types here MUST match what the Android and
 * Firebase workers implement to. Do not rename fields without updating the spec.
 */

export type Platform = "mac" | "android";

/** Embedded reference to the device that produced a doc. All devices share one
 *  auth uid (same account); `deviceId` is the per-install identity used to skip
 *  a device's own docs on the receive path. */
export interface DeviceRef {
  uid: string;
  deviceId: string;
  name: string;
  platform: Platform;
}

/**
 * `users/{uid}/screenshots/{id}`
 * `createdAt` is a Firestore server timestamp on the wire; normalized to
 * milliseconds-since-epoch (or null while the server value resolves) in the
 * client store.
 */
export interface ScreenshotDoc {
  id: string;
  sha256: string;
  createdAt: number | null;
  device: DeviceRef;
  width: number;
  height: number;
  bytes: number;
  /** Real image MIME from the uploader (e.g. a phone JPEG is "image/jpeg", not
   *  the "image/png" the Mac always captures). Drives the on-disk extension on
   *  the save/paste/download path so a synced shot gets a Finder/QuickLook
   *  preview — never assume PNG. */
  mime: string;
  thumbPath: string;
  /** Token URL stored at upload time. Avoids a Storage metadata RPC per tile. */
  thumbUrl?: string | null;
  /** Bounded inline preview for first paint without a Storage round trip. */
  preview?: string | null;
  fullPath: string | null;
  /** Token URL stored after full upload. Opens editor without URL lookup. */
  fullUrl?: string | null;
  status: "thumb" | "full";
  pinned?: boolean;
  pinnedAt?: number | null;
}

/**
 * `users/{uid}/clipboard/{id}`
 */
export interface ClipboardDoc {
  id: string;
  text: string;
  hash: string;
  createdAt: number | null;
  device: DeviceRef;
  pinned: boolean;
  pinnedAt?: number | null;
  charCount: number;
}

/** Keep pins outside the history window and preserve the order of ordinary items. */
export function mergePinnedItems<T extends {
  id: string;
  createdAt: number | null;
  pinned?: boolean;
  pinnedAt?: number | null;
}>(recent: T[], pinned: T[]): T[] {
  const recentIds = new Set(recent.map((item) => item.id));
  const pins = [...recent.filter((item) => item.pinned), ...pinned.filter((item) => !recentIds.has(item.id))];
  pins.sort((a, b) => (b.pinnedAt ?? b.createdAt ?? 0) - (a.pinnedAt ?? a.createdAt ?? 0) || b.id.localeCompare(a.id));
  return [...pins, ...recent.filter((item) => !item.pinned)];
}

/** Compare records without building a signature containing every preview and URL. */
export function sameScreenshot(a: ScreenshotDoc, b: ScreenshotDoc): boolean {
  return a.id === b.id && a.sha256 === b.sha256 && a.createdAt === b.createdAt &&
    a.status === b.status && a.thumbPath === b.thumbPath && a.fullPath === b.fullPath &&
    a.thumbUrl === b.thumbUrl && a.fullUrl === b.fullUrl && a.preview === b.preview &&
    a.width === b.width && a.height === b.height && a.bytes === b.bytes && a.mime === b.mime &&
    a.pinned === b.pinned && a.pinnedAt === b.pinnedAt &&
    a.device.uid === b.device.uid && a.device.deviceId === b.device.deviceId &&
    a.device.name === b.device.name && a.device.platform === b.device.platform;
}

/**
 * Cheap identity signature for the fields a clipboard card renders or reorders on:
 * membership + order (id), the pinned flag, and createdAt (null while the
 * server timestamp resolves). `text` needs no hashing: a doc's text is
 * immutable, so the id already pins it. The engine skips the store write for
 * echo snapshots, avoiding a full re-render of every clipboard card.
 */
export function clipboardSignature(items: ClipboardDoc[]): string {
  let sig = "";
  for (const i of items) {
    sig += `|${i.id}:${i.pinned ? 1 : 0}:${i.pinnedAt ?? ""}:${i.createdAt ?? ""}`;
  }
  return sig;
}

/** Matches the limit enforced by Firebase Storage rules. */
export const MAX_SCREENSHOT_BYTES = 25 * 1024 * 1024;

export function imageSizeError(size: number): string | null {
  if (size === 0) return "That image is empty";
  return size > MAX_SCREENSHOT_BYTES ? "Image must be 25 MB or smaller" : null;
}

/** Max clipboard text size synced (spec: 100 KB cap to stay well under 1 MB). */
export const CLIPBOARD_MAX_BYTES = 100 * 1024;

/** Clipboard listener page size (spec). */
export const CLIPBOARD_LIMIT = 200;

/** Thumbnail encode params (spec: 320px max edge, WebP q≈0.70). */
export const THUMB_MAX_EDGE = 320;
export const THUMB_WEBP_QUALITY = 0.7;
