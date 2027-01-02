/**
 * Sync engine — the realtime brain that ties Firebase to the OS glue.
 *
 * Lives for the lifetime of the (always-alive, possibly hidden) main webview.
 * On start it: loads local prefs (deviceId/name/paused), wires the
 * Rust-emitted Tauri events (`new-screenshot`, `clipboard-changed`) to the
 * publishers, and follows auth state — listeners run while a user is signed
 * in (Google sign-in; every device shares the account, data under
 * users/{uid}) and stop on sign-out.
 *
 * Pure logic — no React. It reads/writes the zustand sync store directly so
 * any window can render the live state.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  incomingScreenshotPreview,
  incomingScreenshotSaved,
  registerScreenshotHistory,
  useSyncStore,
} from "@/stores/syncStore";
import { logout, watchAuth } from "./firebase";
import { loadSyncPrefs, saveDeviceId, saveDeviceName, savePaused } from "./persistence";
import { advertiseLocalReceiver, registerDevice, touchDevice, watchDeviceRevocation, type LocalReceiverEndpoint } from "./devices";
import {
  cloudScreenshotPath,
} from "./order";
import {
  recoverPendingPhoneOriginals,
  backfillScreenshotThumbUrls,
  clearPreloadedScreenshotImages,
  preloadScreenshotImages,
  publishScreenshot,
  subscribeScreenshots,
} from "./screenshots";
import { subscribeClipboard, writeClipboardEntry } from "./clipboard";
import {
  clipboardSignature,
  type ClipboardDoc,
  type DeviceRef,
  type ScreenshotDoc,
} from "./types";

let started = false;
let accessTimer: ReturnType<typeof setInterval> | null = null;
let accessGeneration = 0;
let listeningUid: string | null = null;
let checkingGeneration: number | null = null;

async function refreshSyncAccess() {
  if (checkingGeneration === accessGeneration) return;
  const uid = store().uid;
  if (!uid) return;
  const generation = accessGeneration;
  checkingGeneration = generation;
  try {
    const { loadLicenseStatus } = await import("@/lib/license");
    const access = await loadLicenseStatus();
    if (generation !== accessGeneration || store().uid !== uid) return;
    if (access.state === "licensed" || access.state === "trial") {
      if (listeningUid !== uid) startListeners(uid);
    } else if (access.state === "expired") {
      stopListeners();
      store().setScreenshots([], false);
    }
  } finally { if (checkingGeneration === generation) checkingGeneration = null; }
}
let device: DeviceRef | null = null;
let deviceId: string | null = null;

let unsubScreenshots: (() => void) | null = null;
let unsubClipboard: (() => void) | null = null;
let unsubDeviceRevocation: (() => void) | null = null;
let unsubAuth: (() => void) | null = null;
let unlistenNewShot: UnlistenFn | null = null;
let unlistenClipChanged: UnlistenFn | null = null;

// Skip Firestore echoes that do not change clipboard cards.
let lastClipboardSig: string | null = null;
// Newest clipboard hash seen (any device) — suppresses echo when we re-copy a
// remote entry (set_clipboard_text would otherwise bounce back via the poller).
let recentClipHash: string | null = null;
// First authoritative snapshot is the launch baseline, never a stream of fresh
// arrivals. Later remote docs above this server-timestamp mark are genuinely new
// and may reveal the pill. Keeping the ids lets the full-download completion fire
// exactly one local-ready callback for the same shot.
let incomingBaselineReady = false;
let incomingHighWater = Number.NEGATIVE_INFINITY;
const freshIncomingIds = new Set<string>();
const knownIncomingIds = new Set<string>();
let listenerStartedAt = 0;
let lastPresenceTouchAt = 0;
let presenceTimer: ReturnType<typeof setInterval> | null = null;
let receiverQueue = Promise.resolve();
let receiverGeneration = 0;

function configureReceiver(receiver: DeviceRef | null): void {
  const generation = ++receiverGeneration;
  receiverQueue = receiverQueue.then(async () => {
    if (receiver && (generation !== receiverGeneration || listeningUid !== receiver.uid)) return;
    const endpoint = await invoke<LocalReceiverEndpoint | null>("configure_local_receiver", { owner: receiver?.uid ?? null });
    if (!receiver || generation !== receiverGeneration || listeningUid !== receiver.uid) return;
    void advertiseLocalReceiver(receiver, endpoint).catch(console.error);
  }).catch(console.error);
}

function store() {
  return useSyncStore.getState();
}

function touchCurrentDevice(force = false): void {
  const current = device;
  if (!current) return;
  const now = Date.now();
  if (!force && now - lastPresenceTouchAt < 60_000) return;
  lastPresenceTouchAt = now;
  void touchDevice(current).catch((err) =>
    console.error("device presence update failed:", err),
  );
  if (listeningUid === current.uid) configureReceiver(current);
}

function markFreshIncoming(item: ScreenshotDoc): void {
  freshIncomingIds.add(item.id);
  if (item.thumbPath) {
    // preloadScreenshotImages already owns the bounded Rust thumbnail fetch.
    // A second WebKit <img> request here duplicated traffic at the exact moment
    // the fresh full image needed bandwidth for automatic clipboard delivery.
    incomingScreenshotPreview(item, cloudScreenshotPath(item.id, item.sha256));
  }
}

function handleScreenshotCatalog(items: ScreenshotDoc[], hasMore: boolean): void {
  store().setScreenshots(items, hasMore);
  for (const item of items) {
    if (item.status === "full" && item.fullPath && freshIncomingIds.delete(item.id)) {
      incomingScreenshotSaved(item, cloudScreenshotPath(item.id, item.sha256));
    }
  }
}

/** Only the authoritative live head can announce a new capture. Browsing
 * history or reopening the disk index must never resurface the shelf. */
