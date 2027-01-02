import { recordPhoneScreenshotTiming } from "@/lib/sync/phoneScreenshotTiming";
import { Channel, invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import { register, unregister } from "@tauri-apps/plugin-global-shortcut";
import { Store } from "@tauri-apps/plugin-store";
import { DEFAULT_SHORTCUTS, withDefaultShortcuts, type KeyboardShortcut } from "@/lib/keyboardShortcuts";
import { toast } from "sonner";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { loadLicenseStatus, type LicenseStatus } from "@/lib/license";
import { nativeListeners } from "@/lib/nativeListeners";
import type { EditorOriginalResult, EditorOriginalSource } from "@/lib/editorOriginal";
import { imageSizeError } from "@/lib/sync/types";
import { sha256Text } from "@/lib/sync/hash";
import { createShortcutGate } from "@/lib/shortcutGate";
// Light module (zustand + types only — no Firebase): safe in the entry chunk.
import {
  loadMoreScreenshots,
  registerIncomingScreenshotPreview,
  registerIncomingScreenshotSaved,
  registerRenameCapturePath,
  useSyncStore,
} from "@/stores/syncStore";
import { cacheThumbBlob, cacheThumbDataUrl, clearThumbs, cloneThumb, dropThumb, editorThumbnail, getCachedThumbUrl } from "@/lib/thumbCache";
// Firebase-FREE column ordering (own module so the heavy Firebase SDK stays off
// this startup-critical path): order the edge column by each screenshot's true
// creation time, not file mtime.
import {
  cloudScreenshotPath,
  cloudPathForScreenshot,
  cloudScreenshotId,
  importScreenshotPath,
  isCloudScreenshotPath,
  isImportScreenshotPath,
  isSyncedCacheFile,
  orderScreenshotsByCreatedAt,
} from "@/lib/sync/order";
import { useRailAutoHide } from "@/lib/railIdle";
import { omitPendingPaths, replaceRailPath } from "@/lib/railPaths";

// A capture can change from a staging path to a cloud URL while its editor is
// open. Compare both names by the same identity, including late upload maps.
function railIdentity(path: string): string {
  const id = cloudScreenshotId(path) ?? useSyncStore.getState().localCaptureDocIds[path];
  return id ? `cloud:${id}` : path;
}

// Startup-critical: static import so it ships in the entry chunk and never
// needs a runtime protocol fetch that can stall behind the launch IPC burst.
import { ScreenshotThumbnail } from "./components/ScreenshotThumbnail";

// Lazy load heavy components
const Paywall = lazy(() => import("./components/Paywall").then(m => ({ default: m.Paywall })));
const ImageEditor = lazy(() => import("./components/ImageEditor").then(m => ({ default: m.ImageEditor })));
const PreferencesPage = lazy(() => import("./components/preferences/PreferencesPage").then(m => ({ default: m.PreferencesPage })));
const SignInView = lazy(() => import("./components/Pairing/SignInView").then(m => ({ default: m.SignInView })));

type AppMode = "main" | "thumbnail" | "pairing";
export type ColumnView = "screenshots" | "clipboard";

// The native launcher stays in the menu bar. Shelf height excludes that strip.
const THUMB_WIDTH = 1024;
const SHELF_HEIGHT = 214;
const COLLAPSED_WIDTH = 40;
const COLLAPSED_HEIGHT = 38;
const SCREENSHOT_COLUMN_AUTO_HIDE_MS = 2_000;

/** True only for files owned by SyncShot's current write/cache directory.
 * Legacy Desktop screenshots are deliberately display-only: viewing them in
 * the pill must never upload, copy, rename, or delete the user's originals. */
function isManagedScreenshotPath(path: string, dir: string, outbox?: string | null): boolean {
  if (isCloudScreenshotPath(path) || isImportScreenshotPath(path)) return true;
  if (outbox && path.startsWith(`${outbox}/`)) return true;
  if (
    path.startsWith("/tmp/") ||
    path.startsWith("/private/tmp/") ||
    path.startsWith("/var/folders/") ||
    path.startsWith("/private/var/folders/")
  ) return true;
  if (!dir) return false;
  const root = dir.endsWith("/") ? dir : `${dir}/`;
  return path.startsWith(root);
}

type CaptureMode = "region" | "fullscreen" | "window";

// Cosmetic window flags (decorations/title/alwaysOnTop/contentProtected) can
// throw on the borderless transparent macOS window. Run each one in isolation so
// a single failure can't abort the caller and skip the geometry calls that
// follow — that bug stranded the Library window in the thin edge "column"
// geometry (setSize/center never ran). geometry-from-cosmetic separation.
async function tweak(fn: () => Promise<void>) {
  try { await fn(); } catch (e) { console.error("window flag failed:", e); }
}

// Turn the (possibly column-geometry) main window into a normal decorated,
// centered window of the given size. Cosmetic flags are best-effort; the
// geometry (size → center → show → focus) ALWAYS runs.
async function showNormalWindow(
  w: ReturnType<typeof getCurrentWindow>,
  width: number,
  height: number,
  opts: { title?: string; resizable?: boolean; alwaysOnTop?: boolean; decorations?: boolean } = {},
) {
  // The edge rail is intentionally an all-Spaces/fullscreen overlay. The same
  // native window becomes Sign in or Activate SyncShot, where that behavior is
  // wrong: restore normal macOS Space management before showing the decorated
  // view. The native command is a no-op on other platforms.
  try { await invoke("set_pill_all_spaces", { enable: false }); } catch (e) { console.error("restore normal Space behavior failed:", e); }
  // Let the browser come forward during sign-in instead of inheriting the
  // rail's floating window level.
  await tweak(() => w.setAlwaysOnTop(opts.alwaysOnTop ?? false));
  await tweak(() => w.setContentProtected(false));
  if (opts.resizable !== undefined) await tweak(() => w.setResizable(opts.resizable!));
  await tweak(() => w.setDecorations(opts.decorations ?? true));
  if (opts.title !== undefined) await tweak(() => w.setTitle(opts.title!));
  try { await w.setSize(new LogicalSize(width, height)); } catch (e) { console.error("setSize failed:", e); }
  try { await w.center(); } catch (e) { console.error("center failed:", e); }
  try { await w.show(); } catch (e) { console.error("show failed:", e); }
  try { await w.setFocus(); } catch (e) { console.error("setFocus failed:", e); }
}

// Loading fallback for lazy loaded components
function LoadingFallback() {
  return (
    <div className="min-h-dvh flex items-center justify-center bg-background">
      <div className="flex items-center gap-2 text-muted-foreground">
        <svg className="animate-spin size-5" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" aria-hidden="true">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
        </svg>
        <span>Loading...</span>
      </div>
    </div>
  );
}

// AppKit places and centers the rail in the same coordinate space it uses
// when the pointer moves displays or the Dock changes the usable bounds.
function setRailFrame(width: number, height: number, reveal = false, instant = false) {
  return invoke<void>("set_rail_frame", { width, height, reveal, ...(instant && { instant }) });
}

function showCollapsedThumbnail() {
  return setRailFrame(COLLAPSED_WIDTH, COLLAPSED_HEIGHT, true);
}

async function restoreRailStyle() {
  const window = getCurrentWindow();
  await tweak(() => invoke("set_pill_all_spaces", { enable: true }));
  await Promise.all([
    tweak(() => window.setDecorations(false)),
    tweak(() => window.setResizable(false)),
    tweak(() => window.setAlwaysOnTop(true)),
    tweak(() => window.setTitle("")),
  ]);
}

function getEditorPathFromHash(): string | null {
  const params = new URLSearchParams(window.location.search);
  const editorPath = params.get("editor");
  if (editorPath) return editorPath;
  const h = window.location.hash || "";
  const m = h.match(/^#editor=(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

// ImageEditor handles save/close/export internally now that the editor window
// is a reused singleton — this shell only titles the window and mounts it.
function EditorOnlyApp({ imagePath }: { imagePath: string }) {
  useEffect(() => {
    (async () => {
      const w = getCurrentWindow();
      try { await w.setTitle(""); } catch {}
    })();
  }, []);

  return (
    <Suspense fallback={<LoadingFallback />}>
      <ImageEditor imagePath={imagePath} />
    </Suspense>
  );
}

const macTitleBar = navigator.platform.startsWith("Mac");

function PreferencesWindow() {
  return (
    <div className="preferences-window flex h-dvh flex-col bg-background text-foreground">
      {macTitleBar && (
        <div data-tauri-drag-region className="flex h-9 shrink-0 items-center bg-black pl-20 pr-4 text-sm font-semibold text-white">
          SyncShot
        </div>
      )}
      <Suspense fallback={<div className="grid flex-1 place-items-center text-sm text-muted-foreground">Loading preferences…</div>}>
        <PreferencesPage />
      </Suspense>
    </div>
  );
}

function App() {
  if (new URLSearchParams(window.location.search).has("preferences")) return <PreferencesWindow />;
  const editorPath = getEditorPathFromHash();
  if (editorPath) {
    return <EditorOnlyApp imagePath={editorPath} />;
  }
  return <MainApp />;
}

function MainApp() {
  // The edge pill is the app's persistent launcher, not a by-product of having
  // screenshots in memory. Starting in its collapsed state means opening
  // SyncShot always gives the user a visible, tappable surface while the local
  // cache and Firebase hydrate in the background.
  const [mode, setMode] = useState<AppMode>("thumbnail");
  // Mirror `mode` into a ref so background pollers (folder watch) can tell when a
  // normal decorated window (sign-in/activation) is open and NOT yank it back
  // into the thin thumbnail-column geometry on a new screenshot.
  const modeRef = useRef<AppMode>("thumbnail");
  useEffect(() => { modeRef.current = mode; }, [mode]);
  const [saveDir, setSaveDir] = useState<string>("");
  const [legacyCacheDir, setLegacyCacheDir] = useState<string>("");
  const reportError = useCallback((msg: string) => {
    toast.error(msg, { duration: 5000 });
  }, []);
  // Global-shortcut handlers receive both Pressed and Released events. Keep the
  // capture lock in a ref so it flips synchronously before a second event can
  // enter; React state is intentionally too late for this kind of IPC callback.
  const isCapturingRef = useRef(false);
  const capturePreview = useRef<{ path: string; url: string; original: Promise<string | null> } | null>(null);
  const [thumbs, setThumbs] = useState<string[]>([]);
  const thumbsRef = useRef<string[]>([]);
  // A local scan or Firestore callback can observe a file while deletion is
  // still running. Suppress those paths until the operation settles so an
  // optimistic delete/replace cannot visually resurrect the old screenshot.
  const uploadsRef = useRef(new Map<string, Promise<unknown>>());
  const captureOutboxRef = useRef<string | null>(null);
  const captureOwner = useSyncStore((s) => s.uid);
  const pendingRemovalPathsRef = useRef<Set<string>>(new Set());
  const editorReplacedPathsRef = useRef<Set<string>>(new Set());
  // Editor crops can arrive faster than Storage/Firestore round-trips. Process
  // replacements in order: publish crop N before crop N+1 removes its file.
  const editorReplacementQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [isCollapsed, setIsCollapsed] = useState(true);
  const isCollapsedRef = useRef(true);
  const pendingCopies = useRef(new Set<symbol>());
  const railActionHold = useRef<"action" | "drop" | null>(null);
  const railPointerInside = useRef(false);
  const railTransition = useRef({ serial: Promise.resolve(), generation: 0, moving: false });
  // Which list the edge column shows: local screenshot thumbnails or the
  // synced copied-text history. Ref mirrors state for stale-closure-free reads.
  const [columnView, setColumnView] = useState<ColumnView>("screenshots");
  const columnViewRef = useRef<ColumnView>("screenshots");
  const setColumnViewBoth = useCallback((view: ColumnView) => {
    columnViewRef.current = view;
    setColumnView(view);
  }, []);
  // Each reveal restarts the rail idle timer, even if it was already expanded.
  const [revealPath, setRevealPath] = useState<string>();
  const [openSignal, setOpenSignal] = useState(0);
  const [licenseStatus, setLicenseStatus] = useState<LicenseStatus | null>(null);
  const licenseStatusRef = useRef<LicenseStatus | null>(null);
  const [showPaywall, setShowPaywall] = useState(false);
  const didShowInitialPillRef = useRef(false);

  // A macOS resize is asynchronous to React. If a delayed collapse resize lands
  // after another render, the native surface can be pill-width while the webview
  // still tries to paint the full screenshot column (the vertical strip of
  // thumbnail fragments reported in the UI). Treat native pill geometry as the
  // authoritative safety signal and immediately select the pill renderer.
  useEffect(() => {
    const listeners = nativeListeners();
    void listeners.add(getCurrentWindow().onResized(({ payload: size }) => {
      // onResized reports physical pixels. The 40pt launcher is 80px at 2x.
      if (modeRef.current !== "thumbnail" || size.width > 96) return;
      if (!isCollapsedRef.current && (isCapturingRef.current || railTransition.current.moving || window.innerWidth > 100)) return;
      pendingCopies.current.clear();
      railActionHold.current = null;
      isCollapsedRef.current = true;
      setIsCollapsed(true);
    })).catch(console.error);
    return listeners.dispose;
  }, []);

  // Surface the launcher as soon as React mounts, while settings and sync load.
  useEffect(() => {
    if (didShowInitialPillRef.current) return;
    didShowInitialPillRef.current = true;
    isCollapsedRef.current = true;
    setIsCollapsed(true);
    setMode("thumbnail");
    void showCollapsedThumbnail().catch((error) =>
      console.error("show initial pill failed:", error),
    );
  }, []);

  useEffect(() => {
    if (!captureOwner) return;
    // Only setState on a REAL change: the poll used to store a fresh object
    // every 60s, which re-rendered MainApp (and everything non-memoized under
    // it) once a minute for no reason.
    const applyStatus = (status: LicenseStatus) => {
      const prev = licenseStatusRef.current;
      if (status.state === "unavailable" &&
          (prev?.state === "licensed" || (prev?.state === "trial" && prev.expiresAt > Date.now()))) return;
      licenseStatusRef.current = status;
      if (!prev || JSON.stringify(prev) !== JSON.stringify(status)) {
        setLicenseStatus(status);
      }
    };
    (async () => {
      const owner = useSyncStore.getState().uid;
      const status = await loadLicenseStatus();
      if (owner === useSyncStore.getState().uid) applyStatus(status);
    })();
    const interval = setInterval(async () => {
      const owner = useSyncStore.getState().uid;
      const status = await loadLicenseStatus();
      if (owner === useSyncStore.getState().uid) applyStatus(status);
    }, 60_000);
    return () => clearInterval(interval);
  }, [captureOwner]);

  const activeScreenshotDrags = useRef(0);
  const railDropActiveRef = useRef(false);
  const [receivingDrop, setReceivingDrop] = useState(false);
  const railPressHeld = useRef(false);

  // Boot the Firebase realtime sync engine once. It runs for the life of this
  // (always-alive, usually hidden) main webview — independent of which mode is
  // showing — so screenshot/clipboard sync keeps working in the background.
  // Defer + code-split Firebase off the critical path. The sync engine
  // transitively pulls in the whole Firebase SDK (~715KB); loading it before
  // first paint stalls the column. Dynamic-import it after the column paints.
  useEffect(() => {
    let cancelled = false;
    const start = () => {
      if (cancelled) return;
      import("@/lib/sync/engine")
        .then((m) => m.startSyncEngine())
        .catch((e) => console.error("sync engine start failed:", e));
    };
    if ("requestIdleCallback" in window) {
      (window as Window & { requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback(start, { timeout: 1500 });
    } else {
      setTimeout(start, 200);
    }
    return () => {
      cancelled = true;
    };
  }, []);

  // The sign-in view opens the system browser for Google sign-in.
  const [pairingAutoStart] = useState(false);
  const openPairing = useCallback(async () => {
    setShowPaywall(false);
    setMode("pairing");
    try {
      await showNormalWindow(getCurrentWindow(), 500, 420, { title: "Sign in to SyncShot" });
    } catch (error) {
      toast.error("Could not open sign-in. Please reopen SyncShot.");
      console.error("show sign-in failed:", error);
    }
  }, []);

  // Closing a modal-style reuse of the shared window
  // always hands it back to the collapsed notch launcher. The launcher remains
  // useful even while the screenshot cache is empty or still hydrating.
  const restoreColumnAfterModal = useCallback(async () => {
    const w = getCurrentWindow();
    try {
      await w.hide();
      flushSync(() => {
        pendingCopies.current.clear();
        railActionHold.current = null;
        isCollapsedRef.current = true;
        setIsCollapsed(true);
        setMode("thumbnail");
      });
      await restoreRailStyle();
      await showCollapsedThumbnail();
    } catch (error) {
      console.error("restore collapsed pill failed:", error);
    }
  }, []);

  const handleActivated = useCallback(async (status: LicenseStatus) => {
    setLicenseStatus(status);
    licenseStatusRef.current = status;
    setShowPaywall(false);
    await restoreColumnAfterModal();
  }, [restoreColumnAfterModal]);

  const closePairing = restoreColumnAfterModal;

  // The sign-in window has no in-page Done button — the titlebar close button
  // hands the shared window back to the column instead of closing the app.
  useEffect(() => {
    if (mode !== "pairing") return;
    const listeners = nativeListeners();
    void listeners.add(getCurrentWindow().onCloseRequested((event) => {
      event.preventDefault();
      void closePairing();
    })).catch(console.error);
    return listeners.dispose;
  }, [mode, closePairing]);

  const updateThumbs = useCallback((updater: (prev: string[]) => string[]) => {
    const next = updater(thumbsRef.current);
    thumbsRef.current = next;
    setThumbs(next);
    return next;
  }, []);

  // Keep the pill's source list bounded. The native command returns one page
  // already sorted newest-first; orderScreenshotsByCreatedAt refines that with
  // Firestore timestamps once they are available.
  const mergeThumbPages = useCallback((incoming: string[]) => {
    return updateThumbs((current) => {
      const seen = new Set<string>();
      const visibleIncoming = omitPendingPaths(incoming, pendingRemovalPathsRef.current, railIdentity);
      const visibleCurrent = omitPendingPaths(current, pendingRemovalPathsRef.current, railIdentity);
      const merged = [...visibleIncoming, ...visibleCurrent].filter((path) => {
        if (seen.has(path)) return false;
        seen.add(path);
        return true;
      });
      return orderScreenshotsByCreatedAt(merged);
    });
  }, [updateThumbs]);

  const loadOlderPillPage = useCallback(() => {
    if (useSyncStore.getState().screenshotsHasMore) loadMoreScreenshots();
  }, []);

  // The capture publisher renames an own-capture cache file to carry its doc id
  // (`shot_{ts}.png` → `{docId}.png`) so the tile resolves its cloud doc by
  // filename. Swap the column's path in place when that happens — the save-dir
  // poll is the authoritative source of `thumbs`, so doing this keeps the
  // visible tile pointing at the renamed file and stops the poll from treating
  // the rename as a brand-new shot (which would re-surface the window + re-copy
  // the clipboard).
  useEffect(() => {
    registerRenameCapturePath((from, to) => {
      if (!omitPendingPaths([from], pendingRemovalPathsRef.current, railIdentity).length) return;
      void cloneThumb(from, to)
        .catch(() => {})
        .finally(() => {
          updateThumbs((prev) =>
            prev.includes(from) ? replaceRailPath(prev, from, to, railIdentity) : prev,
          );
          dropThumb(from);
        });
    });
    return () => registerRenameCapturePath(null);
  }, [updateThumbs]);

  const openThumbnailWindow = useCallback(async (instant = false) => {
    setColumnViewBoth("screenshots");
    await setRailFrame(THUMB_WIDTH, SHELF_HEIGHT, true, instant);
    setOpenSignal((n) => n + 1);
  }, [setColumnViewBoth]);

  const setRailCollapsed = useCallback((collapsed: boolean) => {
    if (isCollapsedRef.current === collapsed) return;
    pendingCopies.current.clear();
    railActionHold.current = null;
    isCollapsedRef.current = collapsed;
    // Keep the live shelf mounted while AppKit takes its snapshot. The
    // actual resize below the notch signals completion, even on reversal.
    if (!collapsed) flushSync(() => setIsCollapsed(false));
    const transition = railTransition.current;
    const generation = ++transition.generation;
    transition.moving = true;
    transition.serial = transition.serial.then(async () => {
      if (generation !== transition.generation || isCollapsedRef.current !== collapsed) {
        if (generation === transition.generation) transition.moving = false;
        return;
      }
      try {
        if (collapsed) {
          if (modeRef.current !== "thumbnail") return;
          await setRailFrame(COLLAPSED_WIDTH, COLLAPSED_HEIGHT);
          if (isCollapsedRef.current && window.innerWidth <= 100) setIsCollapsed(true);
        } else await setRailFrame(THUMB_WIDTH, SHELF_HEIGHT);
      } catch (error) {
        console.error("Could not resize screenshot rail", error);
      } finally {
        if (generation === transition.generation) transition.moving = false;
      }
    });
  }, []);

  const handleToggleCollapsed = useCallback(() => {
    setRailCollapsed(!isCollapsedRef.current);
  }, [setRailCollapsed]);

  const handleOpenPreferences = useCallback(async () => {
    const generation = railTransition.current.generation;
    try {
      await invoke("open_preferences_window");
      if (modeRef.current === "thumbnail" && railTransition.current.generation === generation) {
        setRailCollapsed(true);
      }
    } catch (error) {
      console.error("Could not open Preferences:", error);
      reportError("Could not open Preferences");
    }
  }, [reportError, setRailCollapsed]);

  const railInUse = useCallback(async (idleMs = SCREENSHOT_COLUMN_AUTO_HIDE_MS) => {
    if (isCapturingRef.current || railDropActiveRef.current || activeScreenshotDrags.current > 0) return true;
    if (pendingCopies.current.size) return true;
    const hold = railActionHold.current;
    if (hold && idleMs === 0) return true;
    // Deadlines end the minimum hold, never the hover. Release before
    // awaiting AppKit so a re-entry invalidates this timer's close and a
    // newer gesture can start its own independent hold.
    railActionHold.current = null;
    const hovered = await invoke<boolean>("rail_hover_blocks_close", {
      idleMs: hold ? 0 : idleMs,
    }).catch(() => railPointerInside.current);
    if (hovered) return true;
    if (activeScreenshotDrags.current > 0) return true;
    if (!railPressHeld.current) return false;
    const held = await invoke<boolean>("primary_mouse_button_down").catch(() => false);
    if (!held) railPressHeld.current = false;
    return held || activeScreenshotDrags.current > 0;
  }, []);
  const requestIdleCollapse = useCallback(() => setRailCollapsed(true), [setRailCollapsed]);
  const restartRailTimer = useRailAutoHide(
    mode === "thumbnail" && !isCollapsed, openSignal, SCREENSHOT_COLUMN_AUTO_HIDE_MS,
    railInUse, requestIdleCollapse,
  );
  const recordRailActivity = useCallback(() => {
    if (!railActionHold.current) restartRailTimer();
  }, [restartRailTimer]);
  // AppKit treats the route from the icon to the row as one hover.
  // On a real exit, reverse the genie without waiting for an idle timer.
  useEffect(() => {
    if (mode !== "thumbnail") return;
    let revision = 0;
    const hover = async (event: Event) => {
      const zone = (event as CustomEvent<string>).detail;
      const token = ++revision;
      railPointerInside.current = zone === "icon" || zone === "row";
      if (railPointerInside.current) {
        if (railActionHold.current === "drop") railActionHold.current = null;
        recordRailActivity();
      }
      if (zone === "icon" && isCollapsedRef.current && !isCapturingRef.current) {
        setColumnViewBoth("screenshots");
        setRailCollapsed(false);
      } else if (zone === "outside" && !isCollapsedRef.current) {
        const { generation, serial } = railTransition.current;
        const current = () => token === revision && generation === railTransition.current.generation;
        // A fast pointer can exit the 40pt icon before AppKit expands it.
        // Check against the new frame, without waiting for the animation.
        await serial;
        if (!current() || await railInUse(0) || !current() || railActionHold.current) return;
        setRailCollapsed(true);
      }
    };
    window.addEventListener("syncshot-rail-hover", hover);
    return () => {
      ++revision;
      window.removeEventListener("syncshot-rail-hover", hover);
    };
  }, [mode, openSignal, railInUse, recordRailActivity, setColumnViewBoth, setRailCollapsed]);

  const keepRailOpenAfterAction = useCallback((kind: "action" | "drop" = "action") => {
    if (modeRef.current !== "thumbnail" || isCollapsedRef.current) return;
    railActionHold.current = kind;
    restartRailTimer();
  }, [restartRailTimer]);
  // A virtual tile can disappear mid-copy. The shelf owns each operation
  // until it settles, and explicitly closing the shelf retires its tokens.
  const beginRailCopy = useCallback(() => {
    const token = Symbol();
    pendingCopies.current.add(token);
    keepRailOpenAfterAction();
    return () => {
      if (pendingCopies.current.delete(token) && !pendingCopies.current.size) {
        keepRailOpenAfterAction();
      }
    };
  }, [keepRailOpenAfterAction]);
  useEffect(() => {
    const press = () => { railPressHeld.current = true; recordRailActivity(); };
    const release = () => {
      if (!railPressHeld.current) return;
      railPressHeld.current = false;
      recordRailActivity();
    };
    window.addEventListener("syncshot-rail-press", press);
    window.addEventListener("syncshot-rail-release", release);
    return () => {
      window.removeEventListener("syncshot-rail-press", press);
      window.removeEventListener("syncshot-rail-release", release);
    };
  }, [recordRailActivity]);
  const handleScreenshotDragStateChange = useCallback((active: boolean) => {
    if (active) {
      activeScreenshotDrags.current++;
    } else if (activeScreenshotDrags.current > 0) {
      activeScreenshotDrags.current--;
      if (activeScreenshotDrags.current === 0) keepRailOpenAfterAction("drop");
    }
  }, [keepRailOpenAfterAction]);

  // Both lists stay mounted inside the same native window.
  const handleColumnViewChange = useCallback((view: ColumnView) => {
    if (columnViewRef.current === view) return;
    setColumnViewBoth(view);
    recordRailActivity();
  }, [setColumnViewBoth, recordRailActivity]);
  const [shortcuts, setShortcuts] = useState<KeyboardShortcut[]>(DEFAULT_SHORTCUTS);

  const registeredShortcutsRef = useRef<Set<string>>(new Set());
  // One physical key press may be delivered to more than one surviving plugin
  // callback during a settings/StrictMode re-registration, and key repeat can
  // emit additional Pressed events. This shared latch admits exactly one
  // capture until that shortcut's Released event arrives.
  const shortcutRegistrationQueueRef = useRef<Promise<void>>(Promise.resolve());
  const shortcutGateRef = useRef(createShortcutGate());
  // A burst of remote docs may arrive in one Firestore snapshot. Their paths
  // should all merge immediately, but only one native show/genie sequence may
  // run at a time (otherwise the column visibly opens twice).
  const incomingRevealRef = useRef<Promise<void> | null>(null);

  // Auto-copy can finish before its tile mounts or while the list moves.
  // A fresh object also restarts the deadline for the same screenshot.
  const [autoCopy, setAutoCopy] = useState<{ path: string }>();
  useEffect(() => {
    if (!autoCopy) return;
    const timer = setTimeout(() => setAutoCopy(current => current === autoCopy ? undefined : current), 1500);
    return () => clearTimeout(timer);
  }, [autoCopy]);

  // Remote fast path: Firestore publishes a small WebP before the full image.
  // Insert the future cache path immediately, so ThumbnailItem falls back to
  // that Firebase thumbnail and the pill paints while the full upload/download
  // continues. When the full bytes land at the same path, the second callback
  // enables local copy/edit without waiting for the 2.5s folder poll.
  useEffect(() => {
    registerIncomingScreenshotPreview((item, cloudPath) => {
      if (!omitPendingPaths([cloudPath], pendingRemovalPathsRef.current, railIdentity).length) return;
      mergeThumbPages([cloudPath]);

      if (modeRef.current !== "thumbnail" || isCapturingRef.current) return;
      setMode("thumbnail");
      setColumnViewBoth("screenshots");
      setRevealPath(cloudPath);

      void (async () => {
        if (!isCollapsedRef.current) {
          try {
            if (await getCurrentWindow().isVisible()) {
              recordRailActivity();
              return;
            }
          } catch {}
        }
        if (incomingRevealRef.current) return;
        if (modeRef.current !== "thumbnail" || isCapturingRef.current) return;
        isCollapsedRef.current = false;
        flushSync(() => setIsCollapsed(false));
        const reveal = openThumbnailWindow(item.device.platform === "android")
          .finally(() => {
            if (incomingRevealRef.current === reveal) incomingRevealRef.current = null;
          });
        incomingRevealRef.current = reveal;
        await reveal;
      })();
    });

    registerIncomingScreenshotSaved((item, cloudPath) => {
      if (!omitPendingPaths([cloudPath], pendingRemovalPathsRef.current, railIdentity).length) return;
      const owner = useSyncStore.getState().uid;
      if (!owner) return;
      const path = cloudScreenshotPath(item.id, item.sha256);
      Promise.all([invoke<number | null>("clipboard_revision"), import("@/lib/sync/screenshots")])
        .then(([revision, { copyScreenshotToClipboard }]) => {
          if (revision === null || useSyncStore.getState().uid !== owner) return false;
          return copyScreenshotToClipboard(path, revision).then(copied => {
            if (useSyncStore.getState().uid === owner) recordPhoneScreenshotTiming(item, "original-loaded");
            return copied;
          });
        })
        .then((copied) => {
          if (copied && useSyncStore.getState().uid === owner) {
            setAutoCopy({ path });
            void invoke("show_image_copied").catch(console.error);
          }
        })
        .catch((err) => console.error("Failed to copy synced screenshot:", err));
    });

    return () => {
      registerIncomingScreenshotPreview(null);
      registerIncomingScreenshotSaved(null);
    };
  }, [mergeThumbPages, openThumbnailWindow, setColumnViewBoth, recordRailActivity, updateThumbs]);

  // Sign-out clears only in-memory rail state. Firebase remains authoritative;
  // no persistent screenshot library exists on this Mac.
  const syncAuthState = useSyncStore((s) => s.authState);
  useEffect(() => useSyncStore.subscribe((current, previous) => {
    if (current.uid === previous.uid) return;
    captureOutboxRef.current = null;
    setAutoCopy(undefined);
    licenseStatusRef.current = null;
    setLicenseStatus(null);
    pendingRemovalPathsRef.current.clear();
    editorReplacedPathsRef.current.clear();
    updateThumbs(() => []);
    clearThumbs();
  }), [updateThumbs]);

  // Auto-present the sign-in screen on launch when signed out. SyncShot is a
  // local-first tool and sync is additive, so this gate is DISMISSIBLE: the
  // pairing window's titlebar close (onCloseRequested -> closePairing) hands the
  // shared window back to the column / hides it, dropping the user into the
  // normal app. Re-openable any time via the tray "Sign in" entry (open-library).
  //
  // Fires once, on the first auth resolution after launch (loading -> resolved),
  // and only for signedOut — signedIn launches into the normal hidden column as
  // before. Gated by a ref so a later in-session sign-out doesn't yank the
  // pairing window back open. "error" is left alone (auto-presenting a login
  // that can't reach Firebase would just trap the user behind an error card).
  const didInitialAuthRouteRef = useRef(false);
  useEffect(() => {
    if (didInitialAuthRouteRef.current) return;
    if (syncAuthState === "loading") return; // wait for auth to resolve
    didInitialAuthRouteRef.current = true;
    if (syncAuthState === "signedOut") {
      void openPairing();
    }
  }, [syncAuthState, openPairing]);

  // Sign-in completed while the sign-in window is up (auto-presented on launch
  // or opened from the tray) — dismiss it and hand the shared window back to the
  // screenshots column instead of stranding the user on an account screen. The
  // signed-in folder watcher then hydrates and surfaces the column.
  useEffect(() => {
    if (mode === "pairing" && syncAuthState === "signedIn") {
      void closePairing();
    }
  }, [mode, syncAuthState, closePairing]);

  // Keep the tray menu in sync with auth: signed in → Preferences/Log Out/Quit,
  // signed out → Sign in & Sync/Preferences/Quit. Skip the transient
  // loading/error states (no menu flip until auth actually resolves).
  useEffect(() => {
    if (syncAuthState !== "signedIn" && syncAuthState !== "signedOut") return;
    invoke("update_tray_menu", { signedIn: syncAuthState === "signedIn" }).catch((e) =>
      console.error("update_tray_menu failed:", e),
    );
  }, [syncAuthState]);

  // The Preferences window writes to the same native store. Subscribe to its
  // changes so editing a setting takes effect even while the rail has focus.
  const reopenSignIn = useRef(false);
  useEffect(() => {
    if (syncAuthState !== "signedOut" || !reopenSignIn.current) return;
    reopenSignIn.current = false;
    void openPairing();
  }, [syncAuthState, openPairing]);

  // Initial app setup
  useEffect(() => {
    const listeners = nativeListeners();
    const applyShortcuts = (saved?: KeyboardShortcut[]) => setShortcuts(withDefaultShortcuts(saved));
    const initializeApp = async () => {
      const [desktopRes, rootRes] = await Promise.allSettled([
        invoke<string>("get_desktop_directory"),
        invoke<string>("get_desktop_root"),
      ]);

      let defaultDir = "";
      if (desktopRes.status === "fulfilled") {
        defaultDir = desktopRes.value;
        setLegacyCacheDir(defaultDir);
      } else {
        console.error("Failed to get Desktop directory:", desktopRes.reason);
        const reason = desktopRes.reason;
        reportError(`Failed to get Desktop directory: ${reason instanceof Error ? reason.message : String(reason)}`);
      }

      let desktopRoot = "";
      if (rootRes.status === "fulfilled") desktopRoot = rootRes.value;

      let effectiveSaveDir = defaultDir;

      // Load settings from store
      try {
        const store = await Store.load("settings.json");
        await listeners.add(store.onKeyChange<KeyboardShortcut[]>("keyboardShortcuts", applyShortcuts));

        const savedSaveDir = await store.get<string>("saveDir");
        const trimmed = savedSaveDir?.trim() ?? "";
        // Migrate users off any legacy Desktop save location — the plain
        // Desktop root AND the old ~/Desktop/ScreenshotX folder — onto the
        // hidden app-data cache default. Screenshots live in Firebase now.
        const legacyShotsDir = desktopRoot ? `${desktopRoot}/ScreenshotX` : "";
        const isLegacyDesktop =
          !!desktopRoot &&
          (trimmed === desktopRoot ||
            trimmed === `${desktopRoot}/` ||
            trimmed === legacyShotsDir ||
            trimmed === `${legacyShotsDir}/`);
        if (trimmed !== "" && !isLegacyDesktop) {
          effectiveSaveDir = trimmed;
        } else if (defaultDir) {
          effectiveSaveDir = defaultDir;
          await store.set("saveDir", defaultDir);
          await store.save();
        }
        setSaveDir(effectiveSaveDir);

        applyShortcuts(await store.get<KeyboardShortcut[]>("keyboardShortcuts"));
      } catch (err) {
        console.error("Failed to load settings:", err);
        if (defaultDir) {
          setSaveDir(defaultDir);
          effectiveSaveDir = defaultDir;
        }
      }

      // Column hydration from the save dir happens in the signed-in folder
      // watcher below — signed out, the column starts (and stays) empty.
    };

    void initializeApp();
    return listeners.dispose;
  }, []);

  // One-time migration: upload any old unsynced private-cache files, then
  // remove every confirmed cloud-backed file. Never scans or deletes Desktop
  // or a user-selected directory.
  const didMigrateCacheRef = useRef(false);
  useEffect(() => {
    if (
      didMigrateCacheRef.current ||
      syncAuthState !== "signedIn" ||
      !legacyCacheDir
    ) return;
    didMigrateCacheRef.current = true;
    void (async () => {
      try {
        const files = await invoke<string[]>("list_screenshots", {
          dir: legacyCacheDir,
        });
        const confirmedCloud = files.filter(isSyncedCacheFile);
        const unpublished = files.filter((path) => !isSyncedCacheFile(path));
        await Promise.all(
          confirmedCloud.map((path) =>
            invoke("delete_file", { path }).catch(() => {}),
          ),
        );
        if (unpublished.length > 0) {
          const [{ backfillScreenshots }, { getDevice }] = await Promise.all([
            import("@/lib/sync/screenshots"),
            import("@/lib/sync/engine"),
          ]);
          const device = getDevice();
          const uid = useSyncStore.getState().uid;
          if (device && uid) {
            await backfillScreenshots(uid, device, unpublished);
          }
        }
        await invoke("remove_legacy_screenshot_directory");
      } catch (error) {
        console.error("private screenshot cache migration failed:", error);
      }
    })();
  }, [legacyCacheDir, syncAuthState]);

  // Project the screenshot catalog onto the rail. Keep capture/editor staging
  // files until upload replaces them with their stable cloud identity.
  useEffect(() => {
    const syncCloudRail = () => {
      const state = useSyncStore.getState();
      if (state.authState !== "signedIn") return;
      const cloudIds = new Set(state.screenshots.map((item) => item.id));
      // Keep an edited screenshot's old cloud identity suppressed until the
      // realtime snapshot confirms deletion. Clearing it when deleteDoc merely
      // returns can expose old + edited tiles for one listener round-trip.
      for (const path of pendingRemovalPathsRef.current) {
        const id = cloudScreenshotId(path) ?? state.localCaptureDocIds[path];
        if (id && !cloudIds.has(id) && !uploadsRef.current.has(path) && !editorReplacedPathsRef.current.has(path)) {
          pendingRemovalPathsRef.current.delete(path);
        }
      }
      updateThumbs((current) => {
        const staged = current.filter((path) => {
          if (isCloudScreenshotPath(path)) return false;
          const mapped = state.localCaptureDocIds[path];
          // Publisher owns staged→cloud swap after it has cloned the already-
          // decoded optimistic thumb. Keep staging visible until that callback.
          return !mapped || !cloudIds.has(mapped) ||
            !current.some((candidate) => cloudScreenshotId(candidate) === mapped);
        });
        const stagedCloudIds = new Set(
          staged
            .map((path) => state.localCaptureDocIds[path])
            .filter((id): id is string => !!id),
        );
        const cloud = state.screenshots
          .filter((item) => !stagedCloudIds.has(item.id))
          .map(cloudPathForScreenshot);
        const next = omitPendingPaths([...staged, ...cloud], pendingRemovalPathsRef.current, railIdentity);
        const seen = new Set<string>();
        return next.filter((path) => !seen.has(path) && !!seen.add(path));
      });
    };
    syncCloudRail();
    return useSyncStore.subscribe((state, prevState) => {
      if (
        state.localCaptureDocIds !== prevState.localCaptureDocIds ||
        state.authState !== prevState.authState ||
        (state.screenshots !== prevState.screenshots &&
          (state.screenshots.length !== prevState.screenshots.length ||
            state.screenshots.some((item, index) => {
              const previous = prevState.screenshots[index];
              return item.id !== previous.id || item.sha256 !== previous.sha256;
            })))
      ) syncCloudRail();
    });
  }, [updateThumbs]);

  // Reopen the current account's unsent captures immediately. Retry one batch
  // at a time so reconnects, visibility changes and new uploads can overlap.
  useEffect(() => {
    if (!captureOwner) return;
    let stopped = false;
    let retrying = false;
    const current = () => !stopped && useSyncStore.getState().uid === captureOwner;
    const retry = async () => {
      if (retrying || isCapturingRef.current || !current()) return;
      retrying = true;
      try {
        const dir = captureOutboxRef.current ?? await invoke<string>("get_capture_outbox", {
          accountHash: await sha256Text(captureOwner),
        });
        if (!current()) return;
        captureOutboxRef.current = dir;
        const files = await invoke<string[]>("list_screenshots", { dir });
        if (!current() || isCapturingRef.current || !files.length) return;
        const visible = files.filter(path => !uploadsRef.current.has(path));
        mergeThumbPages(visible);
        const [{ publishScreenshot }, { getDevice }] = await Promise.all([
          import("@/lib/sync/screenshots"), import("@/lib/sync/engine"),
        ]);
        const device = getDevice();
        const access = licenseStatusRef.current;
        if (!device || device.uid !== captureOwner ||
            !(access?.state === "licensed" || (access?.state === "trial" && access.expiresAt > Date.now()))) return;
        for (const path of files.reverse()) {
          if (!current()) break;
          if (uploadsRef.current.has(path) || pendingRemovalPathsRef.current.has(path)) continue;
          const upload = publishScreenshot(captureOwner, device, path);
          uploadsRef.current.set(path, upload);
          try { await upload; }
          catch (error) { console.warn("Capture retry failed:", error); }
          finally { uploadsRef.current.delete(path); }
        }
      } catch (error) {
        console.warn("Could not open capture outbox:", error);
      } finally { retrying = false; }
    };
    void retry();
    const interval = setInterval(() => { void retry(); }, 20_000);
    window.addEventListener("online", retry);
    return () => {
      stopped = true;
      clearInterval(interval);
      window.removeEventListener("online", retry);
    };
  }, [captureOwner, mergeThumbPages]);

  const handleCapture = useCallback(async (captureMode: CaptureMode = "region") => {
    if (isCapturingRef.current) return;
    // Acquire before any await, including permission and account checks.
    isCapturingRef.current = true;

    const appWindow = getCurrentWindow();
    // Keep the pre-capture surface so an Escape/capture/save failure always
    // restores the pill instead of leaving the whole Tauri window hidden.
    const wasCollapsedBeforeCapture = isCollapsedRef.current;
    const wasRail = modeRef.current === "thumbnail";
    let previewPath = "";
    let finished = false;
    let finishPreview: ((path: string | null | Promise<string>) => void) | undefined;

    try {
      // macOS owns consent UI. A missing grant must not open a second app
      // dialog, navigate away from the current surface, or hide the pill.
      if (!await invoke<boolean>("request_capture_permission")) {
        return;
      }
      const captureAccount = useSyncStore.getState();
      if (captureAccount.authState !== "signedIn" || !captureAccount.uid) {
        toast.error("Sign in to SyncShot to capture");
        await openPairing();
        return;
      }
      // The background entitlement poll refreshes known-good access. Only an
      // unknown or expired entitlement needs a server round trip on this path.
      const cached = licenseStatusRef.current;
      const hasCachedAccess = (cached?.state === "licensed" && cached.key === captureAccount.uid) ||
        (cached?.state === "trial" && cached.expiresAt > Date.now());
      const access = hasCachedAccess ? cached : await loadLicenseStatus();
      if (useSyncStore.getState().uid !== captureAccount.uid) return;
      if (!hasCachedAccess) {
        licenseStatusRef.current = access;
        setLicenseStatus(access);
      }
      if (access.state === "unavailable") {
        toast.error("Could not verify account access. Check your connection and try again.");
        return;
      }
      if (access.state !== "licensed" && access.state !== "trial") {
        setShowPaywall(true);
        await showNormalWindow(appWindow, 520, 640, { title: "Activate SyncShot" });
        setMode("main");
        return;
      }
      const saveDir = captureOutboxRef.current ?? await invoke<string>("get_capture_outbox", {
        accountHash: await sha256Text(captureAccount.uid),
      });
      if (useSyncStore.getState().uid !== captureAccount.uid) throw new Error("Screenshot was cancelled");
      captureOutboxRef.current = saveDir;
      const railSize = [THUMB_WIDTH, SHELF_HEIGHT];
      const restoreSize = wasCollapsedBeforeCapture
        ? [COLLAPSED_WIDTH, COLLAPSED_HEIGHT]
        : railSize;
      // A preview can arrive before PNG compression finishes. Reuse the
      // in-memory staging tile, so no action ever opens an incomplete file.
      const onPreview = new Channel<string>();
      if (wasRail && captureMode === "fullscreen") onPreview.onmessage = (url) => {
        if (finished || previewPath || modeRef.current !== "thumbnail" ||
            useSyncStore.getState().uid !== captureAccount.uid) return;
        previewPath = importScreenshotPath("capture");
        cacheThumbDataUrl(previewPath, url);
        const original = new Promise<string | null>(resolve => { finishPreview = resolve; });
        capturePreview.current = { path: previewPath, url, original };
        const staging = previewPath;
        flushSync(() => {
          updateThumbs((previous) => [staging, ...previous]);
          setRevealPath(staging);
          setColumnViewBoth("screenshots");
          isCollapsedRef.current = false;
          setIsCollapsed(false);
          setOpenSignal((signal) => signal + 1);
        });
        void setRailFrame(railSize[0], railSize[1], true).catch(console.error);
      };
      const { path: finalPath, previewDataUrl } = await invoke<{
        path: string; previewDataUrl?: string | null;
      }>(
        "capture_screenshot",
        { mode: captureMode, saveDir, onPreview, restoreSize: wasRail ? restoreSize : null },
      );
      if (useSyncStore.getState().uid !== captureAccount.uid) throw new Error("Screenshot was cancelled");

      finished = true;
      if (previewDataUrl) cacheThumbDataUrl(finalPath, previewDataUrl);
      // The optimistic frame already opened the shelf. Its replacement
      // must not undo a collapse, a tab switch or an editor opened since.
      flushSync(() => {
        updateThumbs((previous) => [finalPath, ...previous.filter((path) => path !== finalPath && path !== previewPath)]);
        if (!previewPath) {
          setRevealPath(finalPath);
          setColumnViewBoth("screenshots");
          setMode("thumbnail");
          isCollapsedRef.current = false;
          setIsCollapsed(false);
        }
      });
      if (previewPath) dropThumb(previewPath);
      else {
        void (async () => {
          if (!wasRail) await restoreRailStyle();
          await openThumbnailWindow();
        })().catch(console.error);
      }
      void invoke("play_screenshot_sound").catch(console.error);

      // Start before cloud publication can unlink the original.
      const dragReady = import("@/lib/sync/screenshots").then(module => module.retainCaptureForImmediateDrag(finalPath));
      finishPreview?.(dragReady.then(() => finalPath, () => finalPath));
      // Keep the staging file alive until NSPasteboard has copied its bytes.
      // The upload publisher deletes this file, so starting both operations
      // independently created a race on fast connections.
      const clipboardReady = invoke("copy_to_clipboard", { path: finalPath }).catch((error) => {
        console.error("capture clipboard copy failed:", error);
        toast.error("Could not copy screenshot", { duration: 4000 });
      });

      // Upload starts immediately from the staging file. publishScreenshot
      // switches the rail to cloud identity after the tiny thumb/doc lands,
      // continues the full upload, then deletes this temp file.
      const upload = Promise.all([clipboardReady, dragReady]).then(() => Promise.all([
        import("@/lib/sync/screenshots"),
        import("@/lib/sync/engine"),
      ])).then(([{ publishScreenshot }, { getDevice }]) => {
        const { uid } = useSyncStore.getState();
        const device = getDevice();
        if (uid !== captureAccount.uid || !uid || device?.uid !== uid) throw new Error("Account changed during capture");
        return publishScreenshot(uid, device, finalPath);
      }).catch((error) => {
        console.error("capture cloud upload failed:", error);
        if (useSyncStore.getState().uid === captureAccount.uid) {
          toast.error("Screenshot saved on this Mac. Sync will retry.", { duration: 5000 });
        }
      });
      uploadsRef.current.set(finalPath, upload);
      void upload.finally(() => uploadsRef.current.delete(finalPath));
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const normalizedError = errorMessage.toLowerCase();

      if (normalizedError.includes("permission") || normalizedError.includes("denied") || normalizedError.includes("not authorized")) {
        // Native permission request has already run. Restore the rail without
        // adding our own permission pop-up or a duplicate toast.
        console.warn("Screen Recording access is unavailable");
      } else if (normalizedError.includes("cancelled")) {
        // user cancelled — silent
      } else if (normalizedError.includes("already in progress")) {
        toast.error("Please wait for the current screenshot to complete", { duration: 4000 });
      } else {
        reportError(errorMessage);
      }
    } finally {
      if (!finished && previewPath) {
        updateThumbs((previous) => previous.filter((path) => path !== previewPath));
        dropThumb(previewPath);
        if (wasCollapsedBeforeCapture) setRailCollapsed(true);
      }
      finished = true;
      finishPreview?.(null);
      if (capturePreview.current?.path === previewPath) capturePreview.current = null;
      isCapturingRef.current = false;
      recordRailActivity();
    }
  }, [updateThumbs, reportError, openPairing, openThumbnailWindow, recordRailActivity, setColumnViewBoth, setRailCollapsed]);

  // Setup hotkeys whenever settings change
  useEffect(() => {
    let disposed = false;
    const setupHotkeys = async () => {
      try {
        const shortcutsToUnregister = Array.from(registeredShortcutsRef.current);
        if (shortcutsToUnregister.length > 0) {
          try {
            await unregister(shortcutsToUnregister);
          } catch (err) {
            console.error("Failed to unregister shortcuts:", err);
          }
        }
        registeredShortcutsRef.current.clear();

        const actionMap: Record<string, CaptureMode> = {
          "Capture Region": "region",
          "Capture Screen": "fullscreen",
          "Capture Window": "window",
        };

        for (const shortcut of shortcuts) {
          if (disposed) break;
          if (!shortcut.enabled) continue;

          const action = actionMap[shortcut.action];
          if (action) {
            try {
              await register(shortcut.shortcut, (event) => {
                if (shortcutGateRef.current.accept(event.shortcut, event.state)) {
                  void handleCapture(action);
                }
              });
              registeredShortcutsRef.current.add(shortcut.shortcut);
            } catch (err) {
              console.error(`Failed to register shortcut ${shortcut.shortcut}:`, err);
            }
          }
        }
      } catch (err) {
        console.error("Failed to setup hotkeys:", err);
        reportError(`Hotkey registration failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };

    // Initial preferences load can replace defaults while registration awaits
    // native IPC. Serialize teardown/setup so an old effect cannot unregister
    // the new shortcuts or leave its late registration behind.
    shortcutRegistrationQueueRef.current = shortcutRegistrationQueueRef.current
      .catch(console.error)
      .then(() => disposed ? undefined : setupHotkeys());

    return () => {
      disposed = true;
      shortcutRegistrationQueueRef.current = shortcutRegistrationQueueRef.current
        .catch(console.error)
        .then(async () => {
          const registered = Array.from(registeredShortcutsRef.current);
          if (registered.length > 0) await unregister(registered).catch(console.error);
          registeredShortcutsRef.current.clear();
          shortcutGateRef.current.clear();
        });
    };
  }, [shortcuts, handleCapture]);

  // Setup tray menu event listeners - only once on mount
  useEffect(() => {
    const listeners = nativeListeners();
    const subscriptions = [
      listen("capture-triggered", () => handleCapture("region")),
      listen("capture-fullscreen", () => handleCapture("fullscreen")),
      listen("capture-window", () => handleCapture("window")),
      listen("preferences-logged-out", () => {
        if (useSyncStore.getState().authState === "signedOut") void openPairing();
        else reopenSignIn.current = true;
      }),
      listen<{ originalPath: string; newPath: string; previewDataUrl?: string; ownerUid?: string }>(
        "editor-saved",
        (event) => {
          const { originalPath, newPath, previewDataUrl } = event.payload;
          if (!newPath) return;
          const owner = useSyncStore.getState().uid;
          if (event.payload.ownerUid && event.payload.ownerUid !== owner) {
            toast.error("Account changed. Edited image kept locally.", { description: newPath });
            return;
          }

          // Editor sends a compact preview with the save event. Seed and swap
          // synchronously: one edited tile replaces the original in one render,
          // without local thumbnail generation or Firebase round-trips.
          if (previewDataUrl) cacheThumbDataUrl(newPath, previewDataUrl);
          if (originalPath && originalPath !== newPath) {
            pendingRemovalPathsRef.current.add(originalPath);
            editorReplacedPathsRef.current.add(originalPath);
          }
          updateThumbs((prev) => replaceRailPath(prev, originalPath, newPath, railIdentity));
          dropThumb(originalPath);

          const replacement = editorReplacementQueueRef.current
            .catch(() => {})
            .then(async () => {
              const { uid } = useSyncStore.getState();
              if (uid !== owner) throw new Error("Account changed during save");
              if (uid) {
                const [{ deleteScreenshotByPath, findDocForCachePath, publishScreenshotReplacement, setScreenshotPinned, waitForScreenshotPublish }, { getDevice }] = await Promise.all([
                  import("@/lib/sync/screenshots"),
                  import("@/lib/sync/engine"),
                ]);
                const device = getDevice();
                if (!device) throw new Error("Sync device unavailable");
                // Upload replacement first. Old cloud image stays valid until
                // the new thumb/full are safely stored.
                const result = await publishScreenshotReplacement(uid, device, newPath);
                await uploadsRef.current.get(originalPath);
                await waitForScreenshotPublish(originalPath);
                const original = originalPath ? findDocForCachePath(originalPath) : null;
                const originalDocId = originalPath
                  ? original?.id ?? cloudScreenshotId(originalPath) ?? useSyncStore.getState().localCaptureDocIds[originalPath]
                  : null;
                if (original?.pinned && result && result.docId !== originalDocId) {
                  await setScreenshotPinned(uid, result.docId, true, original.pinnedAt ?? original.createdAt);
                }
                if (result?.docId === originalDocId) {
                  // An unchanged export reuses the old cloud object.
                  pendingRemovalPathsRef.current.delete(originalPath);
                  editorReplacedPathsRef.current.delete(originalPath);
                  if (!editorReplacedPathsRef.current.has(newPath)) {
                    updateThumbs((prev) => replaceRailPath(prev, newPath, result.cloudPath, railIdentity));
                  }
                }
                // An unchanged export can dedupe to the original document.
                // Never delete the document that now backs the replacement.
                if (
                  originalPath &&
                  originalPath !== newPath &&
                  result?.docId !== originalDocId
                ) {
                  await deleteScreenshotByPath(uid, originalPath);
                }
              } else if (originalPath && originalPath !== newPath) {
                await invoke("delete_file", { path: originalPath });
              }
            });

          editorReplacementQueueRef.current = replacement
            .catch((error) => {
              pendingRemovalPathsRef.current.delete(originalPath);
              editorReplacedPathsRef.current.delete(originalPath);
              if (owner === useSyncStore.getState().uid && originalPath) mergeThumbPages([originalPath]);
              console.error("edited screenshot replacement failed:", error);
              toast.error("Could not sync edited screenshot", { duration: 5000 });
            });
          uploadsRef.current.set(newPath, editorReplacementQueueRef.current);
          void editorReplacementQueueRef.current.finally(() => uploadsRef.current.delete(newPath));
        }
      ),
      listen("open-license", async () => {
        await showNormalWindow(getCurrentWindow(), 520, 640, {
          title: "Activate SyncShot",
        });
        setMode("main");
        setShowPaywall(true);
      }),
      // Dock-icon click / second launch (emitted from Rust). If the column is
      // hidden, resurface it: expanded if there are screenshots, otherwise the
      // collapsed notch launcher. If a window is already visible, just focus it.
      listen("surface-column", async () => {
        try {
          const w = getCurrentWindow();
          if (await w.isVisible()) { await w.setFocus(); return; }
        } catch {}
        if (modeRef.current !== "thumbnail") await restoreRailStyle();
        setMode("thumbnail");
        if (thumbsRef.current.length > 0) {
          isCollapsedRef.current = false;
          setIsCollapsed(false);
          await openThumbnailWindow();
        } else {
          pendingCopies.current.clear();
          railActionHold.current = null;
          isCollapsedRef.current = true;
          setIsCollapsed(true);
          setMode("thumbnail");

          await showCollapsedThumbnail();
        }
      }),
      // Tray "Sign in & Sync" → straight into the single hosted auth window
      // (same one-window flow as launch); no intermediate launcher card.
      listen("open-library", () => { void openPairing(); }),
      // Tray "Log Out" signs this device out (engine is code-split off the
      // critical path, so pull it in lazily). authState → signedOut then flips
      // the tray menu back via the bridge effect above.
      listen("tray-logout", () => {
        import("@/lib/sync/engine")
          .then((m) => m.signOutDevice())
          .catch((e) => console.error("tray logout failed:", e));
      }),
    ];
    for (const registration of subscriptions) {
      void listeners.add(registration).catch(console.error);
    }
    return listeners.dispose;
  }, [handleCapture, updateThumbs, mergeThumbPages, openThumbnailWindow, openPairing]);

  const handleAddImage = useCallback((file: File) => {
    const state = useSyncStore.getState();
    if (state.authState !== "signedIn" || !state.uid) {
      toast.error("Sign in to SyncShot to add an image");
      void openPairing();
      return;
    }
    const supported = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
    if (!supported.has(file.type.toLowerCase())) {
      toast.error("Choose a PNG, JPEG, GIF, or WebP image");
      return;
    }
    const sizeError = imageSizeError(file.size);
    if (sizeError) {
      toast.error(sizeError);
      return;
    }

    // Show the user's chosen bytes immediately from memory. No Application
    // Support cache file is created; this temporary identity lives only until
    // Firebase has the full image and the publisher swaps in its cloud id.
    const stagingPath = importScreenshotPath();
    cacheThumbBlob(stagingPath, file);
    updateThumbs((prev) => [stagingPath, ...prev.filter((path) => path !== stagingPath)]);
    keepRailOpenAfterAction();

    const upload = Promise.all([
      import("@/lib/sync/screenshots"),
      import("@/lib/sync/engine"),
    ]).then(async ([{ publishImportedImage }, { getDevice }]) => {
      const liveUid = useSyncStore.getState().uid;
      const device = getDevice();
      if (!liveUid || liveUid !== state.uid || device?.uid !== liveUid) throw new Error("Account changed before upload");
      await publishImportedImage(liveUid, device, stagingPath, file);
    }).catch((error) => {
      updateThumbs((prev) => prev.filter((path) => path !== stagingPath));
      dropThumb(stagingPath);
      console.error("manual image upload failed:", error);
      toast.error("Could not add image", {
        description: error instanceof Error ? error.message : "Upload failed — check your connection",
        duration: 5000,
      });
    });
    uploadsRef.current.set(stagingPath, upload);
    return upload.finally(() => uploadsRef.current.delete(stagingPath));
  }, [keepRailOpenAfterAction, openPairing, updateThumbs]);

  const addDroppedImages = useCallback(async (paths: string[]) => {
    const owner = useSyncStore.getState().uid;
    if (!owner) {
      toast.error("Sign in to SyncShot to add images");
      await openPairing();
      return;
    }
    handleColumnViewChange("screenshots");
    for (const path of paths) {
      if (useSyncStore.getState().uid !== owner) break;
      try {
        const buffer = await invoke<ArrayBuffer>("read_dropped_image", { path });
        if (useSyncStore.getState().uid !== owner) break;
        const bytes = new Uint8Array(buffer);
        const type = bytes[0] === 0xff ? "image/jpeg"
          : bytes[0] === 0x47 ? "image/gif"
          : bytes[0] === 0x52 ? "image/webp"
          : "image/png";
        await handleAddImage(new File([buffer], path.split("/").pop() || "Screenshot", { type }));
      } catch (error) {
        toast.error("Could not add image", { description: String(error) });
      }
    }
  }, [handleAddImage, handleColumnViewChange, openPairing]);

  useEffect(() => {
    if (mode !== "thumbnail" || isCollapsed) return;
    const listeners = nativeListeners();
    const setDrop = (active: boolean) => {
      railDropActiveRef.current = active;
      setReceivingDrop(active);
    };
    void listeners.add(getCurrentWindow().onDragDropEvent(({ payload }) => {
      if (payload.type === "leave" || payload.type === "drop") {
        const incoming = railDropActiveRef.current;
        setDrop(false);
        if (incoming) {
          recordRailActivity();
          if (payload.type === "drop") void addDroppedImages(payload.paths);
        }
      } else if (activeScreenshotDrags.current === 0) {
        setDrop(true);
      }
    })).catch(console.error);
    return () => {
      listeners.dispose();
      setDrop(false);
    };
  }, [mode, isCollapsed, addDroppedImages, recordRailActivity]);

  const openingImage = useRef<{ path: string } | null>(null);
  const editorOriginal = useRef<{
    requestId: string;
    ownerUid: string | null;
    resolve: (signal: AbortSignal) => Promise<EditorOriginalSource>;
    controller?: AbortController;
  } | null>(null);

  useEffect(() => {
    const listeners = nativeListeners();
    const cancel = () => {
      editorOriginal.current?.controller?.abort();
      editorOriginal.current = null;
    };
    const account = useSyncStore.subscribe((state, previous) => {
      if (state.uid !== previous.uid) cancel();
    });
    void listeners.add(listen<{ requestId: string }>("editor-closed", ({ payload }) => {
      if (editorOriginal.current?.requestId === payload?.requestId) cancel();
    })).catch(console.error);
    void listeners.add(listen<{ requestId: string }>("editor-original-request", ({ payload }) => {
      const source = editorOriginal.current;
      if (!source || source.requestId !== payload.requestId || source.controller ||
          source.ownerUid !== useSyncStore.getState().uid) return;
      const controller = new AbortController();
      source.controller = controller;
      const send = (result: EditorOriginalResult) => {
        if (controller.signal.aborted || editorOriginal.current !== source) return;
        source.controller = undefined;
        return emitTo("editor-main", "editor-original-result", result);
      };
      void source.resolve(controller.signal).then(
        original => send({ requestId: source.requestId, ...original }),
        error => send({
          requestId: source.requestId,
          error: error instanceof Error ? error.message : "Could not load the full screenshot.",
        }),
      ).catch(console.error);
    })).catch(console.error);
    return () => { listeners.dispose(); account(); cancel(); };
  }, []);

  const handleThumbnailItemEdit = useCallback(async (path: string) => {
    if (openingImage.current?.path === path) return;
    const request = { path };
    keepRailOpenAfterAction();
    openingImage.current = request;
    const ownerUid = useSyncStore.getState().uid;
    const capture = capturePreview.current?.path === path ? capturePreview.current : null;
    const current = () => openingImage.current === request && ownerUid === useSyncStore.getState().uid;
    const anchor = invoke<[number, number]>("get_mouse_position").catch(() => null);
    try {
      let readOnly = !isManagedScreenshotPath(path, saveDir, captureOutboxRef.current);
      let imageUrl: string | undefined;
      let previewUrl: string | undefined;
      let resolveOriginal: ((signal: AbortSignal) => Promise<EditorOriginalSource>) | undefined;
      if (!readOnly) {
        if (!ownerUid) { if (current()) await openPairing(); return; }
        const cached = licenseStatusRef.current;
        const access = cached?.state === "licensed" && cached.key === ownerUid ? cached : await loadLicenseStatus();
        if (!current()) return;
        licenseStatusRef.current = access;
        setLicenseStatus(access);
        if (access.state === "unavailable") throw new Error("Could not verify access. Check your connection and try again.");
        if (access.state !== "licensed" && access.state !== "trial") {
          setShowPaywall(true);
          await showNormalWindow(getCurrentWindow(), 520, 640, { title: "Activate SyncShot" });
          setMode("main");
          return;
        }
      }
      if (capture) {
        readOnly = true;
        previewUrl = capture.url;
        resolveOriginal = async signal => {
          const imagePath = await capture.original;
          signal.throwIfAborted();
          if (!imagePath) throw new Error("The screenshot could not finish saving.");
          const sync = await import("@/lib/sync/screenshots");
          // Reuse the link retained for immediate drag so upload can unlink
          // the outbox file without disrupting an open preview.
          const localPath = await sync.retainedCapturePath(imagePath);
          if (await invoke<boolean>("file_exists", { path: localPath ?? imagePath })) return { imagePath, localPath };
          signal.throwIfAborted();
          const item = sync.findDocForCachePath(imagePath);
          const imageUrl = item && await sync.resolveScreenshotFullImageUrl(item);
          if (!imageUrl) throw new Error("The full screenshot is unavailable.");
          return { imagePath, imageUrl };
        };
      } else if (isImportScreenshotPath(path)) {
        // The original file is still in this webview until upload finishes.
        // Blob URLs are not portable between the two WKWebViews.
        const local = getCachedThumbUrl(path);
        if (!local) throw new Error("Image is still being prepared.");
        const blob = await (await fetch(local)).blob();
        imageUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error("Could not read selected image."));
          reader.readAsDataURL(blob);
        });
        readOnly = true;
      } else if (!readOnly) {
        const { findDocForCachePath, resolveScreenshotFullImageUrl, resolveScreenshotThumbnailUrl, waitForScreenshotOriginal } = await import("@/lib/sync/screenshots");
        const item = findDocForCachePath(path);
        if (item && (isCloudScreenshotPath(path) || item.status === "full")) {
          // Show pixels already available in the rail while the original
          // opens. Never block a full image on a second Storage metadata RPC.
          const [full, cachedPreview] = await Promise.all([
            resolveScreenshotFullImageUrl(item),
            editorThumbnail(cloudScreenshotPath(item.id, item.sha256)).catch(() => undefined),
          ]);
          const thumb = !cachedPreview && !item.preview && (!full || item.thumbUrl)
            ? await resolveScreenshotThumbnailUrl(item).catch(() => null) : null;
          imageUrl = full ?? undefined;
          previewUrl = cachedPreview ?? item.preview ?? thumb ?? undefined;
          readOnly = !full;
          if (!full) resolveOriginal = async signal => {
            const latest = findDocForCachePath(path);
            if (latest?.sha256 !== item.sha256) throw new Error("The screenshot changed or was removed.");
            const original = await waitForScreenshotOriginal(path, signal, null);
            if (!original) throw new Error("The screenshot changed or was removed.");
            const imageUrl = await resolveScreenshotFullImageUrl(original);
            if (!imageUrl) throw new Error("The full screenshot is unavailable.");
            return { imagePath: path, imageUrl };
          };
        } else if (isCloudScreenshotPath(path)) {
          throw new Error("Screenshot is no longer available.");
        }
      }
      const location = await anchor;
      if (!current()) return;
      editorOriginal.current?.controller?.abort();
      const requestId = resolveOriginal ? crypto.randomUUID() : undefined;
      editorOriginal.current = requestId && resolveOriginal ? { requestId, ownerUid, resolve: resolveOriginal } : null;
      await invoke("open_editor_window", {
        label: "editor-main", imagePath: path, imageUrl, previewUrl, readOnly, anchor: location, ownerUid, requestId,
      });
      if (!readOnly && !imageUrl && current()) {
        void invoke("copy_to_clipboard", { path }).catch(e => console.error("copy on open failed:", e));
      }
    } catch (error) {
      if (current()) toast.error("Could not open screenshot", { description: error instanceof Error ? error.message : String(error) });
    } finally {
      if (openingImage.current === request) openingImage.current = null;
    }
  }, [keepRailOpenAfterAction, openPairing, saveDir]);

  const handleThumbnailItemRemove = useCallback(async (path: string) => {
    const { screenshots, localCaptureDocIds } = useSyncStore.getState();
    const id = cloudScreenshotId(path) ?? localCaptureDocIds[path];
    if (screenshots.some((item) => item.id === id && item.pinned)) return;
    if (!isManagedScreenshotPath(path, saveDir, captureOutboxRef.current)) {
      toast.info("Desktop screenshots are shown read-only");
      return;
    }
    pendingRemovalPathsRef.current.add(path);
    updateThumbs((prev) => prev.filter((p) => p !== path));
    // Free (and revoke) the deleted shot's cached thumbnail blob URL.
    dropThumb(path);
    // Propagate the delete to Firebase so the doc + Storage blobs are removed
    // and the subscription doesn't resync the shot back onto this (or any
    // other) device. deleteScreenshotByPath reads the file for its content
    // hash, deletes the cloud doc/blobs, THEN deletes the local file — so we
    // must NOT delete the local file first or the hash lookup races it. Signed
    // out (no uid), there's no cloud doc; just drop the local file.
    const { uid } = useSyncStore.getState();
    const remove = async () => {
      try {
        await uploadsRef.current.get(path);
        if (uid !== useSyncStore.getState().uid) return;
        if (uid) {
          const { deleteScreenshotByPath } = await import("@/lib/sync/screenshots");
          await deleteScreenshotByPath(uid, path);
        } else {
          await invoke("delete_file", { path });
        }
      } catch (error) {
        // Deletion did not complete. Restore the tile instead of pretending it
        // succeeded only for it to return after relaunch.
        console.error("screenshot delete failed:", error);
        pendingRemovalPathsRef.current.delete(path);
        mergeThumbPages([path]);
        toast.error("Could not delete screenshot", { duration: 5000 });
        return;
      }
      pendingRemovalPathsRef.current.delete(path);
      dropThumb(path);
    };
    void remove();
  }, [mergeThumbPages, saveDir, updateThumbs]);

  const isReadOnlyScreenshot = useCallback(
    (path: string) => !isManagedScreenshotPath(path, saveDir, captureOutboxRef.current),
    [saveDir],
  );

  useLayoutEffect(() => {
    const root = document.documentElement;
    const body = document.body;
    if (mode === "thumbnail") {
      root.classList.add("bs-transparent");
      body.classList.add("bs-transparent");
    } else {
      root.classList.remove("bs-transparent");
      body.classList.remove("bs-transparent");
    }
  }, [mode]);

  if (mode === "thumbnail") {
    return (
      <ScreenshotThumbnail
        paths={thumbs}
        autoCopiedPath={autoCopy?.path}
        revealPath={revealPath}
        isCollapsed={isCollapsed}
        columnView={columnView}
        onColumnViewChange={handleColumnViewChange}
        onAddImage={handleAddImage}
        onOpenPreferences={handleOpenPreferences}
        receivingDrop={receivingDrop}
        onEdit={handleThumbnailItemEdit}
        onRemove={handleThumbnailItemRemove}
        isReadOnly={isReadOnlyScreenshot}
        onToggleCollapsed={handleToggleCollapsed}
        onActivity={recordRailActivity}
        onHorizontalScroll={keepRailOpenAfterAction}
        onScreenshotAction={keepRailOpenAfterAction}
        onCopyStart={beginRailCopy}
        onLoadMore={loadOlderPillPage}
        onDragStateChange={handleScreenshotDragStateChange}
      />
    );
  }

  if (mode === "pairing") {
    // The shared native window is transparent (for the column overlay) — the
    // pairing UI needs its own opaque backdrop or the desktop shows through.
    return (
      <div data-tauri-drag-region className="relative h-dvh w-full overflow-hidden bg-background text-foreground">
        <div
          data-tauri-drag-region
          aria-hidden="true"
          className="absolute inset-x-0 top-0 z-10 flex h-10 cursor-grab select-none items-center justify-center active:cursor-grabbing"
        >
          <div className="pointer-events-none h-1 w-12 rounded-full bg-muted-foreground/70" />
        </div>
        <Suspense fallback={<LoadingFallback />}>
          <SignInView autoStart={pairingAutoStart} />
        </Suspense>
      </div>
    );
  }

  if (showPaywall || licenseStatus?.state === "expired") {
    return (
      <Suspense fallback={<LoadingFallback />}>
        <Paywall
          reason={licenseStatus?.state === "expired" ? "expired" : "manual"}
          onActivated={handleActivated}
          onClose={() => { setShowPaywall(false); void restoreColumnAfterModal(); }}
        />
      </Suspense>
    );
  }

  return null;
}

export default App;
