import { MaterialSymbol } from "@/components/ui/material-symbol";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";
import fallbackDragIcon from "../../src-tauri/icons/32x32.png?inline";
import { startDrag } from "@crabnebula/tauri-plugin-drag";
import { Check, ChevronUp, Copy, Crop, Download, ImageOff, Link2, Loader2, Pin, PinOff, Settings, Trash2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { setHistoryViewport, useSyncStore } from "@/stores/syncStore";
import { dropThumb, getCachedThumbUrl, peekInlineThumb, requestRemoteThumbUrl, requestThumbUrl } from "@/lib/thumbCache";
import { cloudScreenshotId, cloudScreenshotPath, isCloudScreenshotPath, isImportScreenshotPath, screenshotById } from "@/lib/sync/order";
import { computeWindowRange, shouldLoadMore, windowItemOffset, windowTotalWidth, type WindowRange } from "@/lib/railWindow";
import { dragFileSession, hasDragFile, parkDragFile, takeDragFile } from "@/lib/sync/dragFiles";
import { TaskGate, type GateHandle } from "@/lib/taskGate";
import { recordPhoneScreenshotTiming } from "@/lib/sync/phoneScreenshotTiming";
import type { ScreenshotDragSource } from "@/lib/sync/screenshots";
import type { ColumnView } from "@/App";

// Lazy: the clipboard list transitively pulls Firebase (~715KB) via
// lib/sync/clipboard — keep it out of the startup-critical column chunk and
// only fetch it the first time the user switches to the Text view.
const loadClipboardColumnList = () =>
  import("./ClipboardX/ClipboardColumnList").then((m) => ({ default: m.ClipboardColumnList }));
const ClipboardColumnList = lazy(loadClipboardColumnList);

let screenshotActions: Promise<typeof import("@/lib/sync/screenshots")> | undefined;
const loadScreenshotActions = () => screenshotActions ??= import("@/lib/sync/screenshots").catch(error => {
  screenshotActions = undefined;
  throw error;
});

interface ScreenshotThumbnailProps {
  revealPath?: string;
  autoCopiedPath?: string;
  paths: string[];
  isCollapsed: boolean;
  columnView: ColumnView;
  onColumnViewChange: (view: ColumnView) => void;
  onAddImage: (file: File) => void;
  onOpenPreferences: () => void;
  receivingDrop?: boolean;
  onEdit: (path: string) => void | Promise<void>;
  onRemove: (path: string) => void;
  onToggleCollapsed: () => void;
  /** Legacy/externally owned images can be viewed and copied, never mutated. */
  isReadOnly?: (path: string) => boolean;
  /** Actual rail input resets the idle deadline. */
  onActivity?: () => void;
  /** One horizontal gesture holds either list open, including native momentum. */
  onHorizontalScroll?: () => void;
  /** Request the next newest-first source page once the rail reaches its end. */
  onLoadMore?: () => void;
  onScreenshotAction?: () => void;
  onCopyStart?: () => () => void;
  onDragStateChange?: (active: boolean) => void;
}

// Memoized: the parent (MainApp) re-renders on auth/license/poll churn; the
// column's props are stable (paths array identity only changes on a real
// add/remove/reorder, handlers are useCallbacks), so none of that churn
// reconciles the column subtree anymore.
export const ScreenshotThumbnail = memo(function ScreenshotThumbnail({
  paths,
  revealPath,
  autoCopiedPath,
  isCollapsed,
  columnView,
  onColumnViewChange,
  onAddImage,
  onOpenPreferences,
  receivingDrop = false,
  onEdit,
  onRemove,
  onToggleCollapsed,
  isReadOnly = () => false,
  onActivity,
  onHorizontalScroll,
  onLoadMore,
  onDragStateChange,
  onScreenshotAction,
  onCopyStart,
}: ScreenshotThumbnailProps) {
  const imageInputRef = useRef<HTMLInputElement>(null);
  const shelfRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const shelf = shelfRef.current;
    if (!shelf) return;
    // Route horizontal gestures to the active row, even over the header
    // or a button in an inactive WebView. Shift+wheel supports a mouse.
    const scroll = (event: WheelEvent) => {
      if (isCollapsed || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
      const dx = event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX;
      if (!dx || (!event.shiftKey && Math.abs(dx) < Math.abs(event.deltaY))) return;
      // The hidden screenshot scroller stays mounted behind Text. Route by
      // active view, including gestures over the header or a list boundary.
      const list = shelf.querySelector<HTMLElement>(`[data-thumb-scroll="${columnView}"]`);
      if (!list) return;
      onHorizontalScroll?.();
      if (list.scrollWidth <= list.clientWidth) return;
      // WebKit handles native momentum inside the list. Count it towards
      // the deadline without applying the same displacement twice.
      if (!event.cancelable && list.contains(event.target as Node)) return;
      event.preventDefault();
      const step = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? list.clientWidth : 1;
      const old = list.scrollLeft;
      list.scrollLeft = Math.max(0, Math.min(list.scrollWidth - list.clientWidth, old + dx * step));
      if (columnView === "screenshots" && dx > 0 && old >= list.scrollWidth - list.clientWidth - 1) onLoadMore?.();
    };
    shelf.addEventListener("wheel", scroll, { passive: false });
    return () => shelf.removeEventListener("wheel", scroll);
  }, [columnView, isCollapsed, onHorizontalScroll, onLoadMore]);

  useEffect(() => {
    if (isCollapsed) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (!event.repeat) onToggleCollapsed();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isCollapsed, onToggleCollapsed]);

  useEffect(() => {
    let pressed: Element | null = null;
    const press = (event: Event) => {
      const { x, y } = (event as CustomEvent<{ x: number; y: number }>).detail;
      pressed = document.elementFromPoint(x, y)?.closest("[data-rail-image]") ?? null;
      pressed?.dispatchEvent(new Event("syncshot-image-press"));
    };
    const drag = () => { if (pressed?.isConnected) pressed.dispatchEvent(new Event("syncshot-start-drag")); };
    const release = (event: Event) => {
      const target = pressed;
      pressed = null;
      if (!target?.isConnected) return;
      target.dispatchEvent(new Event("syncshot-end-drag"));
      const end = (event as CustomEvent<{ click: boolean; x: number; y: number }>).detail;
      if (end?.click && document.elementFromPoint(end.x, end.y)?.closest("[data-rail-image]") === target) {
        target.dispatchEvent(new Event("syncshot-image-click"));
      }
    };
    window.addEventListener("syncshot-rail-press", press);
    window.addEventListener("syncshot-rail-drag", drag);
    window.addEventListener("syncshot-rail-release", release);
    return () => {
      window.removeEventListener("syncshot-rail-press", press);
      window.removeEventListener("syncshot-rail-drag", drag);
      window.removeEventListener("syncshot-rail-release", release);
    };
  }, []);

  // Keep the scroll position while collapsed. The list only preloads while visible.
  return (
    <>
      <button
        type="button"
        onClick={event => { if (event.detail === 0) onToggleCollapsed(); }}
        aria-label={isCollapsed ? "Show screenshots" : "Hide screenshots"}
        title={isCollapsed ? "Show screenshots" : "Hide screenshots"}
        className="bs-edge-pill fixed top-0 z-30 flex items-center justify-center cursor-pointer"
      >
        <Crop size={20} aria-hidden="true" />
      </button>
      <div
        ref={shelfRef}
        className={`bs-glass-rail fixed inset-x-0 bottom-0 overflow-hidden select-none ${isCollapsed ? "hidden" : "flex"}`}
        onPointerMove={event => {
          if (event.movementX || event.movementY) onActivity?.();
        }}
        onPointerDownCapture={onActivity}
        onKeyDownCapture={onActivity}
        onWheelCapture={onActivity}
      >
        <div className="flex-1 min-w-0 flex flex-col">
          {/* Screenshots / Text segmented toggle, pinned above the active list. */}
          <div className="shrink-0 px-3 py-2.5">
            <input
              ref={imageInputRef}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              className="sr-only"
              aria-label="Choose image"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) onAddImage(file);
              }}
            />
            <div className="flex h-8 items-center gap-1">
              <div className="bs-shelf-brand flex-1 items-center gap-2 pl-1 text-sm font-semibold">
                <Crop size={17} aria-hidden="true" /> SyncShot
              </div>
              <div className="flex h-full min-w-0 items-center gap-0.5 rounded-full bg-white/10 p-0.5">
                <button
                  type="button"
                  onClick={() => onColumnViewChange("screenshots")}
                  aria-pressed={columnView === "screenshots"}
                  className={`flex h-full grow items-center justify-center gap-1.5 rounded-full px-3 text-xs leading-none cursor-pointer transition-colors ${
                    columnView === "screenshots"
                      ? "bg-white text-neutral-950"
                      : "text-white/75 hover:bg-white/10 hover:text-white"
                  }`}
                >
                  <MaterialSymbol name="photo_library" className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="whitespace-nowrap leading-none">Screenshots</span>
                </button>
                <button
                  type="button"
                  onClick={() => onColumnViewChange("clipboard")}
                  aria-pressed={columnView === "clipboard"}
                  className={`flex h-full grow items-center justify-center gap-1.5 rounded-full px-3 text-xs leading-none cursor-pointer transition-colors ${
                    columnView === "clipboard"
                      ? "bg-white text-neutral-950"
                      : "text-white/75 hover:bg-white/10 hover:text-white"
                  }`}
                >
                  <MaterialSymbol name="content_paste" className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="whitespace-nowrap leading-none">Text</span>
                </button>
              </div>
              <div className="flex flex-1 justify-end gap-1">
                <button
                  type="button"
                  onClick={onOpenPreferences}
                  aria-label="Preferences"
                  title="Preferences"
                  className="flex size-8 shrink-0 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
                >
                  <Settings size={17} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onColumnViewChange("screenshots");
                    imageInputRef.current?.click();
                  }}
                  aria-label="Add image"
                  title="Add image"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
                >
                  <MaterialSymbol name="add_photo_alternate" className="size-4" aria-hidden="true" />
                </button>
                <button type="button" onClick={onToggleCollapsed} title="Collapse SyncShot"
                  aria-label="Collapse SyncShot"
                  className="flex size-8 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 cursor-pointer">
                  <ChevronUp size={17} aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>

          {receivingDrop && (
            <div role="status" className="pointer-events-none absolute inset-2 z-20 grid place-items-center rounded-xl border-2 border-dashed border-primary bg-card/90 px-3 text-center text-sm font-medium">
              Drop images to add
            </div>
          )}
          <VirtualThumbList
            paths={paths}
            revealPath={revealPath}
            autoCopiedPath={autoCopiedPath}
            revealed={!isCollapsed && columnView === "screenshots"}
            onEdit={onEdit}
            onRemove={onRemove}
            isReadOnly={isReadOnly}
            onActivity={onActivity}
            onLoadMore={onLoadMore}
            onDragStateChange={onDragStateChange}
            onScreenshotAction={onScreenshotAction}
            onCopyStart={onCopyStart}
          />

          {!isCollapsed && columnView === "clipboard" ? (
            <div
              onScroll={onActivity}
              className="flex min-h-0 min-w-0 flex-1 flex-col"
            >
              <Suspense fallback={null}>
                <ClipboardColumnList />
              </Suspense>
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
});