function handleRecentScreenshots(items: ScreenshotDoc[]): void {
  const uid = store().uid;
  const threshold = incomingBaselineReady && Number.isFinite(incomingHighWater)
    ? Math.min(incomingHighWater, listenerStartedAt) : listenerStartedAt;
  for (const item of items) {
    if (!knownIncomingIds.has(item.id) && item.device.deviceId !== deviceId &&
        item.createdAt !== null && item.createdAt >= threshold) {
      markFreshIncoming(item);
      if (item.status === "full" && item.fullPath && freshIncomingIds.delete(item.id)) {
        incomingScreenshotSaved(item, cloudScreenshotPath(item.id, item.sha256));
      }
    }
    knownIncomingIds.add(item.id);
    if (item.createdAt !== null) incomingHighWater = Math.max(incomingHighWater, item.createdAt);
  }
  // A burst that scrolls the head forward cannot spool up an unbounded set.
  while (knownIncomingIds.size > 128) knownIncomingIds.delete(knownIncomingIds.values().next().value!);
  while (freshIncomingIds.size > 128) freshIncomingIds.delete(freshIncomingIds.values().next().value!);
  incomingBaselineReady = true;
  if (uid) backfillScreenshotThumbUrls(uid, items);
  recoverPendingPhoneOriginals(items);
  preloadScreenshotImages(items);
}

function handleClipboard(items: ClipboardDoc[], recentHash: string | null): void {
  const sig = clipboardSignature(items);
  if (sig !== lastClipboardSig) {
    lastClipboardSig = sig;
    store().setClipboard(items);
  }
  recentClipHash = recentHash;
}

function stopListeners(): void {
  listeningUid = null;
  configureReceiver(null);
  clearPreloadedScreenshotImages();
  unsubDeviceRevocation?.();
  unsubDeviceRevocation = null;
  unsubScreenshots?.();
  unsubScreenshots = null;
  if (presenceTimer) clearInterval(presenceTimer);
  presenceTimer = null;
  registerScreenshotHistory(null);
  unsubClipboard?.();
  unsubClipboard = null;
  lastClipboardSig = null;
  incomingBaselineReady = false;
  incomingHighWater = Number.NEGATIVE_INFINITY;
  freshIncomingIds.clear();
  knownIncomingIds.clear();
  listenerStartedAt = 0;
}

