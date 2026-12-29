import { MaterialSymbol } from "@/components/ui/material-symbol";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";
import fallbackDragIcon from "../../src-tauri/icons/32x32.png?inline";
import { startDrag } from "@crabnebula/tauri-plugin-drag";
import { Check, ChevronUp, Copy, Crop, Download, ImageOff, Link2, Loader2, Pin, PinOff, Settings, Trash2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useSyncStore } from "@/stores/syncStore";
import { dropThumb, getCachedThumbUrl, requestRemoteThumbUrl, requestThumbUrl } from "@/lib/thumbCache";
import { cloudScreenshotId, cloudScreenshotPath, isCloudScreenshotPath, isImportScreenshotPath } from "@/lib/sync/order";
import { computePreloadRange, computeWindowRange, shouldLoadMore, windowItemOffset, windowTotalWidth, type WindowRange } from "@/lib/railWindow";
import { TaskGate } from "@/lib/taskGate";
import type { ScreenshotDragSource } from "@/lib/sync/screenshots";
import type { ColumnView } from "@/App";

// Lazy: the clipboard list transitively pulls Firebase (~715KB) via
// lib/sync/clipboard — keep it out of the startup-critical column chunk and
// only fetch it the first time the user switches to the Text view.
const loadClipboardColumnList = () =>
  import("./ClipboardX/ClipboardColumnList").then((m) => ({ default: m.ClipboardColumnList }));
const ClipboardColumnList = lazy(loadClipboardColumnList);

interface ScreenshotThumbnailProps {
  revealPath?: string;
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
  /** Request the next newest-first source page once the rail reaches its end. */
  onLoadMore?: () => void;
  onScreenshotAction?: () => void;
  onDragStateChange?: (active: boolean) => void;
}

// Memoized: the parent (MainApp) re-renders on auth/license/poll churn; the
// column's props are stable (paths array identity only changes on a real
// add/remove/reorder, handlers are useCallbacks), so none of that churn
// reconciles the column subtree anymore.
export const ScreenshotThumbnail = memo(function ScreenshotThumbnail({
  paths,
  revealPath,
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
  onLoadMore,
  onDragStateChange,
  onScreenshotAction,
}: ScreenshotThumbnailProps) {
  const imageInputRef = useRef<HTMLInputElement>(null);
  const shelfRef = useRef<HTMLDivElement>(null);
  const scrollShots = useRef<((pixels: number) => void) | null>(null);

  useEffect(() => {
    const shelf = shelfRef.current;
    if (!shelf) return;
    // Route horizontal gestures to the active row, even over the header
    // or a button in an inactive WebView. Shift+wheel supports a mouse.
    const scroll = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || event.defaultPrevented) return;
      const list = shelf.querySelector<HTMLElement>("[data-thumb-scroll]:not(.hidden)");
      if (!list || list.scrollWidth <= list.clientWidth) return;
      // WebKit can take over momentum scrolling after the first event.
      // Do not apply a non-cancelable native scroll twice.
      if (!event.cancelable && list.contains(event.target as Node)) return;
      const dx = event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX;
      if (!dx) return;
      event.preventDefault();
      if (!event.shiftKey && Math.abs(dx) < Math.abs(event.deltaY)) return;
      const step = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? list.clientWidth : 1;
      scrollShots.current?.(dx * step);
    };
    shelf.addEventListener("wheel", scroll, { passive: false });
    return () => shelf.removeEventListener("wheel", scroll);
  }, []);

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
            revealed={!isCollapsed && columnView === "screenshots"}
            onEdit={onEdit}
            onRemove={onRemove}
            isReadOnly={isReadOnly}
            onActivity={onActivity}
            onLoadMore={onLoadMore}
            onDragStateChange={onDragStateChange}
            onScreenshotAction={onScreenshotAction}
            scrollByRef={scrollShots}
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
const OVERSCAN = 1;
const ITEM_WIDTH = 190;
const DRAG_LOOKAHEAD = 3;
const SHELF_WIDTH = 1024;
const dragWarmGate = new TaskGate(2);
const dragSeekGate = new TaskGate(3);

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
  onDragStateChange?: (active: boolean) => void;
  scrollByRef: React.RefObject<((pixels: number) => void) | null>;
}