// ---------------------------------------------------------------------------
// Window fixed-width slots along the shelf. Keep just the visible previews
// and a small overscan buffer mounted, even for a large synced library.
const LIST_GAP = 12;
// Keep only a few thumbnails on either side so reversing direction also hits the cache.
const OVERSCAN = 2;
const ITEM_WIDTH = 190;
const SHELF_WIDTH = 1024;
const dragWarmGate = new TaskGate(2);

type RailLayout = WindowRange & { visibleStart: number; visibleEnd: number };

function layoutAt(left: number, viewport: number, count: number): RailLayout {
  const visible = computeWindowRange(left, viewport, count, ITEM_WIDTH, LIST_GAP, 0);
  return {
    ...computeWindowRange(left, viewport, count, ITEM_WIDTH, LIST_GAP, OVERSCAN),
    visibleStart: visible.start,
    visibleEnd: visible.end,
  };
}

interface VirtualThumbListProps {
  revealPath?: string;
  autoCopiedPath?: string;
  paths: string[];
  /** False while the column is collapsed or the Text view is active — the list
   * is display-hidden (zero layout) but keeps its mounted tiles + state. */
  revealed: boolean;
  onEdit: (path: string) => void | Promise<void>;
  onRemove: (path: string) => void;
  isReadOnly: (path: string) => boolean;
  onActivity?: () => void;
  onLoadMore?: () => void;
  onScreenshotAction?: () => void;
  onCopyStart?: () => () => void;
  onDragStateChange?: (active: boolean) => void;
}