function startListeners(uid: string): void {
  stopListeners();
  listeningUid = uid;
  listenerStartedAt = Date.now() - 10_000;
  const currentDevice = device;
  if (currentDevice) {
    // Presence is best-effort: an offline Mac still gets its cached Library and
    // queues regular Firestore writes. The next online auth session refreshes it.
    void registerDevice(currentDevice).catch((err) =>
      console.error("device registration failed:", err),
    );
    unsubDeviceRevocation = watchDeviceRevocation(
      currentDevice,
      () => {
        // A listener can fire more than once (cache/server metadata updates).
        // Auth's signed-out transition tears this subscription down; avoid
        // starting duplicate sign-out requests before that happens.
        if (!device) return;
        void logout().catch((err) => console.error("remote device sign-out failed:", err));
      },
      (err) => console.error("device revocation listener error:", err),
    );
    touchCurrentDevice(true);
    presenceTimer = setInterval(() => touchCurrentDevice(), 60_000);
  }
  const screenshots = subscribeScreenshots(uid, handleScreenshotCatalog, handleRecentScreenshots, (err) =>
    console.error("screenshots listener error:", err),
  );
  unsubScreenshots = screenshots.unsubscribe;
  registerScreenshotHistory({ uid, ...screenshots });
  unsubClipboard = subscribeClipboard(uid, handleClipboard, (err) =>
    console.error("clipboard listener error:", err),
  );
}

/** Sign this Mac out: listeners stop and the store flips to signedOut via the
 *  auth watcher. Local files/screenshots on disk are untouched. */
export async function signOutDevice(): Promise<void> {
  await logout();
}

/** Update the device display name (persisted + reflected in future writes). */
export async function updateDeviceName(name: string): Promise<void> {
  const trimmed = name.trim() || "Mac";
  store().setDeviceName(trimmed);
  if (device) device.name = trimmed;
  await saveDeviceName(trimmed);
  if (device) await registerDevice(device);
}

/** Current device reference (uid/deviceId/name/platform), or null before sign-in. */
export function getDevice(): DeviceRef | null {
  return device;
}

/** Toggle clipboard capture pause (persisted). */
export async function setSyncPaused(paused: boolean): Promise<void> {
  store().setPaused(paused);
  await savePaused(paused);
}

/** Idempotent. Safe to call from a React effect (guards StrictMode double-run). */
export async function startSyncEngine(): Promise<void> {
  if (started) return;
  started = true;

  const prefs = await loadSyncPrefs();
  if (prefs.deviceName) store().setDeviceName(prefs.deviceName);
  store().setPaused(prefs.paused);

  deviceId = prefs.deviceId;
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    await saveDeviceId(deviceId);
  }

  // Wire OS events up front (cheap, no network) so captures/copies that land
  // before sign-in completes are simply ignored (uid/device still null).
  unlistenNewShot = await listen<string>("new-screenshot", (event) => {
    const { uid } = store();
    if (uid && device && listeningUid === uid) {
      touchCurrentDevice(true);
      publishScreenshot(uid, device, event.payload).catch((err) =>
        console.error("publish screenshot failed:", err),
      );
    }
  });

  unlistenClipChanged = await listen<{ text: string }>("clipboard-changed", (event) => {
    const { uid, paused } = store();
    if (!uid || !device || paused || listeningUid !== uid) return;
    touchCurrentDevice();
    writeClipboardEntry(uid, device, event.payload.text, recentClipHash)
      .then((hash) => {
        if (hash && listeningUid === uid) recentClipHash = hash;
      })
      .catch((err) => console.error("write clipboard failed:", err));
  });

  accessTimer = setInterval(() => { void refreshSyncAccess(); }, 60_000);
  window.addEventListener("online", refreshSyncAccess);
  unsubAuth = watchAuth(
    (user) => {
      accessGeneration++;
      stopListeners();
      recentClipHash = null;
      if (store().uid !== user?.uid) store().setSignedOut();
      store().setScreenshots([], false);
      store().setClipboard([]);
      if (user) {
        device = {
          uid: user.uid,
          deviceId: deviceId!,
          name: store().deviceName,
          platform: "mac",
        };
        store().setAuth(user.uid, user.email ?? user.phoneNumber);
        void refreshSyncAccess();
      } else {
        device = null;
        stopListeners();
        store().setSignedOut();
      }
    },
    (err) => store().setAuthError(err.message),
  );
}

/** Tear down listeners + OS event subscriptions (used on full app teardown). */
export function stopSyncEngine(): void {
  accessGeneration++;
  if (accessTimer) clearInterval(accessTimer);
  accessTimer = null;
  window.removeEventListener("online", refreshSyncAccess);
  stopListeners();
  unsubAuth?.();
  unsubAuth = null;
  unlistenNewShot?.();
  unlistenNewShot = null;
  unlistenClipChanged?.();
  unlistenClipChanged = null;
  started = false;
}