function VirtualThumbList({ paths: sourcePaths, revealPath, revealed, onEdit, onRemove, isReadOnly, onActivity, onLoadMore, onDragStateChange, onScreenshotAction, scrollByRef }: VirtualThumbListProps) {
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
  const lastRevealed = useRef<string | undefined>(undefined);
  const pendingReveal = useRef<{ path: string; index: number } | null>(null);
  const preloadSignatureRef = useRef("");
  const committedLeft = useRef(0);
  const wantedLeft = useRef<number | null>(null);
  const historyStarted = useRef<number | null>(null);
  const [layout, setLayout] = useState(() => layoutAt(0, SHELF_WIDTH - 24, paths.length));
  const [preparing, setPreparing] = useState<RailLayout | null>(null);
  const [readyPaths, setReadyPaths] = useState<ReadonlySet<string>>(() => new Set());
  const reportReady = useCallback((path: string, ready: boolean) => {
    setReadyPaths(previous => {
      if (previous.has(path) === ready) return previous;
      const next = new Set(previous);
      if (ready) next.add(path);
      else next.delete(path);
      return next;
    });
  }, []);

  const revealIndex = useMemo(
    () => revealPath ? paths.indexOf(revealPath) : -1,
    [paths, revealPath],
  );
  const requestPosition = useCallback((requested: number, reveal = false) => {
    const el = scrollRef.current;
    if (!el) return;
    const viewport = Math.max(1, (el.clientWidth || SHELF_WIDTH) - 24);
    const left = Math.min(Math.max(0, requested), Math.max(0, windowTotalWidth(paths.length, ITEM_WIDTH, LIST_GAP) - viewport));
    const next = layoutAt(left, viewport, paths.length);
    if (revealed && shouldLoadMore(left, viewport, windowTotalWidth(paths.length, ITEM_WIDTH, LIST_GAP), ITEM_WIDTH + LIST_GAP)) {
      onLoadMore?.();
    }
    // Keep the current cards interactive during a cold seek. A wheel gesture
    // enters the new range only after its pixels and drag sources are ready.
    if (!reveal && left !== committedLeft.current && paths.slice(next.visibleStart, next.visibleEnd)
      .some(path => isCloudScreenshotPath(path) && !readyPaths.has(path))) {
      historyStarted.current ??= performance.now();
      wantedLeft.current = left;
      setPreparing(previous => previous?.visibleStart === next.visibleStart && previous.visibleEnd === next.visibleEnd ? previous : next);
      return;
    }
    if (historyStarted.current !== null) {
      if (!reveal && left !== committedLeft.current) {
        dragDiagnostic(`history-ready ms=${Math.round(performance.now() - historyStarted.current)}`);
      }
      historyStarted.current = null;
    }
    wantedLeft.current = null;
    setPreparing(null);
    committedLeft.current = left;
    if (Math.abs(el.scrollLeft - left) > 0.5 && el.clientWidth > 0) el.scrollLeft = left;
    setLayout((prev) =>
      prev.start === next.start && prev.end === next.end &&
      prev.visibleStart === next.visibleStart && prev.visibleEnd === next.visibleEnd ? prev : next,
    );
  }, [onLoadMore, paths, readyPaths, revealed]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (revealPath && revealPath !== lastRevealed.current && revealIndex >= 0) {
      pendingReveal.current = { path: revealPath, index: revealIndex };
    }
    const sync = () => {
      const pending = pendingReveal.current;
      if (revealed && el.clientWidth && pending && pending.path === revealPath) {
        const right = windowItemOffset(pending.index, ITEM_WIDTH, LIST_GAP) + ITEM_WIDTH;
        lastRevealed.current = pending.path;
        pendingReveal.current = null;
        requestPosition(right - Math.max(1, el.clientWidth - 24), true);
      } else {
        requestPosition(wantedLeft.current ?? (revealed ? el.scrollLeft : committedLeft.current));
      }
    };
    sync();
    scrollByRef.current = pixels => requestPosition((wantedLeft.current ?? el.scrollLeft) + pixels);
    const onResize = () => sync();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      scrollByRef.current = null;
    };
  }, [requestPosition, revealIndex, revealPath, revealed, scrollByRef]);

  // Cloud bytes follow the virtual window, not the Firestore page. The actual
  // visible paths are primed first; mounted overscan paths become a small next-
  // scroll buffer. Dynamic import keeps Firebase off the first-paint chunk.
  useEffect(() => {
    if (!revealed || layout.visibleEnd <= layout.visibleStart) return;
    const viewport = preparing ?? layout;
    const visiblePaths = paths.slice(viewport.visibleStart, viewport.visibleEnd);
    const preloadRange = computePreloadRange(
      viewport.visibleStart,
      viewport.visibleEnd,
      paths.length,
    );
    const bufferedPaths = paths.slice(preloadRange.start, preloadRange.end);
    const signature = `${visiblePaths.join("\n")}\0${bufferedPaths.join("\n")}`;
    if (preloadSignatureRef.current === signature) return;
    preloadSignatureRef.current = signature;
    void import("@/lib/sync/screenshots").then(({ preloadScreenshotPaths }) => {
      preloadScreenshotPaths(visiblePaths, bufferedPaths);
    }).catch(() => {});
  }, [layout, paths, preparing, revealed]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el || !revealed) return;
    onActivity?.();
    if (Math.abs(el.scrollLeft - committedLeft.current) <= 0.5) return;
    const target = el.scrollLeft;
    // Keyboard focus and native scroll events can bypass the wheel handler.
    el.scrollLeft = committedLeft.current;
    requestPosition(target);
  };

  const indices = new Set<number>();
  for (const range of preparing ? [layout, preparing] : [layout]) {
    for (let index = Math.max(0, range.start - DRAG_LOOKAHEAD);
      index < Math.min(paths.length, range.end + DRAG_LOOKAHEAD); index++) {
      indices.add(index);
    }
  }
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
      {revealed && preparing && (
        <span role="status" className="pointer-events-none absolute bottom-1 right-3 z-10 rounded bg-black/80 px-2 py-0.5 text-xs text-white/80">
          Loading screenshot history…
        </span>
      )}
      <div
        ref={scrollRef}
        data-thumb-scroll
        onScroll={handleScroll}
        className={`flex-1 min-h-0 min-w-0 overflow-x-auto overflow-y-hidden pb-3 px-3 overscroll-x-contain [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none] ${
          revealed ? "block" : "hidden"
        }`}
      >
        <div className="relative h-full mx-auto" style={{ width: windowTotalWidth(paths.length, ITEM_WIDTH, LIST_GAP) }}>
          {[...indices].sort((a, b) => a - b).map(index => {
            const path = paths[index];
            const visible = index >= layout.visibleStart && index < layout.visibleEnd;
            const requested = !!preparing && index >= preparing.visibleStart && index < preparing.visibleEnd;
            return (
              <div
                key={stagingById.get(cloudScreenshotId(path) ?? "") ?? path}
                className="absolute inset-y-0"
                style={{ left: windowItemOffset(index, ITEM_WIDTH, LIST_GAP), width: ITEM_WIDTH }}
              >
                <ThumbnailItem
                  path={path}
                  warmDrag={visible || requested}
                  warmHistory={visible || requested || (revealed && !preparing)}
                  seeking={requested && !visible}
                  onPrepared={reportReady}
                  onEdit={onEdit}
                  onRemove={onRemove}
                  readOnly={isReadOnly(path)}
                  onDragStateChange={onDragStateChange}
                  onScreenshotAction={onScreenshotAction}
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
  warmDrag?: boolean;
  warmHistory?: boolean;
  seeking?: boolean;
  onPrepared?: (path: string, ready: boolean) => void;
  path: string;
  onEdit: (path: string) => void | Promise<void>;
  onRemove: (path: string) => void;
  readOnly: boolean;
  onScreenshotAction?: () => void;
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
  return Promise.race([
    p.catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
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

export const ThumbnailItem = memo(function ThumbnailItem({ path, warmDrag = false, warmHistory = false, seeking = false, onPrepared, onEdit, onRemove, readOnly, onDragStateChange, onScreenshotAction }: ThumbnailItemProps) {
  const isUploading = isImportScreenshotPath(path);
  const cloudId = cloudScreenshotId(path);
  const pinId = useSyncStore((state) => cloudId ?? state.localCaptureDocIds[path]);
  const pinned = useSyncStore((state) => !!pinId && state.screenshots.some((item) => item.id === pinId && item.pinned));
  const cloudHasOriginal = useSyncStore(state => !!cloudId && state.screenshots
    .some(item => item.id === cloudId && path === cloudScreenshotPath(item.id, item.sha256) &&
      item.status === "full" && !!item.fullPath));
  const [pinBusy, setPinBusy] = useState(false);
  // New Mac/Android uploads persist a tokenized thumbnail URL in Firestore.
  // Select only this primitive so unrelated realtime snapshots do not rerender
  // the tile. Rendering it immediately removes Firebase metadata + native IPC
  // from the visible path; native RAM preloading races in parallel as backup.
  const directRemoteSrc = useSyncStore((state) => {
    if (!cloudId) return "";
    const item = state.screenshots.find((candidate) => candidate.id === cloudId);
    const url = item?.thumbUrl ?? "";
    if (!url || !item?.sha256 || url.includes("syncshotVersion=")) return url;
    return `${url}${url.includes("?") ? "&" : "?"}syncshotVersion=${encodeURIComponent(item.sha256)}`;
  });
  const inlineSrc = useSyncStore((state) => {
    if (!cloudId) return "";
    const item = state.screenshots.find((shot) => shot.id === cloudId);
    return item && path === cloudScreenshotPath(item.id, item.sha256) ? item.preview ?? "" : "";
  });
  const [rejected, setRejected] = useState("");
  // Cache-first: a tile whose thumbnail blob URL is already in the module
  // cache commits it in its INITIAL state — remounting (scroll-back, or a
  // future column remount) paints with zero IPC, zero effects-first flash.
  const [src, setSrc] = useState<string>(() => getCachedThumbUrl(path) || inlineSrc || (onPrepared ? "" : directRemoteSrc));
  // URL availability is not pixel availability. Keep the shimmer visible until
  // WebKit actually decodes and paints the image (onLoad), including direct
  // Firebase URLs restored from Firestore.
  const [ready, setReady] = useState(false);
  // Terminal "unavailable" state: every source (thumb, local, remote) was tried
  // and none rendered. Shows a static placeholder (still deletable) instead of
  // looping back to the shimmer.
  const [failed, setFailed] = useState(false);
  const [isExiting, setIsExiting] = useState(false);
  const [isSharing, setIsSharing] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  const [isDownloading, setIsDownloading] = useState(false);
  const copyFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const exitingRef = useRef(false);
  useEffect(() => {
    if (!pinned) return;
    exitingRef.current = false;
    setIsExiting(false);
  }, [pinned]);
  const readyRef = useRef(false);
  const dragImageRef = useRef<HTMLImageElement>(null);
  const remoteFallbackRef = useRef<Promise<string | null> | null>(null);
  const dragPreparationRef = useRef<{
    path: string;
    source: Promise<ScreenshotDragSource>;
    cancel?: () => void;
    prioritize?: () => void;
  } | null>(null);
  const [preparedPath, setPreparedPath] = useState("");
  const dragWarmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragActiveRef = useRef(false);
  // Ends a drag that is still waiting for its file when the button is released,
  // so the very next press starts a new drag instead of being ignored.
  const abandonPendingDragRef = useRef<(() => void) | null>(null);
  // Shown only when a drag waits for a cold cloud download, so the user keeps
  // holding the button instead of letting go before the OS drag can start.
  const [dragPending, setDragPending] = useState(false);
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
      pending.cancel?.();
      void pending.source.then(async (source) => {
        const { releaseScreenshotDragSource } = await import("@/lib/sync/screenshots");
        await releaseScreenshotDragSource(source);
      }).catch(() => {});
    }
  }, []);

  const prepareDrag = useCallback((priority?: "visible" | "nearby" | "seek") => {
    const previous = dragPreparationRef.current;
    if (previous?.path === path) {
      if (priority !== "nearby") previous.prioritize?.();
      return previous.source;
    }
    if (previous) releaseDragPreparation();
    const load = () => import("@/lib/sync/screenshots").then(({ prepareScreenshotDragSource }) => prepareScreenshotDragSource(path));
    // A real scroll can prepare its destination while the previous viewport's
    // bounded warm-up finishes. Speculation cannot consume the seek slots.
    const gate = priority === "seek" ? dragSeekGate : dragWarmGate;
    const task = priority && gate.schedule(load, priority !== "nearby");
    const source = task ? task.promise.then(result => {
      if (!result) throw new Error("Drag preparation cancelled");
      return result;
    }) : load();
    const preparing = {
      path, source,
      cancel: task ? task.cancel : undefined,
      prioritize: task ? task.prioritize : undefined,
    };
    dragPreparationRef.current = preparing;
    void source.catch(() => {
      if (dragPreparationRef.current === preparing) dragPreparationRef.current = null;
    });
    return source;
  }, [path, releaseDragPreparation]);

  // A tile can survive when a different version takes over the same slot.
  // Pending gestures and cached files belong to the old version.
  useLayoutEffect(() => () => {
    abandonPendingDragRef.current?.();
    releaseDragPreparation(path);
  }, [path, releaseDragPreparation]);

  // A bounded rolling set of mounted tiles owns file links independently of
  // drags. Give the requested viewport priority over the speculative strip.
  useEffect(() => {
    const warmCloud = warmHistory && cloudHasOriginal;
    if (isUploading || (cloudId ? !warmCloud : !warmDrag)) return;
    let current = true;
    const delay = seeking ? 120 : warmDrag ? 0 : 180;
    const timer = setTimeout(() => {
      const pending = prepareDrag(warmCloud ? (seeking ? "seek" : warmDrag ? "visible" : "nearby") : undefined);
      const admit = () => { if (current && warmCloud) setPreparedPath(path); };
      // Leave a failed download accessible for open/share/retry once its
      // preview settles. It must not strand the rest of the scroll range.
      void pending.then(admit, admit);
    }, delay);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [warmDrag, warmHistory, seeking, isUploading, cloudId, cloudHasOriginal, path, prepareDrag]);

  useLayoutEffect(() => () => onPrepared?.(path, false), [onPrepared, path]);
  useLayoutEffect(() => {
    onPrepared?.(path, (ready || failed) && (!cloudHasOriginal || preparedPath === path));
  }, [onPrepared, path, ready, failed, cloudHasOriginal, preparedPath]);

  useEffect(() => {
    mountedRef.current = true;
    const onPointerUp = (event: PointerEvent) => {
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
      const { findDocForCachePath, storageDownloadUrl } = await import("@/lib/sync/screenshots");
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
    const preview = inlineSrc || cached;
    const usable = cached?.startsWith("blob:") ? cached : preview;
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
          setSrc(onPrepared ? "" : directRemoteSrc);
          setReady(false);
          readyRef.current = false;
          setFailed(false);
          request = requestRemoteThumbUrl(path, directRemoteSrc);
          remoteFallbackRef.current = request.promise;
          try {
            const url = await request.promise;
            if (cancelled) return;
            remoteFallbackRef.current = null;
            if (!readyRef.current) {
              setSrc(url || directRemoteSrc);
              setReady(false);
              setFailed(false);
            }
          } catch {
            if (!cancelled) {
              remoteFallbackRef.current = null;
              if (onPrepared) setSrc(directRemoteSrc);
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
          setFailed(true);
          return;
        }
        request = requestRemoteThumbUrl(path, remote);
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
        request?.release();
      };
    }

    const request = requestThumbUrl(path);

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
      request.release();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [directRemoteSrc, inlineSrc, onPrepared, path, rejected]);

  const beginDrag = () => {
    if (dragActiveRef.current) return;
    const dragStartedAt = performance.now();
    const usesAppKit = navigator.platform.startsWith("Mac");
    dragDiagnostic(`begin prepared=${dragPreparationRef.current ? "pending" : "none"}`);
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
        // Warm originals can start immediately. For a cold image, keep the
        // hold cancellable while the original is prepared off the UI thread.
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
        const retained = warmHistory && cloudHasOriginal && prepared.temporary;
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
            void import("@/lib/sync/screenshots").then(({ releaseScreenshotDragSource }) =>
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

  // Copy a PUBLIC shareable link for this image. Firebase/upload code is pulled
  // in lazily here (keeps it off the launch critical path) and only on tap, so
  // the column never uploads eagerly. Reuses the sync engine's auth/device and
  // the publisher's dedup+upload path — no Firebase re-init or duplicate upload.
  const copyShareLink = async () => {
    if (isSharing) return;
    onScreenshotAction?.();
    const uid = useSyncStore.getState().uid;
    if (!uid) {
      toast.error("Pair a device first to share links", { duration: 4000 });
      return;
    }
    setIsSharing(true);
    try {
      const [{ shareScreenshotLink }, { getDevice }] = await Promise.all([
        import("@/lib/sync/screenshots"),
        import("@/lib/sync/engine"),
      ]);
      const device = getDevice();
      if (!device) {
        toast.error("Pair a device first to share links", { duration: 4000 });
        return;
      }
      const url = await shareScreenshotLink(uid, device, path);
      const { setLocalClipboard } = await import("@/lib/sync/clipboard");
      await setLocalClipboard(url);
      toast.success("Link copied", { description: url, duration: 2500 });
    } catch (err) {
      console.error("share link failed:", err);
      toast.error("Couldn't create share link", {
        description: err instanceof Error ? err.message : "Upload failed — check your connection",
        duration: 5000,
      });
    } finally {
      setIsSharing(false);
    }
  };

  useEffect(() => {
    return () => {
      if (copyFeedbackTimerRef.current) clearTimeout(copyFeedbackTimerRef.current);
    };
  }, []);

  const copyImage = async () => {
    if (copyStatus === "copying") return;
    onScreenshotAction?.();
    setCopyStatus("copying");
    clearTimeout(copyFeedbackTimerRef.current ?? undefined);
    let copied = false;
    try {
      const { copyScreenshotToClipboard } = await import("@/lib/sync/screenshots");
      copied = await copyScreenshotToClipboard(path);
    } catch (error) {
      console.error("copy image failed:", error);
    }
    if (!mountedRef.current) return;
    setCopyStatus(copied ? "copied" : "failed");
    copyFeedbackTimerRef.current = setTimeout(() => setCopyStatus("idle"), 1500);
  };

  const downloadImage = () => {
    if (isDownloading) return;
    onScreenshotAction?.();
    setIsDownloading(true);
    import("@/lib/sync/screenshots")
      .then(({ downloadScreenshotToDownloads }) => downloadScreenshotToDownloads(path))
      .then((savedPath) => {
        const filename = savedPath.split(/[\\/]/).pop() || "image";
        toast.success("Saved to Downloads", { description: filename, duration: 2200 });
      })
      .catch((err) => {
        console.error("download image failed:", err);
        toast.error("Couldn't download image", {
          description: err instanceof Error ? err.message : String(err),
          duration: 4000,
        });
      })
      .finally(() => setIsDownloading(false));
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
      pointerHeldRef.current = false;
      releaseDragPointer();
      abandonPendingDragRef.current?.();
    };
    const press = () => {
      openedPressRef.current = false;
      suppressDragClickRef.current = false;
    };
    button?.addEventListener("syncshot-image-press", press);
    button?.addEventListener("syncshot-image-click", openPressedImage);
    button?.addEventListener("syncshot-start-drag", start);
    button?.addEventListener("syncshot-end-drag", end);
    return () => {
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
      const { setScreenshotPinned } = await import("@/lib/sync/screenshots");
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

  const copyFeedback = copyStatus === "copied" ? "Copied" : copyStatus === "failed" ? "Copy failed" : "";
  return (
    <div
      data-rail-thumbnail
      style={onPrepared && cloudId && !ready && !failed && !src.startsWith("data:") ? { visibility: "hidden" } : undefined}
      className={`relative h-full w-full overflow-visible transition-all duration-200 ease-in ${
        isExiting && !pinned ? "-translate-x-full opacity-0" : "translate-x-0 opacity-100"
      }`}
    >
      <button ref={dragButtonRef} data-rail-image type="button" aria-label="Open screenshot" className="relative block size-full cursor-pointer rounded-md focus-visible:outline-2 focus-visible:outline-white"
          onMouseEnter={() => {
            if (isUploading) return;
            if (dragReleaseTimerRef.current) clearTimeout(dragReleaseTimerRef.current);
            dragWarmTimerRef.current = setTimeout(() => {
              void prepareDrag().catch(() => {});
            }, 150);
          }}
          onMouseLeave={() => {
            if (dragWarmTimerRef.current) clearTimeout(dragWarmTimerRef.current);
            if (warmHistory && cloudHasOriginal) return;
            if (dragReleaseTimerRef.current) clearTimeout(dragReleaseTimerRef.current);
            dragReleaseTimerRef.current = setTimeout(() => {
              if (!dragActiveRef.current && !pointerHeldRef.current) releaseDragPreparation();
            }, 10_000);
          }}
          onPointerDown={(event) => {
            dragDiagnostic(`pointer-down button=${event.button} uploading=${isUploading} active=${dragActiveRef.current} prepared=${dragPreparationRef.current ? "yes" : "no"}`);
            if (event.button !== 0 || dragActiveRef.current) return;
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
      {/* Skeleton keeps the slot's fixed size and animates while the thumbnail
          decodes, so fast scrolling shows a shimmer instead of blank gaps.
          Hidden once the image is ready OR the tile reached its terminal
          "unavailable" state — it never loops back to the shimmer. */}
      <div
        aria-hidden="true"
        className={`absolute inset-0 rounded-md bs-thumb-shimmer transition-opacity duration-200 ${
          ready || failed ? "opacity-0 bs-thumb-shimmer-done" : "opacity-100"
        }`}
      />
      {failed ? (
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
      ) : src ? (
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
          onLoad={() => {
            readyRef.current = true;
            setReady(true);
            setFailed(false);
          }}
          onDragStart={(e) => {
            e.preventDefault();
          }}
          onError={() => {
            readyRef.current = false;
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
      </button>

      {dragPending || opening ? (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-md bg-neutral-950/50 text-white">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          <span className="sr-only">{opening ? "Opening screenshot" : "Preparing drag"}</span>
        </div>
      ) : null}

      {isUploading && !path.startsWith("syncshot-import://capture-") ? (
        <div className="pointer-events-none absolute right-1.5 bottom-1.5 flex size-6 items-center justify-center rounded-full bg-neutral-900/80 text-white shadow-md z-10">
          <Loader2 className="size-3 animate-spin" aria-hidden="true" />
          <span className="sr-only">Uploading image</span>
        </div>
      ) : null}

      {/* Tile actions are hover/focus-gated and use a SOLID scrim, not
          backdrop-blur: four always-composited blur layers per tile on a
          transparent NSWindow is pure WindowServer tax. */}
      {!readOnly && !isUploading && pinId ? (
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

      {!readOnly && !isUploading && !pinned && !pinBusy ? (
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

      {!isUploading ? (
        <>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              void copyImage();
            }}
            onPointerDown={(event) => event.stopPropagation()}
            aria-label="Copy image"
            aria-disabled={copyStatus === "copying"}
            title={copyFeedback || (copyStatus === "copying" ? "Copying image" : "Copy image")}
            className={cn(
              "absolute top-1.5 right-1.5 z-10 flex h-6 cursor-pointer items-center justify-center gap-1 rounded-full text-white shadow-md transition-opacity focus-visible:opacity-100",
              copyStatus === "idle" && "rail-action size-6 bg-neutral-900/80 opacity-0 hover:bg-blue-600/90",
              copyStatus === "copying" && "size-6 cursor-wait bg-neutral-900/80",
              copyStatus === "copied" && "bg-blue-700 px-2",
              copyStatus === "failed" && "bg-red-800 px-2",
            )}
          >
            {copyStatus === "copying" ? <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" /> :
             copyStatus === "copied" ? <Check className="size-3" aria-hidden="true" /> :
             <Copy className="size-3" aria-hidden="true" />}
            {copyFeedback && <span className="whitespace-nowrap text-xs font-medium" aria-hidden="true">{copyFeedback}</span>}
          </button>
          <span className="sr-only" role="status">{copyFeedback}</span>
        </>
      ) : null}

      {!readOnly && !isUploading ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            copyShareLink();
          }}
          onPointerDown={(e) => e.stopPropagation()}
          disabled={isSharing}
          aria-label="Copy share link"
          title="Copy share link"
          className="absolute bottom-1.5 left-1.5 size-6 rounded-full bg-neutral-900/80 hover:bg-blue-600/90 text-white flex items-center justify-center shadow-md z-10 cursor-pointer disabled:cursor-wait opacity-0 rail-action focus-visible:opacity-100 transition-opacity"
        >
          {isSharing ? (
            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
          ) : (
            <Link2 className="size-3" aria-hidden="true" />
          )}
        </button>
      ) : null}

      {!isUploading ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            downloadImage();
          }}
          onPointerDown={(e) => e.stopPropagation()}
          disabled={isDownloading}
          aria-label="Download image"
          title="Download image"
          className="absolute bottom-1.5 right-1.5 size-6 rounded-full bg-neutral-900/80 hover:bg-emerald-600/90 text-white flex items-center justify-center shadow-md z-10 cursor-pointer disabled:cursor-wait opacity-0 rail-action focus-visible:opacity-100 transition-opacity"
        >
          {isDownloading ? (
            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
          ) : (
            <Download className="size-3" aria-hidden="true" />
          )}
        </button>
      ) : null}
    </div>
  );
});