function VirtualThumbList({ paths: sourcePaths, revealPath, autoCopiedPath, revealed, onEdit, onRemove, isReadOnly, onActivity, onLoadMore, onDragStateChange, onScreenshotAction, onCopyStart }: VirtualThumbListProps) {
  const localIds = useSyncStore(state => state.localCaptureDocIds);
  const pinnedIds = useSyncStore(useShallow((state) => state.screenshots.filter((item) => item.pinned).map((item) => item.id)));
  const paths = useMemo(() => {
    if (pinnedIds.length === 0) return sourcePaths;
    const ranks = new Map(pinnedIds.map((id, index) => [id, index]));
    const rank = (path: string) => ranks.get(cloudScreenshotId(path) ?? localIds[path]) ?? pinnedIds.length;
    return [...sourcePaths].sort((a, b) => rank(a) - rank(b));
  }, [sourcePaths, pinnedIds, localIds]);
  const stagingById = useMemo(() => {
    const aliases = new Map<string, string>();
    for (const [local, id] of Object.entries(localIds)) if (!aliases.has(id)) aliases.set(id, local);
    return aliases;
  }, [localIds]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const previousPaths = useRef(paths);
  const scrollAnchor = useRef<{ path: string; offset: number; previousLeft: number } | undefined>(undefined);
  const lastRevealed = useRef<string | undefined>(undefined);
  const pendingReveal = useRef<{ path: string; index: number } | null>(null);
  const [layout, setLayout] = useState(() => layoutAt(0, SHELF_WIDTH - 24, paths.length));
  const revealIndex = revealPath ? paths.indexOf(revealPath) : -1;

  const syncLayout = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !revealed || !el.clientWidth) {
      setHistoryViewport([]);
      return;
    }
    const viewport = Math.max(1, el.clientWidth - 24);
    const pending = pendingReveal.current;
    if (pending && pending.path === revealPath) {
      const right = windowItemOffset(pending.index, ITEM_WIDTH, LIST_GAP) + ITEM_WIDTH;
      el.scrollLeft = Math.max(0, right - viewport);
      lastRevealed.current = pending.path;
      pendingReveal.current = null;
    } else if (previousPaths.current !== paths && el.scrollLeft > 1 && scrollAnchor.current &&
        Math.abs(el.scrollLeft - scrollAnchor.current.previousLeft) < 1) {
      const { path, offset } = scrollAnchor.current;
      const id = cloudScreenshotId(path);
      let index = paths.indexOf(path);
      if (index < 0 && id) index = paths.findIndex(candidate => cloudScreenshotId(candidate) === id);
      if (index >= 0) {
        const anchored = windowItemOffset(index, ITEM_WIDTH, LIST_GAP) + offset;
        if (Math.abs(el.scrollLeft - anchored) > 1) el.scrollLeft = anchored;
      }
    }
    previousPaths.current = paths;
    // Read the real scroll position. Metadata, images and drag sources can
    // finish independently. Only an explicit capture reveal writes here.
    const next = layoutAt(el.scrollLeft, viewport, paths.length);
    const first = paths[next.visibleStart];
    scrollAnchor.current = first ? {
      path: first, previousLeft: el.scrollLeft,
      offset: el.scrollLeft - windowItemOffset(next.visibleStart, ITEM_WIDTH, LIST_GAP),
    } : undefined;
    setHistoryViewport(paths.slice(next.visibleStart, next.visibleEnd)
      .map(path => cloudScreenshotId(path) ?? localIds[path])
      .filter((id): id is string => !!id));
    setLayout(prev =>
      prev.start === next.start && prev.end === next.end &&
      prev.visibleStart === next.visibleStart && prev.visibleEnd === next.visibleEnd ? prev : next,
    );
    if (shouldLoadMore(el.scrollLeft, viewport, windowTotalWidth(paths.length, ITEM_WIDTH, LIST_GAP), ITEM_WIDTH + LIST_GAP)) {
      onLoadMore?.();
    }
  }, [localIds, onLoadMore, paths, revealPath, revealed]);

  useLayoutEffect(() => {
    if (revealPath && revealPath !== lastRevealed.current && revealIndex >= 0) {
      pendingReveal.current = { path: revealPath, index: revealIndex };
    }
    syncLayout();
    window.addEventListener("resize", syncLayout);
    return () => window.removeEventListener("resize", syncLayout);
  }, [revealIndex, revealPath, syncLayout]);

  useEffect(() => () => setHistoryViewport([]), []);

  if (paths.length === 0) {
    return (
      <div className={`flex-1 min-w-0 items-center justify-center px-5 text-center ${revealed ? "flex" : "hidden"}`}>
        <div className="flex flex-col items-center gap-2 rounded-lg bg-card px-3 py-2 text-muted-foreground">
          <ImageOff className="size-5" aria-hidden="true" />
          <p className="text-xs font-medium text-foreground">No screenshots yet</p>
          <p className="text-[11px] leading-4">Recent screenshots will appear here.</p>
        </div>
      </div>
    );
  }
  return (
    <div className={revealed ? "relative flex flex-1 min-h-0 min-w-0" : "hidden"}>
      <div
        ref={scrollRef}
        data-thumb-scroll="screenshots"
        onScroll={() => { onActivity?.(); syncLayout(); }}
        className={`flex-1 min-h-0 min-w-0 overflow-x-auto overflow-y-hidden pb-3 px-3 overscroll-x-contain [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none] ${
          revealed ? "block" : "hidden"
        }`}
      >
        <div className="relative h-full mx-auto" style={{ width: windowTotalWidth(paths.length, ITEM_WIDTH, LIST_GAP) }}>
          {paths.slice(layout.start, layout.end).map((path, offset) => {
            const index = layout.start + offset;
            const visible = revealed && index >= layout.visibleStart && index < layout.visibleEnd;
            return (
              <div
                key={stagingById.get(cloudScreenshotId(path) ?? "") ?? path}
                className="absolute inset-y-0"
                style={{ left: windowItemOffset(index, ITEM_WIDTH, LIST_GAP), width: ITEM_WIDTH }}
              >
                <ThumbnailItem
                  path={path}
                  autoCopied={path === autoCopiedPath}
                  measureReveal={path === revealPath}
                  visible={visible}
                  warmDrag={visible || (revealed && index === layout.visibleEnd && isCloudScreenshotPath(path))}
                  onEdit={onEdit}
                  onRemove={onRemove}
                  readOnly={isReadOnly(path)}
                  onDragStateChange={onDragStateChange}
                  onScreenshotAction={onScreenshotAction}
                  onCopyStart={onCopyStart}
                />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

interface ThumbnailItemProps {
  autoCopied?: boolean;
  warmDrag?: boolean;
  measureReveal?: boolean;
  visible?: boolean;
  path: string;
  onEdit: (path: string) => void | Promise<void>;
  onRemove: (path: string) => void;
  readOnly: boolean;
  onScreenshotAction?: () => void;
  onCopyStart?: () => () => void;
  onDragStateChange?: (active: boolean) => void;
}

// A synced shot whose Storage blob never downloaded — or an orphaned/corrupted
// doc with no valid blob at all — must NOT park the tile in a perpetual shimmer.
// Bound both the Firebase URL resolve and the remote image load so the remote
// fallback ALWAYS reaches a terminal state (rendered or "unavailable"). Local
// thumbnail requests are NOT time-bounded — see thumbCache.
const REMOTE_TIMEOUT_MS = 5000;

// Test-load `url` in an off-DOM <img> and resolve true only if it actually
// decoded (false on error or after `timeoutMs`). Used for the two FALLBACK
// sources only — asset:// local file and remote Firebase URL — which can fail
// in ways the on-DOM <img> onError must not ping-pong over. Blob URLs minted
// from our own Rust thumbnail bytes skip this: they decode or they don't, and
// <img decoding="async"> already keeps that off the critical path (probing
// them doubled every decode).
//
// `cors` MUST match the displayed <img>'s crossOrigin mode for the SAME src, or
// WKWebView serves the probe's cached response in the wrong mode and paints a
// broken "?". The modes map to the source kinds:
//   • LOCAL  asset:// files → cors=true  (Tauri's asset protocol returns CORS
//     headers). Fallback only — blocked in release.
//   • REMOTE Firebase URLs  → cors=false (the Storage bucket has NO CORS config
//     — by design; synced bytes are fetched in Rust — so a crossOrigin probe
//     is rejected and the image never loads; a plain no-cors <img> loads the
//     token URL fine, just like the public share link).
function probeImage(url: string, timeoutMs?: number, cors = true): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    if (cors) img.crossOrigin = "anonymous";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(ok);
    };
    if (timeoutMs) timer = setTimeout(() => finish(false), timeoutMs);
    img.onload = () => finish(true);
    img.onerror = () => finish(false);
    img.src = url;
  });
}

// Resolve `p`, or null if it rejects or doesn't settle within `ms` — so a
// hung getDownloadURL() can't stall the fallback short of its terminal state.
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  // Release each timer as soon as the lookup settles. A long flick can
  // otherwise leave hundreds of already-resolved races pending for 5s.
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), ms);
    const finish = (value: T | null) => {
      clearTimeout(timer);
      resolve(value);
    };
    void p.then(finish, () => finish(null));
  });
}

// Memoized: scroll-window shifts re-render the list container, and without
// memo every mounted tile would re-render on each shift. Props are stable
// (path string + App-level useCallback handlers).
/** Timestamped drag stages in the local capture diagnostics log. */
function dragDiagnostic(stage: string) {
  const focus = typeof document !== "undefined" && document.hasFocus() ? "key" : "notkey";
  void Promise.resolve()
    .then(() => invoke("drag_diagnostic", { stage: `${stage} ${focus}` }))
    .catch(() => {});
}

// Reuse already-decoded preview pixels. A cross-origin or loading thumbnail
// falls back to the bundled PNG immediately; neither blocks the OS drag.
function iconForDrag(image: HTMLImageElement | null): string {
  if (!image?.naturalWidth || !image.naturalHeight) return fallbackDragIcon;
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 96 / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) return fallbackDragIcon;
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } catch { return fallbackDragIcon; }
}

type CopyResult = "copied" | "failed" | "unpaired";

async function copyToClipboard(path: string, kind: "image" | "link"): Promise<CopyResult> {
  if (kind === "image") {
    const { copyScreenshotToClipboard } = await loadScreenshotActions();
    return await copyScreenshotToClipboard(path) ? "copied" : "failed";
  }
  // Create a public link only on explicit request. Never show the URL in a toast.
  const uid = useSyncStore.getState().uid;
  if (!uid) return "unpaired";
  const [{ shareScreenshotLink }, { getDevice }, { setLocalClipboard }] = await Promise.all([
    loadScreenshotActions(), import("@/lib/sync/engine"), import("@/lib/sync/clipboard"),
  ]);
  const device = getDevice();
  if (!device || uid !== useSyncStore.getState().uid) return "unpaired";
  const url = await shareScreenshotLink(uid, device, path);
  await setLocalClipboard(url);
  return "copied";
}

function CopyButton({ kind, path, onCopyStart, autoCopied }: Pick<ThumbnailItemProps, "path" | "onCopyStart" | "autoCopied"> & { kind: "image" | "link" }) {
  const [manual, setStatus] = useState<"idle" | "copying" | CopyResult>("idle");
  const status = manual === "idle" && autoCopied ? "copied" : manual;
  const busy = status === "copying";
  const link = kind === "link";
  const label = link ? "Copy share link" : "Copy image";
  const feedback = status === "copied" ? (link ? "Link copied" : "Copied")
    : status === "failed" ? "Copy failed" : status === "unpaired" ? "Pair first" : "";
  const Icon = busy ? Loader2 : status === "copied" ? Check : link ? Link2 : Copy;

  useEffect(() => {
    if (manual === "idle" || manual === "copying") return;
    const timer = setTimeout(() => setStatus("idle"), 1500);
    return () => clearTimeout(timer);
  }, [manual]);

  const copy = async () => {
    if (busy) return;
    const finish = onCopyStart?.();
    setStatus("copying");
    try {
      setStatus(await copyToClipboard(path, kind));
    } catch {
      setStatus("failed");
    } finally {
      finish?.();
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={(event) => { event.stopPropagation(); void copy(); }}
        onPointerDown={(event) => event.stopPropagation()}
        aria-label={label}
        aria-disabled={busy}
        title={feedback || (busy ? (link ? "Copying link" : "Copying image") : label)}
        className={cn(
          "absolute z-10 flex h-6 cursor-pointer items-center justify-center gap-1 rounded-full text-white shadow-md transition-opacity focus-visible:opacity-100",
          link ? "bottom-1.5 left-1.5" : "top-1.5 right-1.5",
          status === "idle" && "rail-action size-6 bg-neutral-900/80 opacity-0 hover:bg-blue-600/90",
          busy && "size-6 cursor-wait bg-neutral-900/80",
          status === "copied" && "bg-blue-700 px-2",
          (status === "failed" || status === "unpaired") && "bg-red-800 px-2",
        )}
      >
        <Icon className={cn("size-3", busy && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
        {feedback && <span className="whitespace-nowrap text-xs font-medium" aria-hidden="true">{feedback}</span>}
      </button>
      <span className="sr-only" role="status">{feedback}</span>
    </>
  );
}

export const ThumbnailItem = memo(function ThumbnailItem({ path, autoCopied, warmDrag = false, visible = true, measureReveal = false, onEdit, onRemove, readOnly, onDragStateChange, onScreenshotAction, onCopyStart }: ThumbnailItemProps) {
  const isUploading = isImportScreenshotPath(path);
  const cloudId = cloudScreenshotId(path);
  const pinId = useSyncStore((state) => cloudId ?? state.localCaptureDocIds[path]);
  const pinned = useSyncStore((state) => !!pinId && !!screenshotById(state.screenshots, pinId)?.pinned);
  const cloudItem = useSyncStore(state => {
    const item = cloudId ? screenshotById(state.screenshots, cloudId) : undefined;
    return item && path === cloudScreenshotPath(item.id, item.sha256) ? item : undefined;
  });
  const cloudFileAvailable = cloudItem?.status === "full" && Boolean(cloudItem.fullPath);
  const uploadingOriginal = cloudItem?.status === "thumb" && cloudItem.device.platform === "android";
  const [pinBusy, setPinBusy] = useState(false);
  // New Mac/Android uploads persist a tokenized thumbnail URL in Firestore.
  // The URL avoids a separate Storage metadata round trip.
  const directRemoteSrc = useSyncStore((state) => {
    if (!cloudId) return "";
    const item = screenshotById(state.screenshots, cloudId);
    const url = item?.thumbUrl ?? "";
    if (!url || !item?.sha256 || url.includes("syncshotVersion=")) return url;
    return `${url}${url.includes("?") ? "&" : "?"}syncshotVersion=${encodeURIComponent(item.sha256)}`;
  });
  const inlineSrc = useSyncStore((state) => {
    if (!cloudId) return "";
    const item = screenshotById(state.screenshots, cloudId);
    return item && path === cloudScreenshotPath(item.id, item.sha256) ? item.preview || peekInlineThumb(path) || "" : "";
  });
  const [rejected, setRejected] = useState("");
  // Cache-first: a tile whose thumbnail blob URL is already in the module
  // cache commits it in its INITIAL state — remounting (scroll-back, or a
  // future column remount) paints with zero IPC, zero effects-first flash.
  const [src, setSrc] = useState<string>(() => getCachedThumbUrl(path) || inlineSrc);
  // URL availability is not pixel availability. Keep the shimmer visible until
  // WebKit actually decodes and paints the image (onLoad), including direct
  // Firebase URLs restored from Firestore.
  const [ready, setReady] = useState(false);
  // Terminal "unavailable" state: every source (thumb, local, remote) was tried
  // and none rendered. Shows a static placeholder (still deletable) instead of
  // looping back to the shimmer.
  const [failed, setFailed] = useState(false);
  const [isExiting, setIsExiting] = useState(false);
  const [download, setDownload] = useState<"idle" | "saving" | "saved">("idle");
  useEffect(() => {
    if (download !== "saved") return;
    const timer = setTimeout(() => setDownload("idle"), 1500);
    return () => clearTimeout(timer);
  }, [download]);
  const exitingRef = useRef(false);
  useEffect(() => {
    if (!pinned) return;
    exitingRef.current = false;
    setIsExiting(false);
  }, [pinned]);
  const dragImageRef = useRef<HTMLImageElement>(null);
  // A static blur covers quick scrolls. Allocate the reveal surface only
  // after this tile actually enters the staging queue.
  const loadingCanvas = useRef<HTMLCanvasElement>(null);
  const paintedReveal = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!measureReveal || !visible || !ready || cloudItem?.device.platform !== "android" ||
        paintedReveal.current === path) return;
    let frame: number;
    let remainingFrames = 60;
    const afterPaint = () => {
      const image = dragImageRef.current;
      const rect = image?.getBoundingClientRect();
      if (image?.naturalWidth && rect?.width && rect.height && window.innerWidth >= 200 &&
          rect.right > 0 && rect.left < window.innerWidth &&
          rect.bottom > 0 && rect.top < window.innerHeight &&
          document.visibilityState === "visible") {
        paintedReveal.current = path;
        recordPhoneScreenshotTiming(cloudItem, "preview-painted");
      } else if (--remainingFrames > 0) {
        frame = requestAnimationFrame(afterPaint);
      }
    };
    // Read the decoded image's geometry after it has had a rendering frame.
    frame = requestAnimationFrame(() => { frame = requestAnimationFrame(afterPaint); });
    return () => cancelAnimationFrame(frame);
  }, [cloudItem, measureReveal, path, ready, visible]);
  // Downsample the decoded thumbnail once. Scaling this tiny surface gives
  // a soft preview without decoding the original or animating a blur filter.
  const paintLoadingPreview = useCallback((image: HTMLImageElement | null) => {
    const canvas = loadingCanvas.current;
    if (!canvas || !image?.naturalWidth || !image.naturalHeight) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const scale = Math.min(canvas.width / image.naturalWidth, canvas.height / image.naturalHeight);
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    context.fillStyle = "#27272a";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = "high";
    context.drawImage(image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
  }, []);
  const thumbnailRequest = useRef<ReturnType<typeof requestThumbUrl> | null>(null);
  const visibleRef = useRef(visible);
  useLayoutEffect(() => {
    visibleRef.current = visible;
    if (visible) thumbnailRequest.current?.prioritize?.();
  }, [visible]);
  const remoteFallbackRef = useRef<Promise<string | null> | null>(null);
  const dragPreparationRef = useRef<{
    path: string;
    source: Promise<ScreenshotDragSource>;
    session: number;
    ready: boolean;
    cancel?: () => void;
    prioritize?: () => void;
  } | null>(null);
  const dragWarmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragActiveRef = useRef(false);
  // Ends a drag that is still waiting for its file when the button is released,
  // so the very next press starts a new drag instead of being ignored.
  const abandonPendingDragRef = useRef<(() => void) | null>(null);
  // Only a permitted press waiting for native drag startup can show this hint.
  const [dragPending, setDragPending] = useState(false);
  const [stagedDrag, setStagedDrag] = useState<{ path: string; state: "loading" | "ready" | "failed"; percent: number }>();
  const staged = stagedDrag?.path === path;
  const dragReadiness = staged ? stagedDrag.state : "loading";
  const percent = staged ? stagedDrag.percent : 0;
  const preview = inlineSrc && inlineSrc !== rejected ? inlineSrc : "";
  // A URL can arrive before its pixels. Keep inline hints visible during an
  // upgrade, and keep the drag cover off a still-empty thumbnail.
  const loadingThumbnail = !failed && !ready && !preview && !src.startsWith("data:");
  const showDragCover = !!cloudId && visible && staged && !loadingThumbnail && !failed && !uploadingOriginal;
  const dragDisabled = isUploading || (!!cloudId && dragReadiness !== "ready");
  // Readiness is latched on press. A download completing under a held
  // pointer must never turn a disabled gesture into a native drag.
  const blockedPress = useRef(false);
  const pressSource = useRef<"appkit" | "pointer" | null>(null);
  const latchPress = (source: "appkit" | "pointer") => {
    // WebKit and AppKit can report the same down on different frames.
    // Keep the first rejection even if the image finished between them.
    const paired = pressSource.current !== null && pressSource.current !== source;
    blockedPress.current = dragDisabled || (paired && blockedPress.current);
    pressSource.current = paired ? null : source;
  };
  useLayoutEffect(() => {
    if (!showDragCover) return;
    const image = dragImageRef.current;
    paintLoadingPreview(image?.naturalWidth ? image : dragButtonRef.current?.querySelector("img") ?? null);
  }, [showDragCover, paintLoadingPreview]);
  const pointerHeldRef = useRef(false);
  const dragButtonRef = useRef<HTMLButtonElement>(null);
  const dragPointerRef = useRef<{ id: number; x: number; y: number; target: HTMLButtonElement } | null>(null);
  const suppressDragClickRef = useRef(false);
  const openedPressRef = useRef(false);
  const [opening, setOpening] = useState(false);
  const openPressedImage = () => {
    if (suppressDragClickRef.current || openedPressRef.current) return;
    openedPressRef.current = true;
    const pending = onEdit(path);
    if (pending) {
      setOpening(true);
      void pending.finally(() => { if (mountedRef.current) setOpening(false); });
    }
  };
  const mountedRef = useRef(true);

  const releaseDragPointer = () => {
    const pointer = dragPointerRef.current;
    dragPointerRef.current = null;
    if (pointer?.target.hasPointerCapture?.(pointer.id)) {
      pointer.target.releasePointerCapture(pointer.id);
    }
  };

  const releaseDragPreparation = useCallback((expectedPath?: string) => {
    const pending = dragPreparationRef.current;
    if (expectedPath !== undefined && expectedPath !== pending?.path) return;
    dragPreparationRef.current = null;
    if (pending) {
      const reusable = pending.ready;
      pending.cancel?.();
      void pending.source.then(async (source) => {
        if (reusable && await parkDragFile(pending.path, source, pending.session)) return;
        const { releaseScreenshotDragSource } = await loadScreenshotActions();
        await releaseScreenshotDragSource(source);
      }).catch(() => {});
    }
  }, []);

  const prepareDrag = useCallback((background = false, recoverUpload = false) => {
    const previous = dragPreparationRef.current;
    if (previous?.path === path) {
      if (!background) previous.prioritize?.();
      return previous.source;
    }
    if (previous) releaseDragPreparation();
    const controller = new AbortController();
    const onProgress = (percent: number) => {
      if (!controller.signal.aborted) setStagedDrag({ path, state: "loading", percent });
    };
    const load = () => loadScreenshotActions().then(({ prepareScreenshotDragSource }) =>
      cloudId ? prepareScreenshotDragSource(path, { signal: controller.signal, onProgress, recoverUpload }) : prepareScreenshotDragSource(path));
    const session = dragFileSession();
    let task: GateHandle<ScreenshotDragSource> | undefined;
    let priority = !background;
    const download = async () => {
      controller.signal.throwIfAborted();
      if (session !== dragFileSession()) throw new Error("Drag session ended");
      if (cloudId) onProgress(0);
      task = dragWarmGate.schedule(load, priority);
      const result = await task.promise;
      if (!result) throw new Error("Drag preparation cancelled");
      return result;
    };
    const cached = cloudId ? takeDragFile(path) : undefined;
    const source = cached ? cached.then(file => file ?? download()) : download();
    const preparing: NonNullable<typeof dragPreparationRef.current> = {
      path, source, session, ready: false,
      prioritize: () => {
        priority = true;
        task?.prioritize();
      },
      cancel: () => {
        controller.abort();
        task?.cancel();
      },
    };
    dragPreparationRef.current = preparing;
    void source.then(() => {
      if (cloudId && dragPreparationRef.current === preparing) {
        preparing.ready = true;
        setStagedDrag({ path, state: "ready", percent: 100 });
      }
    }, () => {
      if (dragPreparationRef.current !== preparing) return;
      dragPreparationRef.current = null;
      if (cloudId) setStagedDrag({ path, state: "failed", percent: 0 });
    });
    return source;
  }, [cloudId, path, releaseDragPreparation]);

  // A tile can survive when a different version takes over the same slot.
  // Pending gestures and cached files belong to the old version.
  useLayoutEffect(() => () => {
    if (dragWarmTimerRef.current) clearTimeout(dragWarmTimerRef.current);
    if (dragReleaseTimerRef.current) clearTimeout(dragReleaseTimerRef.current);
    abandonPendingDragRef.current?.();
    releaseDragPreparation(path);
  }, [path, releaseDragPreparation]);

  // Reuse a completed file immediately. For cold files, skip transient tiles
  // during a flick and give the pointer first choice of the two transfer slots.
  // Only the next older image can queue speculatively after a longer pause.
  useEffect(() => {
    if (dragReleaseTimerRef.current) clearTimeout(dragReleaseTimerRef.current);
    if (!warmDrag) {
      if (dragWarmTimerRef.current) clearTimeout(dragWarmTimerRef.current);
      if (!dragActiveRef.current && !pointerHeldRef.current) {
        releaseDragPreparation(path);
        setStagedDrag(undefined);
      }
      return;
    }
    if (isUploading || (cloudId && !cloudFileAvailable)) return;
    if (cloudId && visible && hasDragFile(path)) {
      void prepareDrag(true).catch(() => {});
      return;
    }
    // Give missing thumbnail pixels the network first. Hover and press
    // promote the intended original independently, as do parked file hits.
    const timer = setTimeout(() => {
      const hovered = dragButtonRef.current?.closest("[data-rail-hover]");
      void prepareDrag(!hovered).catch(() => {});
    }, !cloudId ? 0 : loadingThumbnail ? 600 : visible ? 72 : 450);
    return () => clearTimeout(timer);
  }, [warmDrag, visible, loadingThumbnail, isUploading, cloudId, cloudFileAvailable, path, prepareDrag, releaseDragPreparation]);

  useEffect(() => {
    mountedRef.current = true;
    const onPointerUp = (event: PointerEvent) => {
      pressSource.current = null;
      if (pointerHeldRef.current) dragDiagnostic(`pointer-${event.type === "pointercancel" ? "cancel" : "up"}`);
      pointerHeldRef.current = false;
      releaseDragPointer();
      abandonPendingDragRef.current?.();
    };
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerUp, true);
    return () => {
      mountedRef.current = false;
      // Once AppKit starts a drag, its completion outlives this virtual tile.
      abandonPendingDragRef.current?.();
      pointerHeldRef.current = false;
      releaseDragPointer();
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerUp, true);
      if (dragWarmTimerRef.current) clearTimeout(dragWarmTimerRef.current);
      if (dragReleaseTimerRef.current) clearTimeout(dragReleaseTimerRef.current);
      releaseDragPreparation();
    };
    // Each tile owns its prepared file for its full mounted lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Resolve a Firebase Storage token URL for this tile when its local cache
  // file is missing or won't decode — a synced (remote) shot whose Rust
  // download hasn't landed yet, an OWN-DEVICE capture whose local file was
  // evicted, or an orphaned doc. Firebase is dynamically imported so it never
  // enters the startup-critical column chunk; the import only fires once a
  // local load DEFINITELY failed (never on a slow local decode — that
  // timeout-then-network pattern fired a wave of per-tile Firebase RPCs on
  // every cold open). `findDocForCachePath` resolves the backing doc for BOTH
  // kinds of cache file — a received shot's `{docId}.png` filename AND an own
  // capture's `shot_{ts}.png` (via the publish-time path→docId map).
  const resolveFallbackUrl = async (): Promise<string | null> => {
    try {
      const { findDocForCachePath, storageDownloadUrl } = await loadScreenshotActions();
      const match = findDocForCachePath(path);
      if (match?.thumbUrl) return match.thumbUrl;
      const storagePath = match?.thumbPath || match?.fullPath;
      if (!storagePath) return null;
      return await storageDownloadUrl(storagePath, match.sha256);
    } catch {
      return null;
    }
  };

  // Source cascade, cache-aware:
  //   1. Module-cached blob URL (handled in the state initializer above).
  //   2. Rust thumbnail bytes via the gated request queue → blob URL,
  //      committed directly (no off-DOM probe — the bytes are our own PNG).
  //   3. On DEFINITE local error only: asset:// full-res (dev origin), then
  //      the time-bounded remote Firebase URL, then terminal "unavailable".
  // Virtualization already guarantees this only runs for tiles in/near the
  // viewport, and unmount cancels a still-queued request (scrolled away).
  useEffect(() => {
    // Usually committed by the state initializer already; the setState here
    // covers a thumb that landed in the cache (via another tile's shared
    // request) between this tile's first render and this effect.
    const cached = getCachedThumbUrl(path);
    // An inline hint may be truncated or stale. Let the ordinary URL/file
    // pipeline run after a decode error, even if a preloader reseeded it.
    if (cached && cached === rejected) dropThumb(path);
    const usable = cached?.startsWith("data:") && cloudId ? null : cached;
    if (usable && usable !== rejected) {
      if (cached && cached !== usable) dropThumb(path);
      setSrc(usable);
      setFailed(false);
      return;
    }

    let cancelled = false;
    // Cloud identities fetch the tiny Firebase WebP through Rust, then render a
    // same-origin in-memory blob. This request is shared with the viewport
    // preloader, so a visible tile never starts a duplicate remote load.
    if (isCloudScreenshotPath(path)) {
      let cancelled = false;
      let request: ReturnType<typeof requestRemoteThumbUrl> | null = null;
      void (async () => {
        // The shelf and its preloader share one request for the WebP. Use
        // WebKit's URL only if native retrieval fails.
        if (directRemoteSrc) {
          setReady(false);
          setFailed(false);
          request = requestRemoteThumbUrl(path, directRemoteSrc, visibleRef.current);
          thumbnailRequest.current = request;
          remoteFallbackRef.current = request.promise;
          try {
            const url = await request.promise;
            if (cancelled) return;
            remoteFallbackRef.current = null;
            setSrc(url || directRemoteSrc);
            setReady(false);
            setFailed(false);
          } catch {
            if (!cancelled) {
              remoteFallbackRef.current = null;
              setSrc(directRemoteSrc);
            }
          }
          return;
        }
        // Bound legacy Firebase metadata lookup once. Repeating the SDK call
        // kept a tile shimmering for 15+ seconds and competed with visible
        // thumbnails. The independent backfill writes `thumbUrl`; its realtime
        // snapshot changes `directRemoteSrc` and retries this effect immediately.
        const remote = await withTimeout(resolveFallbackUrl(), REMOTE_TIMEOUT_MS);
        if (cancelled) return;
        if (!remote) {
          if ((!cached || cached === rejected) && (!inlineSrc || inlineSrc === rejected)) setFailed(true);
          return;
        }
        request = requestRemoteThumbUrl(path, remote, visibleRef.current);
        thumbnailRequest.current = request;
        try {
          const url = await request.promise;
          if (cancelled) return;
          if (url) {
            setSrc(url);
            setReady(false);
            setFailed(false);
          }
        } catch {
          if (cancelled) return;
          // Native HTTP may fail transiently while WebKit can still render the
          // token URL. Keep this final no-CORS fallback instead of stranding a
          // valid cloud screenshot in an unavailable state.
          setSrc(remote);
          setReady(false);
          setFailed(false);
        }
      })();
      return () => {
        cancelled = true;
        remoteFallbackRef.current = null;
        thumbnailRequest.current = null;
        request?.release();
      };
    }

    const request = requestThumbUrl(path, visibleRef.current);
    thumbnailRequest.current = request;

    const commit = (url: string) => {
      if (cancelled) return;
      setSrc(url);
      setReady(false);
      setFailed(false);
    };

    (async () => {
      try {
        const url = await request.promise;
        if (cancelled) return;
        if (url) commit(url);
        // null → cancelled while queued (tile unmounted); nothing to do.
        return;
      } catch {
        // Definite local failure — fall through to the fallback cascade.
      }
      if (cancelled) return;

      // Original full-res local file (dev-origin only; release can't CORS-load it).
      const local = convertFileSrc(path);
      if (await probeImage(local)) {
        commit(local);
        return;
      }
      if (cancelled) return;

      // Remote Firebase token URL — the reliable source for a SYNCED shot whose
      // local cache file is missing/corrupt. Probed/loaded in NO-CORS mode (the
      // Storage bucket has no CORS config). Both resolve + load time-bounded.
      const remote = await withTimeout(resolveFallbackUrl(), REMOTE_TIMEOUT_MS);
      if (cancelled) return;
      if (remote && (await probeImage(remote, REMOTE_TIMEOUT_MS, false))) {
        commit(remote);
        return;
      }
      if (cancelled) return;

      // Exhausted every source — terminal state so the user can SEE + DELETE
      // an orphaned/corrupted doc.
      setSrc("");
      setReady(false);
      setFailed(true);
    })();

    return () => {
      cancelled = true;
      thumbnailRequest.current = null;
      request.release();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [directRemoteSrc, inlineSrc, path, rejected]);

  const beginDrag = () => {
    if (dragActiveRef.current) return;
    if (blockedPress.current || dragDisabled || (cloudId && dragPreparationRef.current?.path !== path)) {
      blockedPress.current = true;
      dragDiagnostic("blocked loading");
      releaseDragPointer();
      pointerHeldRef.current = false;
      return;
    }
    const dragStartedAt = performance.now();
    const usesAppKit = navigator.platform.startsWith("Mac");
    dragDiagnostic(`begin prepared=${cloudId ? dragReadiness : "local"}`);
    dragActiveRef.current = true;
    onDragStateChange?.(true);
    if (dragReleaseTimerRef.current) clearTimeout(dragReleaseTimerRef.current);
    // Capture the physical press before waiting on a file or network.
    const press = usesAppKit ? invoke<number | null>("staged_drag_press") : Promise.resolve(null);
    let started = false;
    let finished = false;
    let releaseCheck: ReturnType<typeof setTimeout> | undefined;
    const pendingHint = setTimeout(() => {
      if (!started && !finished && mountedRef.current) setDragPending(true);
    }, 120);
    const clearPendingHint = () => {
      clearTimeout(pendingHint);
      if (mountedRef.current) setDragPending(false);
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      clearPendingHint();
      clearTimeout(releaseCheck);
      if (abandonPendingDragRef.current === finish) abandonPendingDragRef.current = null;
      dragActiveRef.current = false;
      pointerHeldRef.current = false;
      releaseDragPointer();
      onDragStateChange?.(false);
    };
    let onReleased = finish;
    const watchRelease = () => {
      if (finished) return;
      releaseCheck = setTimeout(async () => {
        const ended = usesAppKit
          ? await Promise.all([press, invoke<number | null>("staged_drag_press")])
              .then(([expected, current]) => current == null || current !== expected).catch(() => false)
          : await invoke<boolean>("primary_mouse_button_down").then(held => held === false).catch(() => false);
        if (finished) return;
        // A new press cannot keep the previous gesture alive if WebKit
        // missed its mouse-up or AppKit did not report completion.
        if (ended) onReleased();
        else watchRelease();
      }, 250);
    };
    abandonPendingDragRef.current = finish;
    if (usesAppKit) watchRelease();
    void (async () => {
      try {
        // A file URL is advertised only after the full original is written.
        const [prepared, expectedPress] = await Promise.all([prepareDrag(), press]);
        const waited = Math.round(performance.now() - dragStartedAt);
        // Native drag must begin while mouse button is still held. Delayed
        // cloud download after release previously spawned a ghost drag.
        // An abandoned attempt keeps the prepared file for the next press.
        if (finished || !mountedRef.current || !pointerHeldRef.current || (usesAppKit && expectedPress == null)) {
          dragDiagnostic(`abort ms=${waited} mounted=${mountedRef.current} held=${pointerHeldRef.current}`);
          return;
        }
        // Keep the viewport's warm file for repeat drags. Give the recipient
        // a separate hard link with its own lifetime, even after scrolling out.
        const retained = !!cloudId && warmDrag && prepared.temporary;
        const source = retained
          ? { path: await invoke<string>("prepare_local_drag_image", { path: prepared.path }), temporary: true }
          : prepared;
        if (finished || !mountedRef.current || !pointerHeldRef.current) {
          if (retained) void invoke("delete_file", { path: source.path }).catch(() => {});
          return;
        }
        abandonPendingDragRef.current = null;
        dragDiagnostic(`start ms=${waited}`);
        clearPendingHint();
        releaseDragPointer();
        started = true;
        if (!retained) dragPreparationRef.current = null;
        const finishFileDrag = (allowReceiverTime: boolean) => {
          if (finished) return;
          // Even without a result callback, a receiving app may need time
          // to read the staged file after the button is released.
          setTimeout(() => {
            void loadScreenshotActions().then(({ releaseScreenshotDragSource }) =>
              releaseScreenshotDragSource(source),
            );
          }, allowReceiverTime ? 120_000 : 0);
          finish();
        };
        onReleased = () => finishFileDrag(true);
        try {
          const icon = iconForDrag(dragImageRef.current);
          if (usesAppKit) {
            const onEnd = new Channel<boolean>();
            onEnd.onmessage = dropped => {
              dragDiagnostic(dropped ? "result dropped" : "result cancelled");
              finishFileDrag(dropped);
            };
            const didStart = await invoke<boolean>("start_staged_drag", { path: source.path, icon, expectedPress, onEnd });
            if (!didStart) finishFileDrag(false);
          } else {
            await startDrag({ item: [source.path], icon }, ({ result }) => {
              dragDiagnostic(`result ${result === "Dropped" ? "dropped" : "cancelled"}`);
              finishFileDrag(result === "Dropped");
            });
            watchRelease();
          }
        } catch (error) {
          if (finished) return;
          finishFileDrag(false);
          throw error;
        }
      } catch (error) {
        if (!started && (finished || !pointerHeldRef.current)) return;
        console.error("startDrag failed:", error);
        dragDiagnostic("error");
        if (mountedRef.current) toast.error("Couldn't drag screenshot", {
          description: error instanceof Error ? error.message : String(error),
        });
      } finally {
        // A prepared file survives an early release: the next press reuses it
        // instantly. Mouse-leave and unmount still release it.
        if (!started || finished) finish();
      }
    })();
  };

  const downloadImage = () => {
    if (download === "saving") return;
    onScreenshotAction?.();
    setDownload("saving");
    loadScreenshotActions()
      .then(({ downloadScreenshotToDownloads }) => downloadScreenshotToDownloads(path))
      .then(() => setDownload("saved"))
      .catch((err) => {
        setDownload("idle");
        console.error("download image failed:", err);
        toast.error("Couldn't download image", {
          description: err instanceof Error ? err.message : String(err),
          duration: 4000,
        });
      });
  };

  useEffect(() => {
    const button = dragButtonRef.current;
    const start = () => {
      if (isUploading || dragActiveRef.current) return;
      pointerHeldRef.current = true;
      suppressDragClickRef.current = true;
      beginDrag();
    };
    const end = () => {
      pressSource.current = null;
      pointerHeldRef.current = false;
      releaseDragPointer();
      abandonPendingDragRef.current?.();
    };
    const press = () => {
      openedPressRef.current = false;
      suppressDragClickRef.current = false;
      latchPress("appkit");
      if (cloudId && !isUploading) void prepareDrag().catch(() => {});
    };
    // WebKit may omit mouseenter while another application is active.
    const hover = () => {
      if (!cloudId || !visible || !cloudFileAvailable || dragReadiness === "ready") return;
      if (dragWarmTimerRef.current) clearTimeout(dragWarmTimerRef.current);
      dragWarmTimerRef.current = setTimeout(() => {
        if (button?.closest("[data-rail-hover]")) void prepareDrag().catch(() => {});
      }, 32);
    };
    button?.addEventListener("syncshot-image-hover", hover);
    button?.addEventListener("syncshot-image-press", press);
    button?.addEventListener("syncshot-image-click", openPressedImage);
    button?.addEventListener("syncshot-start-drag", start);
    button?.addEventListener("syncshot-end-drag", end);
    return () => {
      button?.removeEventListener("syncshot-image-hover", hover);
      button?.removeEventListener("syncshot-image-press", press);
      button?.removeEventListener("syncshot-image-click", openPressedImage);
      button?.removeEventListener("syncshot-start-drag", start);
      button?.removeEventListener("syncshot-end-drag", end);
    };
  });

  const slideOutAndRemove = () => {
    if (pinned || pinBusy || exitingRef.current) return;
    onScreenshotAction?.();
    exitingRef.current = true;
    setIsExiting(true);
    setTimeout(() => onRemove(path), 220);
  };

  const togglePin = async (button: HTMLButtonElement) => {
    const uid = useSyncStore.getState().uid;
    if (!uid || !pinId || pinBusy || exitingRef.current) return;
    onScreenshotAction?.();
    const list = button.closest("[data-thumb-scroll]");
    setPinBusy(true);
    try {
      const { setScreenshotPinned } = await loadScreenshotActions();
      if (useSyncStore.getState().uid !== uid) return;
      const saving = setScreenshotPinned(uid, pinId, !pinned);
      if (!pinned) list?.scrollTo({ left: 0 });
      await saving;
    } catch {
      toast.error("Couldn't update pin");
    } finally {
      setPinBusy(false);
    }
  };

  return (
    <div
      data-rail-thumbnail
      className={`relative h-full w-full overflow-visible transition-all duration-200 ease-in ${
        isExiting && !pinned ? "-translate-x-full opacity-0" : "translate-x-0 opacity-100"
      }`}
    >
      <button ref={dragButtonRef} data-rail-image type="button" aria-label="Open screenshot"
          style={cloudId && visible && !loadingThumbnail && !staged && !failed && !uploadingOriginal
            ? { filter: "blur(4px)" } : undefined}
          data-drag-disabled={dragDisabled || undefined}
          aria-busy={loadingThumbnail || (cloudId && dragReadiness === "loading") ? true : undefined}
          className={cn("relative block size-full overflow-hidden rounded-md focus-visible:outline-2 focus-visible:outline-white",
            dragDisabled ? "cursor-not-allowed" : "cursor-pointer")}
          onMouseEnter={() => {
            if (isUploading) return;
            if (dragReleaseTimerRef.current) clearTimeout(dragReleaseTimerRef.current);
            if (dragWarmTimerRef.current) clearTimeout(dragWarmTimerRef.current);
            dragWarmTimerRef.current = setTimeout(() => {
              void prepareDrag().catch(() => {});
            }, cloudFileAvailable ? 32 : 150);
          }}
          onMouseLeave={() => {
            if (dragWarmTimerRef.current) clearTimeout(dragWarmTimerRef.current);
            if (dragReleaseTimerRef.current) clearTimeout(dragReleaseTimerRef.current);
            if (warmDrag) return;
            dragReleaseTimerRef.current = setTimeout(() => {
              if (!dragActiveRef.current && !pointerHeldRef.current) {
                releaseDragPreparation(path);
                setStagedDrag(undefined);
              }
            }, 10_000);
          }}
          onPointerDown={(event) => {
            dragDiagnostic(`pointer-down button=${event.button} uploading=${isUploading} active=${dragActiveRef.current} prepared=${cloudId ? dragReadiness : "local"}`);
            if (event.button !== 0 || dragActiveRef.current) return;
            latchPress("pointer");
            openedPressRef.current = false;
            suppressDragClickRef.current = false;
            if (isUploading) return;
            pointerHeldRef.current = true;
            dragPointerRef.current = {
              id: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              target: event.currentTarget,
            };
            event.currentTarget.setPointerCapture?.(event.pointerId);
            if (dragWarmTimerRef.current) clearTimeout(dragWarmTimerRef.current);
            void prepareDrag().catch(() => {});
          }}
          onPointerMove={(event) => {
            const pointer = dragPointerRef.current;
            if (!pointer || pointer.id !== event.pointerId || !pointerHeldRef.current || dragActiveRef.current) return;
            if ((event.buttons & 1) === 0) {
              dragDiagnostic("move-without-button");
              pointerHeldRef.current = false;
              releaseDragPointer();
              return;
            }
            if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 5) return;
            event.preventDefault();
            suppressDragClickRef.current = true;
            beginDrag();
          }}
          onKeyDown={event => {
            if (event.key === "Enter" || event.key === " ") {
              openedPressRef.current = false;
              suppressDragClickRef.current = false;
            }
          }}
          onClick={openPressedImage}
      >
      {preview && (preview !== src || failed) && (!ready || failed) && (
        <img src={preview} alt="" aria-hidden="true" draggable={false}
          onLoad={event => paintLoadingPreview(event.currentTarget)}
          onError={() => setRejected(preview)}
          className="pointer-events-none absolute inset-0 size-full rounded-lg object-contain" />
      )}
      {loadingThumbnail && (
        <span className="pointer-events-none absolute inset-0 overflow-hidden rounded-lg bg-zinc-800"
          aria-label="Thumbnail loading" role="img">
          {visible && <span className="rail-shimmer absolute inset-0" aria-hidden="true" />}
        </span>
      )}
      {failed && !preview ? (
        // Terminal "unavailable" tile: no valid blob anywhere (orphaned/corrupted
        // doc, or a synced shot whose bytes never downloaded). Static, not
        // clickable-to-edit — but the delete + share buttons below stay usable so
        // the user can SEE it and remove it instead of staring at an endless
        // shimmer.
        <div
          className="relative flex h-full w-full flex-col items-center justify-center gap-1.5 rounded-md border border-border bg-card text-muted-foreground select-none"
        >
          <ImageOff className="size-6" aria-hidden="true" />
          <span className="text-[11px] font-medium">Unavailable</span>
        </div>
      ) : src && !failed ? (
        <img
          ref={dragImageRef}
          src={src}
          alt="Screenshot preview"
          // CORS mode must match how this src was (probe-)loaded. Three source
          // kinds, two modes:
          //   • blob:/data:  (own-capture thumbnail bytes) → NO crossOrigin. A
          //     blob URL is same-origin; this is the origin-independent path
          //     that renders in the release localhost webview.
          //   • https://     (remote Firebase token URL) → NO crossOrigin. The
          //     Storage bucket has no CORS config, so a cors request is rejected
          //     and a synced shot would fall to "?"; a plain no-cors <img> loads
          //     the token URL fine, like the public share link.
          //   • asset://     (local full-res fallback) → crossOrigin="anonymous".
          //     Tauri's asset protocol supplies CORS headers.
          crossOrigin={/^(blob:|data:|https?:\/\/)/i.test(src) ? undefined : "anonymous"}
          decoding="async"
          className={`relative block h-full w-full object-contain bg-white/10 select-none rounded-lg ${
            src.startsWith("data:") || ready ? "opacity-100" : "opacity-0"
          }`}
          // WebKit's HTML drag negotiation can consume the first gesture in
          // an inactive window and emits pointercancel during the handoff.
          // Track a small pointer movement ourselves, then start the OS drag.
          draggable={false}
          onLoad={event => {
            paintLoadingPreview(event.currentTarget);
            setReady(true);
            setFailed(false);
          }}
          onDragStart={(e) => {
            e.preventDefault();
          }}
          onError={() => {
            setReady(false);
            const cached = getCachedThumbUrl(path);
            if (src.startsWith("data:") && src !== rejected) {
              if (cached === src) dropThumb(path);
              setRejected(src);
              setSrc("");
              return;
            }
            if (cached && cached !== src && cached !== rejected) {
              setSrc(cached);
              setFailed(false);
              return;
            }
            const pending = remoteFallbackRef.current;
            if (pending) {
              setSrc("");
              void pending.then((url) => {
                if (url) {
                  setSrc(url);
                  setFailed(false);
                } else {
                  setFailed(true);
                }
              }, () => setFailed(true));
              return;
            }
            setFailed(true);
          }}

        />
      ) : null}
      {showDragCover && (
        <span aria-hidden="true" data-drag-readiness={dragReadiness}
          className="pointer-events-none absolute inset-0 overflow-hidden motion-safe:transition-transform motion-safe:duration-150 motion-safe:ease-out"
          style={{ transform: `translateY(-${percent}%)` }}>
          <canvas ref={loadingCanvas} width={24} height={19}
            className="block size-full bg-zinc-800 motion-safe:transition-transform motion-safe:duration-150 motion-safe:ease-out"
            style={{ transform: `translateY(${percent}%)` }} />
        </span>
      )}
      </button>

      {visible && uploadingOriginal && dragReadiness !== "failed" && (
        <span role="status"
          className="pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-neutral-950/85 px-2 py-1 text-xs text-white">
          Syncing original
        </span>
      )}
      {cloudId && visible && dragReadiness === "failed" && (
        <button type="button" onClick={() => { void prepareDrag(false, true).catch(() => {}); }}
          title={cloudFileAvailable ? "Retry downloading the original" : "If the original is still missing, reopen SyncShot on the phone to resume upload"}
          className="absolute bottom-2 left-1/2 z-10 -translate-x-1/2 cursor-pointer whitespace-nowrap rounded-full bg-neutral-950/85 px-2 py-1 text-xs text-white">
          Retry load
        </button>
      )}
      {dragPending || opening ? (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-md bg-neutral-950/50 text-white">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          <span className="sr-only">{opening ? "Opening screenshot" : "Starting drag"}</span>
        </div>
      ) : null}

      {isUploading && !path.startsWith("syncshot-import://capture-") ? (
        <div className="pointer-events-none absolute right-1.5 bottom-1.5 flex size-6 items-center justify-center rounded-full bg-neutral-900/80 text-white shadow-md z-10">
          <Loader2 className="size-3 animate-spin" aria-hidden="true" />
          <span className="sr-only">Uploading image</span>
        </div>
      ) : null}

      {/* Overscan warms thumbnails only. Mount action icons and accessibility
          controls as the tile enters the viewport. */}
      {visible && !readOnly && !isUploading && pinId ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            void togglePin(event.currentTarget);
          }}
          onPointerDown={(event) => event.stopPropagation()}
          disabled={pinBusy}
          aria-pressed={pinned}
          aria-label={pinned ? "Unpin screenshot" : "Pin screenshot"}
          title={pinned ? "Unpin screenshot" : "Pin screenshot"}
          className={`absolute top-1.5 left-1.5 z-10 flex size-6 items-center justify-center rounded-full bg-neutral-900/80 text-white shadow-md transition-opacity hover:bg-blue-600/90 focus-visible:opacity-100 disabled:cursor-wait ${pinned ? "opacity-100" : "opacity-0 rail-action"}`}
        >
          {pinned ? <PinOff className="size-3" aria-hidden="true" /> : <Pin className="size-3" aria-hidden="true" />}
        </button>
      ) : null}

      {visible && !readOnly && !isUploading && !pinned && !pinBusy ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            slideOutAndRemove();
          }}
          onPointerDown={(e) => e.stopPropagation()}
          aria-label="Delete"
          title="Delete"
          className={`absolute top-1.5 ${pinId ? "left-8" : "left-1.5"} size-6 rounded-full bg-neutral-900/80 hover:bg-red-600/90 text-white flex items-center justify-center shadow-md z-10 cursor-pointer opacity-0 rail-action focus-visible:opacity-100 transition-opacity`}
        >
          <Trash2 className="size-3" aria-hidden="true" />
        </button>
      ) : null}

      {visible && !isUploading ? (
        <CopyButton kind="image" autoCopied={autoCopied} path={path} onCopyStart={onCopyStart} />
      ) : null}
      {visible && !readOnly && !isUploading ? (
        <CopyButton kind="link" path={path} onCopyStart={onCopyStart} />
      ) : null}

      {visible && !isUploading ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            downloadImage();
          }}
          onPointerDown={(e) => e.stopPropagation()}
          disabled={download === "saving"}
          aria-label="Download image"
          title={download === "saved" ? "Saved to Downloads" : "Download image"}
          className={cn(
            "absolute bottom-1.5 right-1.5 flex h-6 items-center justify-center gap-1 rounded-full text-white shadow-md z-10 cursor-pointer disabled:cursor-wait focus-visible:opacity-100 transition-opacity",
            download === "idle" && "size-6 bg-neutral-900/80 hover:bg-emerald-600/90 opacity-0 rail-action",
            download === "saving" && "size-6 bg-neutral-900/80",
            download === "saved" && "bg-emerald-700 px-2",
          )}
        >
          {download === "saving" ? (
            <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          ) : download === "saved" ? (
            <><Check className="size-3" aria-hidden="true" /><span role="status" className="text-xs font-medium">Saved</span></>
          ) : (
            <Download className="size-3" aria-hidden="true" />
          )}
        </button>
      ) : null}
    </div>
  );
});
