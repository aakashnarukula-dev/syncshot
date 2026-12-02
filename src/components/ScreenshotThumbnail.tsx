import { MaterialSymbol } from "@/components/ui/material-symbol";
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";
import { animate } from "motion/react";
import fallbackDragIcon from "../../src-tauri/icons/32x32.png?inline";
import { startDrag } from "@crabnebula/tauri-plugin-drag";
import { Check, Copy, Download, ImageOff, Link2, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useSyncStore } from "@/stores/syncStore";
import { getCachedThumbUrl, requestRemoteThumbUrl, requestThumbUrl } from "@/lib/thumbCache";
import { cloudScreenshotId, isCloudScreenshotPath, isImportScreenshotPath } from "@/lib/sync/order";
import { computePreloadRange, computeWindowRange, RAIL_THUMB_BUFFER, shouldLoadMore, windowItemTop, windowTotalHeight, type WindowRange } from "@/lib/railWindow";
import type { ScreenshotDragSource } from "@/lib/sync/screenshots";
import type { ColumnView } from "@/App";

// Lazy: the clipboard list transitively pulls Firebase (~715KB) via
// lib/sync/clipboard — keep it out of the startup-critical column chunk and
// only fetch it the first time the user switches to the Text view.
const loadClipboardColumnList = () =>
  import("./ClipboardX/ClipboardColumnList").then((m) => ({ default: m.ClipboardColumnList }));
const ClipboardColumnList = lazy(loadClipboardColumnList);

// The whole panel moves around its left-center anchor. The pill stays fixed.
const RAIL_CLOSED_TRANSFORM = "translateX(-16%) scaleX(0.55) scaleY(0.82)";
const RAIL_OPEN_TRANSFORM = "translateX(0%) scaleX(1) scaleY(1)";
const RAIL_ANIMATION_MS = 180;

function animateRailGlass(expanded: boolean, duration: number) {
  if ("__TAURI_INTERNALS__" in window) {
    void invoke("set_rail_glass", { expanded, duration }).catch(console.error);
  }
}

interface ScreenshotThumbnailProps {
  paths: string[];
  isCollapsed: boolean;
  /** Bumped after the window is shown so the open animation replays while visible. */
  openSignal?: number;
  /** Bumped when the parent idle timer requests the normal animated collapse. */
  autoCollapseSignal?: number;
  confirmIdleCollapse?: () => Promise<boolean>;
  columnView: ColumnView;
  onColumnViewChange: (view: ColumnView) => void;
  onAddImage: (file: File) => void;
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
  onDragStateChange?: (active: boolean) => void;
}

// Memoized: the parent (MainApp) re-renders on auth/license/poll churn; the
// column's props are stable (paths array identity only changes on a real
// add/remove/reorder, handlers are useCallbacks), so none of that churn
// reconciles the column subtree anymore.
export const ScreenshotThumbnail = memo(function ScreenshotThumbnail({
  paths,
  isCollapsed,
  openSignal = 0,
  autoCollapseSignal = 0,
  confirmIdleCollapse,
  columnView,
  onColumnViewChange,
  onAddImage,
  receivingDrop = false,
  onEdit,
  onRemove,
  onToggleCollapsed,
  isReadOnly = () => false,
  onActivity,
  onLoadMore,
  onDragStateChange,
}: ScreenshotThumbnailProps) {
  // Fetch the (Firebase-heavy) clipboard chunk only after the first switch to
  // the Text view, then keep it mounted so toggling back and forth is instant.
  const [clipboardLoaded, setClipboardLoaded] = useState(false);
  const imageInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (columnView === "clipboard") setClipboardLoaded(true);
  }, [columnView]);

  // Warm the Text-view chunk during idle once the rail is up, so the FIRST
  // toggle doesn't parse 715KB of Firebase on the main thread mid-click. This
  // only fetches+parses the module (browser-cached after that); nothing mounts
  // until the user actually switches views.
  useEffect(() => {
    const warm = () => {
      loadClipboardColumnList().catch(() => {});
    };
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(warm, { timeout: 5000 });
      return () => w.cancelIdleCallback?.(id);
    }
    const t = setTimeout(warm, 2000);
    return () => clearTimeout(t);
  }, []);

  const colRef = useRef<HTMLDivElement>(null);
  const animRef = useRef<ReturnType<typeof animate> | null>(null);
  const collapsePendingRef = useRef<"manual" | "automatic" | null>(null);
  const collapseGenerationRef = useRef(0);
  const collapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevOpenRef = useRef(openSignal);
  const prevAutoCollapseRef = useRef(autoCollapseSignal);

  const cancelCollapse = useCallback(() => {
    collapseGenerationRef.current++;
    collapsePendingRef.current = null;
    if (collapseTimerRef.current) clearTimeout(collapseTimerRef.current);
    collapseTimerRef.current = null;
  }, []);

  useLayoutEffect(() => {
    if (!isCollapsed) return;
    cancelCollapse();
    animRef.current?.stop();
    animRef.current = null;
    if (colRef.current && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      // Hide the panel until the expanded native frame is ready to animate.
      colRef.current.style.opacity = "0";
    }
  }, [isCollapsed, cancelCollapse]);

  useLayoutEffect(() => () => {
    cancelCollapse();
    animRef.current?.stop();
  }, [cancelCollapse]);

  // Play the open animation only once the window is actually visible (the parent
  // bumps openSignal after showing it). Skips the initial mount, which happens
  // while the window is still hidden — that's what made open look instant/flashy.
  // The window geometry is already correct (parent resized it transparent,
  // pre-reveal) so only the GPU transform/opacity animates — no resize flicker.
  useLayoutEffect(() => {
    if (prevOpenRef.current === openSignal || isCollapsed) return;
    prevOpenRef.current = openSignal;
    cancelCollapse();
    const el = colRef.current;
    if (!el) return;
    animRef.current?.stop();
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      animateRailGlass(true, 0);
      el.style.removeProperty("opacity");
      el.style.removeProperty("transform");
      return;
    }
    animateRailGlass(true, RAIL_ANIMATION_MS / 1000);
    animRef.current = animate(el, {
      opacity: [0, 1],
      transform: [RAIL_CLOSED_TRANSFORM, RAIL_OPEN_TRANSFORM],
    }, {
      duration: RAIL_ANIMATION_MS / 1000,
      ease: [0.16, 1, 0.3, 1], // ease-out genie unfurl
    });
  }, [isCollapsed, openSignal, cancelCollapse]);

  const triggerCollapse = useCallback((automatic = false) => {
    if (isCollapsed) return;
    if (collapsePendingRef.current) {
      if (!automatic) collapsePendingRef.current = "manual";
      return;
    }
    collapsePendingRef.current = automatic ? "automatic" : "manual";
    const generation = ++collapseGenerationRef.current;
    let finishing = false;
    const complete = async () => {
      if (finishing || generation !== collapseGenerationRef.current) return;
      finishing = true;
      if (collapseTimerRef.current) clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
      if (collapsePendingRef.current === "automatic" && confirmIdleCollapse) {
        const stillIdle = await confirmIdleCollapse();
        if (generation !== collapseGenerationRef.current) return;
        if (!stillIdle && collapsePendingRef.current === "automatic") {
          collapsePendingRef.current = null;
          return;
        }
      }
      collapsePendingRef.current = null;
      onToggleCollapsed();
    };
    const el = colRef.current;
    if (!el || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      animateRailGlass(false, 0);
      void complete();
      return;
    }
    animRef.current?.stop();
    animateRailGlass(false, RAIL_ANIMATION_MS / 1000);
    const anim = animate(el, { opacity: 0, transform: RAIL_CLOSED_TRANSFORM }, {
      duration: RAIL_ANIMATION_MS / 1000,
      ease: [0.7, 0, 0.84, 0], // time reversal of the opening curve
    });
    animRef.current = anim;
    // If WebKit interrupts or suspends the animation, keep the window open for
    // the motion's duration and then finish through the timer.
    collapseTimerRef.current = setTimeout(complete, RAIL_ANIMATION_MS + 100);
    void anim.finished.then(complete, () => {});
  }, [isCollapsed, onToggleCollapsed, confirmIdleCollapse]);

  const handlePillPress = useCallback(() => {
    if (isCollapsed) onToggleCollapsed();
    else triggerCollapse();
  }, [isCollapsed, onToggleCollapsed, triggerCollapse]);

  useEffect(() => {
    if (prevAutoCollapseRef.current === autoCollapseSignal) return;
    prevAutoCollapseRef.current = autoCollapseSignal;
    triggerCollapse(true);
  }, [autoCollapseSignal, triggerCollapse]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isCollapsed) {
        // Escape is a dismissal key, never a destructive shortcut. The old
        // handler permanently deleted the newest screenshot without a prompt.
        e.preventDefault();
        triggerCollapse();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [paths.length, isCollapsed, columnView, triggerCollapse]);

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
    window.addEventListener("syncshot-rail-pill", handlePillPress);
    window.addEventListener("syncshot-rail-press", press);
    window.addEventListener("syncshot-rail-drag", drag);
    window.addEventListener("syncshot-rail-release", release);
    return () => {
      window.removeEventListener("syncshot-rail-pill", handlePillPress);
      window.removeEventListener("syncshot-rail-press", press);
      window.removeEventListener("syncshot-rail-drag", drag);
      window.removeEventListener("syncshot-rail-release", release);
    };
  }, [handlePillPress]);

  // The column stays MOUNTED while collapsed (display:none), so re-expanding is
  // pure CSS + the genie-in: no remount, no thumbnail IPC/decode replay.
  return (
    <>
      <button
        type="button"
        onPointerDown={event => { if (event.button === 0) { event.preventDefault(); handlePillPress(); } }}
        onClick={event => { if (event.detail === 0) handlePillPress(); }}
        aria-label={isCollapsed ? "Show screenshots" : "Hide screenshots"}
        className={`bs-edge-pill fixed left-0 top-1/2 z-30 -translate-y-1/2 h-[72px] w-[24px] overflow-hidden flex items-center justify-center border border-l-0 border-border cursor-pointer transition-[background,box-shadow] ${isCollapsed ? "bs-pill-in" : ""}`}
      >
        {isCollapsed ? <MaterialSymbol name="photo_library" className="size-3.5" aria-hidden="true" /> : <MaterialSymbol name="keyboard_arrow_left" className="size-3.5" aria-hidden="true" />}
      </button>
      <div
        ref={colRef}
        style={{ transformOrigin: "left center" }}
        className={`bs-glass-rail relative h-full w-full min-h-0 overflow-hidden select-none flex-row rounded-r-[20px] border border-l-0 border-border ${isCollapsed ? "hidden" : "flex"}`}
        onPointerMove={event => {
          if (event.movementX || event.movementY) onActivity?.();
        }}
        onPointerDownCapture={onActivity}
        onKeyDownCapture={onActivity}
        onWheelCapture={onActivity}
      >
        <div className="flex-1 min-w-0 flex flex-col pl-[24px]">
          {/* Screenshots / Text segmented toggle, pinned above the active list. */}
          <div className="shrink-0 pt-3 pb-1.5 pr-3 pl-1">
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
              <div className="flex h-full min-w-0 flex-1 items-center gap-0.5 rounded-full bg-card p-0.5 ring-1 ring-inset ring-border">
                <button
                  type="button"
                  onClick={() => onColumnViewChange("screenshots")}
                  aria-pressed={columnView === "screenshots"}
                  className={`flex h-full grow items-center justify-center gap-1 rounded-full px-1 text-xs leading-none cursor-pointer transition-colors ${
                    columnView === "screenshots"
                      ? "bg-secondary text-secondary-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  }`}
                >
                  <MaterialSymbol name="photo_library" className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="whitespace-nowrap leading-none">Screenshots</span>
                </button>
                <button
                  type="button"
                  onClick={() => onColumnViewChange("clipboard")}
                  aria-pressed={columnView === "clipboard"}
                  className={`flex h-full grow items-center justify-center gap-1 rounded-full px-1 text-xs leading-none cursor-pointer transition-colors ${
                    columnView === "clipboard"
                      ? "bg-secondary text-secondary-foreground"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground"
                  }`}
                >
                  <MaterialSymbol name="content_paste" className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="whitespace-nowrap leading-none">Text</span>
                </button>
              </div>
              <button
                type="button"
                onClick={() => {
                  onColumnViewChange("screenshots");
                  imageInputRef.current?.click();
                }}
                aria-label="Add image"
                title="Add image"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-accent-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
              >
                <MaterialSymbol name="add_photo_alternate" className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          {receivingDrop && (
            <div role="status" className="pointer-events-none absolute inset-2 left-7 z-20 grid place-items-center rounded-xl border-2 border-dashed border-primary bg-card/90 px-3 text-center text-sm font-medium">
              Drop images to add
            </div>
          )}
          {/* Both views stay mounted once loaded (hidden, not unmounted) so
              toggling never re-decodes thumbnails or refetches clipboard. */}
          <VirtualThumbList
            paths={paths}
            revealed={!isCollapsed && columnView === "screenshots"}
            revealSignal={openSignal}
            onEdit={onEdit}
            onRemove={onRemove}
            isReadOnly={isReadOnly}
            onActivity={onActivity}
            onLoadMore={onLoadMore}
            onDragStateChange={onDragStateChange}
          />

          {clipboardLoaded ? (
            <div
              onScroll={onActivity}
              className={`flex-1 min-w-0 min-h-0 flex-col ${columnView === "clipboard" ? "flex" : "hidden"}`}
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
// Virtualized screenshot list. Tiles are fixed-height 4:3 slots, so the
// visible index range is pure arithmetic off scrollTop — only ~viewport +
// overscan tiles exist in the DOM (~16-30) instead of the whole library
// (~371 tiles / ~4k nodes / 742 IntersectionObservers, whose synchronous
// full-column mount+layout is what froze every pill click and ballooned the
// layer tree WindowServer choked on).
// ---------------------------------------------------------------------------

const LIST_GAP = 20; // matches the old gap-5 flex column (and App's THUMB_GAP)
const OVERSCAN = 2; // enough to avoid scroll pop-in without decoding a whole cache
// pl-1 + pr-3 horizontal padding inside the scroll container.
const LIST_PAD_X = 16;
// Fallback before first measure: 240px rail − 24px launcher − padding, 4:3.
const DEFAULT_ITEM_HEIGHT = Math.round(((240 - 24 - LIST_PAD_X) * 3) / 4);

interface VirtualThumbListProps {
  paths: string[];
  /** False while the column is collapsed or the Text view is active — the list
   * is display-hidden (zero layout) but keeps its mounted tiles + state. */
  revealed: boolean;
  /** The parent's openSignal: bumped after the native window reached its final
   * geometry, so a cold reveal (mounted while the window was still pill-sized,
   * clientWidth 0) gets a guaranteed post-resize layout pass. */
  revealSignal?: number;
  onEdit: (path: string) => void | Promise<void>;
  onRemove: (path: string) => void;
  isReadOnly: (path: string) => boolean;
  onActivity?: () => void;
  onLoadMore?: () => void;
  onDragStateChange?: (active: boolean) => void;
}

function VirtualThumbList({ paths, revealed, revealSignal = 0, onEdit, onRemove, isReadOnly, onActivity, onLoadMore, onDragStateChange }: VirtualThumbListProps) {
  const localIds = useSyncStore(state => state.localCaptureDocIds);
  const stagingById = useMemo(() => {
    const aliases = new Map<string, string>();
    for (const [local, id] of Object.entries(localIds)) if (!aliases.has(id)) aliases.set(id, local);
    return aliases;
  }, [localIds]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef(0);
  const preloadSignatureRef = useRef("");
  const [layout, setLayout] = useState<{
    itemHeight: number;
    visibleStart: number;
    visibleEnd: number;
  } & WindowRange>({
    itemHeight: DEFAULT_ITEM_HEIGHT,
    start: 0,
    end: 0,
    visibleStart: 0,
    visibleEnd: 0,
  });

  // Re-derive item height + visible range from the live scroll box. Skipped
  // entirely while display-hidden (clientWidth 0) so a hidden-but-mounted
  // column never recomputes to an empty range and drops its tiles.
  const sync = useCallback(() => {
    const el = scrollRef.current;
    if (!el || el.clientWidth === 0) return;
    const innerWidth = Math.max(0, el.clientWidth - LIST_PAD_X);
    const itemHeight = Math.max(1, Math.round((innerWidth * 3) / 4));
    const range = computeWindowRange(
      el.scrollTop,
      el.clientHeight,
      paths.length,
      itemHeight,
      LIST_GAP,
      OVERSCAN,
    );
    const visible = computeWindowRange(
      el.scrollTop,
      el.clientHeight,
      paths.length,
      itemHeight,
      LIST_GAP,
      0,
    );
    setLayout((prev) =>
      prev.itemHeight === itemHeight &&
      prev.start === range.start &&
      prev.end === range.end &&
      prev.visibleStart === visible.start &&
      prev.visibleEnd === visible.end
        ? prev
        : {
            itemHeight,
            ...range,
            visibleStart: visible.start,
            visibleEnd: visible.end,
          },
    );
  }, [paths.length]);

  // Sync before paint on mount, on list changes, when the list is revealed
  // again (re-expand / toggle back from Text — scroll geometry only exists
  // once it's visible), and after the native window reaches final geometry
  // (revealSignal).
  useLayoutEffect(() => {
    if (revealed) sync();
  }, [sync, revealed, revealSignal]);

  useEffect(() => {
    const onResize = () => sync();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      // Reset so handleScroll can schedule again after this cleanup runs on a
      // paths change (a stale non-zero id would block all future syncs).
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    };
  }, [sync]);

  // Cloud bytes follow the virtual window, not the Firestore page. The actual
  // visible paths are primed first; mounted overscan paths become a small next-
  // scroll buffer. Dynamic import keeps Firebase off the first-paint chunk.
  useEffect(() => {
    if (!revealed || layout.visibleEnd <= layout.visibleStart) return;
    const visiblePaths = paths.slice(layout.visibleStart, layout.visibleEnd);
    const preloadRange = computePreloadRange(
      layout.visibleStart,
      layout.visibleEnd,
      paths.length,
    );
    const bufferedPaths = paths.slice(preloadRange.start, preloadRange.end);
    const signature = `${visiblePaths.join("\n")}\0${bufferedPaths.join("\n")}`;
    if (preloadSignatureRef.current === signature) return;
    preloadSignatureRef.current = signature;
    void import("@/lib/sync/screenshots").then(({ preloadScreenshotPaths }) => {
      preloadScreenshotPaths(visiblePaths, bufferedPaths);
    }).catch(() => {});
  }, [layout.visibleEnd, layout.visibleStart, paths, revealed]);

  // First page holds 16 docs while viewport shows about five. Request the next
  // metadata page immediately because the twelve-item image buffer reaches
  // beyond that first page. Later pages remain lazy and grow only as scrolling
  // approaches the buffered boundary.
  useEffect(() => {
    const el = scrollRef.current;
    if (!revealed || !el) return;
    const stride = layout.itemHeight + LIST_GAP;
    if (shouldLoadMore(el.scrollTop, el.clientHeight, el.scrollHeight, stride)) {
      onLoadMore?.();
    }
  }, [layout.itemHeight, onLoadMore, paths.length, revealed]);

  const handleScroll = () => {
    onActivity?.();
    const el = scrollRef.current;
    const stride = layout.itemHeight + LIST_GAP;
    if (
      el &&
      shouldLoadMore(
        el.scrollTop,
        el.clientHeight,
        el.scrollHeight,
        stride,
        RAIL_THUMB_BUFFER,
      )
    ) {
      onLoadMore?.();
    }
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      sync();
    });
  };

  const { itemHeight, start, end } = layout;
  if (paths.length === 0) {
    return (
      <div className={`flex-1 min-w-0 items-center justify-center px-5 text-center ${revealed ? "flex" : "hidden"}`}>
        <div className="flex flex-col items-center gap-2 text-muted-foreground">
          <ImageOff className="size-5" aria-hidden="true" />
          <p className="text-xs font-medium text-foreground">No screenshots yet</p>
          <p className="text-[11px] leading-4">Recent screenshots will appear here.</p>
        </div>
      </div>
    );
  }
  return (
    <div
      ref={scrollRef}
      data-thumb-scroll
      onScroll={handleScroll}
      className={`flex-1 min-w-0 overflow-y-auto pt-1 pb-4 pr-3 pl-1 [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none] ${
        revealed ? "block" : "hidden"
      }`}
      style={{ background: "transparent" }}
    >
      <div
        className="relative w-full"
        style={{ height: windowTotalHeight(paths.length, itemHeight, LIST_GAP) }}
      >
        {paths.slice(start, end).map((path, offset) => {
          const index = start + offset;
          return (
            <div
              key={stagingById.get(cloudScreenshotId(path) ?? "") ?? path}
              className="absolute inset-x-0"
              style={{ top: windowItemTop(index, itemHeight, LIST_GAP), height: itemHeight }}
            >
              <ThumbnailItem path={path} warmDrag={revealed && index >= layout.visibleStart && index < layout.visibleEnd} onEdit={onEdit} onRemove={onRemove} readOnly={isReadOnly(path)} onDragStateChange={onDragStateChange} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface ThumbnailItemProps {
  warmDrag?: boolean;
  path: string;
  onEdit: (path: string) => void | Promise<void>;
  onRemove: (path: string) => void;
  readOnly: boolean;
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

export const ThumbnailItem = memo(function ThumbnailItem({ path, warmDrag = false, onEdit, onRemove, readOnly, onDragStateChange }: ThumbnailItemProps) {
  const isUploading = isImportScreenshotPath(path);
  const cloudId = cloudScreenshotId(path);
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
  // Cache-first: a tile whose thumbnail blob URL is already in the module
  // cache commits it in its INITIAL state — remounting (scroll-back, or a
  // future column remount) paints with zero IPC, zero effects-first flash.
  const [src, setSrc] = useState<string>(() => getCachedThumbUrl(path) ?? directRemoteSrc);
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
  const [isCopied, setIsCopied] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const exitingRef = useRef(false);
  const readyRef = useRef(false);
  const dragImageRef = useRef<HTMLImageElement>(null);
  const remoteFallbackRef = useRef<Promise<string | null> | null>(null);
  const dragPreparationRef = useRef<Promise<ScreenshotDragSource> | null>(null);
  const dragWarmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragActiveRef = useRef(false);
  const finishDragRef = useRef<(() => void) | null>(null);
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

  const releaseDragPreparation = () => {
    const pending = dragPreparationRef.current;
    dragPreparationRef.current = null;
    if (pending) {
      void pending.then(async (source) => {
        const { releaseScreenshotDragSource } = await import("@/lib/sync/screenshots");
        await releaseScreenshotDragSource(source);
      }).catch(() => {});
    }
  };

  const prepareDrag = useCallback(() => {
    if (!dragPreparationRef.current) {
      const preparing = import("@/lib/sync/screenshots").then(({ prepareScreenshotDragSource }) => prepareScreenshotDragSource(path));
      dragPreparationRef.current = preparing;
      void preparing.catch(() => {
        if (dragPreparationRef.current === preparing) dragPreparationRef.current = null;
      });
    }
    return dragPreparationRef.current;
  }, [path]);

  // Visible tiles have a real file ready before a press, including a fresh local
  // capture. Scroll overscan still preloads cloud bytes, without creating files.
  useEffect(() => {
    if (!warmDrag || isUploading) return;
    const timer = setTimeout(() => { void prepareDrag().catch(() => {}); }, cloudId ? 80 : 0);
    return () => clearTimeout(timer);
  }, [warmDrag, isUploading, cloudId, prepareDrag]);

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
      finishDragRef.current?.();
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
    if (cached) {
      setSrc(cached);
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
        // Direct Firestore URL paints now. Simultaneously warm native RAM; if
        // WebKit's request fails or native wins the race, swap to ready blob
        // bytes without waiting for another scroll/mount cycle.
        if (directRemoteSrc) {
          setSrc(directRemoteSrc);
          setReady(false);
          readyRef.current = false;
          setFailed(false);
          request = requestRemoteThumbUrl(path, directRemoteSrc);
          remoteFallbackRef.current = request.promise;
          try {
            const url = await request.promise;
            if (cancelled || !url) return;
            remoteFallbackRef.current = null;
            if (!readyRef.current) {
              setSrc(url);
              setReady(false);
              setFailed(false);
            }
          } catch {
            if (!cancelled) remoteFallbackRef.current = null;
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
  }, [directRemoteSrc, path]);

  const beginDrag = () => {
    if (dragActiveRef.current) return;
    const dragStartedAt = performance.now();
    dragDiagnostic(`begin prepared=${dragPreparationRef.current ? "pending" : "none"}`);
    dragActiveRef.current = true;
    onDragStateChange?.(true);
    if (dragReleaseTimerRef.current) clearTimeout(dragReleaseTimerRef.current);
    let started = false;
    let finished = false;
    let watchdog: ReturnType<typeof setTimeout> | null = null;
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
      if (watchdog) clearTimeout(watchdog);
      finishDragRef.current = null;
      if (abandonPendingDragRef.current === finish) abandonPendingDragRef.current = null;
      dragActiveRef.current = false;
      pointerHeldRef.current = false;
      releaseDragPointer();
      onDragStateChange?.(false);
    };
    finishDragRef.current = finish;
    abandonPendingDragRef.current = finish;
    void (async () => {
      try {
        const file = prepareDrag().then(source => ({ kind: "file" as const, source }));
        let promiseTimer: ReturnType<typeof setTimeout> | undefined;
        let alternative: Promise<{ kind: "promise"; url: string; name: string }> | undefined;
        if (cloudId) {
          // AppKit starts tracking immediately. File URL and image receivers
          // request the original from the native pasteboard when needed.
          alternative = new Promise((resolve, reject) => {
            promiseTimer = setTimeout(() => {
              void import("@/lib/sync/screenshots").then(m => m.promisedScreenshot(path))
                .then(info => {
                  if (!info) throw new Error("Screenshot original is still syncing");
                  resolve({ kind: "promise", ...info });
                }).catch(reject);
            }, 60);
          });
        }
        let prepared;
        try {
          prepared = alternative
            ? await Promise.race([file.catch(() => alternative!), alternative.catch(() => file)])
            : await file;
        }
        finally { clearTimeout(promiseTimer); }
        const waited = Math.round(performance.now() - dragStartedAt);
        // Native drag must begin while mouse button is still held. Delayed
        // cloud download after release previously spawned a ghost drag.
        // An abandoned attempt keeps the prepared file for the next press.
        if (finished || !mountedRef.current || !pointerHeldRef.current) {
          dragDiagnostic(`abort ms=${waited} mounted=${mountedRef.current} held=${pointerHeldRef.current}`);
          return;
        }
        abandonPendingDragRef.current = null;
        dragDiagnostic(`start ms=${waited}`);
        clearPendingHint();
        releaseDragPointer();
        started = true;
        if (prepared.kind === "promise") {
          const channel = new Channel<boolean>();
          channel.onmessage = dropped => {
            dragDiagnostic(dropped ? "promise-dropped" : "promise-cancelled");
            finish();
          };
          try {
            await invoke("start_promised_drag", { url: prepared.url, name: prepared.name, onEnd: channel });
            if (!finished) watchdog = setTimeout(finish, 300_000);
          } catch (error) { finish(); throw error; }
          return;
        }
        dragPreparationRef.current = null;
        const { source } = prepared;
        try {
          await startDrag({ item: [source.path], icon: iconForDrag(dragImageRef.current) }, ({ result }) => {
            dragDiagnostic(`result ${result === "Dropped" ? "dropped" : "cancelled"}`);
            // Target apps may read file after macOS reports drop. Keep cloud
            // copy briefly after success; cancellation needs no grace period.
            const delay = result === "Dropped" ? 120_000 : 0;
            setTimeout(() => {
              void import("@/lib/sync/screenshots").then(({ releaseScreenshotDragSource }) =>
                releaseScreenshotDragSource(source),
              );
            }, delay);
            finish();
          });
          // A missed native completion callback must not pin the rail open.
          if (!finished) watchdog = setTimeout(finish, 300_000);
        } catch (error) {
          const { releaseScreenshotDragSource } = await import("@/lib/sync/screenshots");
          await releaseScreenshotDragSource(source);
          finish();
          throw error;
        }
      } catch (error) {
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
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  // Copies the ORIGINAL full-res image (not the downscaled column thumbnail).
  // The checkmark is immediate, but success is reported only after native
  // NSPasteboard confirms the write; this avoids a false "Copied" toast.
  const copyImage = () => {
    setIsCopied(true);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    import("@/lib/sync/screenshots")
      .then(({ copyScreenshotToClipboard }) => copyScreenshotToClipboard(path))
      .then(() => {
        toast.success("Copied to clipboard", { duration: 1500 });
      })
      .catch((err) => {
        console.error("copy image failed:", err);
        setIsCopied(false);
        toast.error("Couldn't copy image", {
          description: err instanceof Error ? err.message : String(err),
          duration: 4000,
        });
      })
      .finally(() => {
        copiedTimerRef.current = setTimeout(() => setIsCopied(false), 1500);
      });
  };

  const downloadImage = () => {
    if (isDownloading) return;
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
    if (exitingRef.current) return;
    exitingRef.current = true;
    setIsExiting(true);
    setTimeout(() => onRemove(path), 220);
  };

  return (
    <div
      className={`group relative h-full w-full overflow-visible transition-all duration-200 ease-in ${
        isExiting ? "-translate-x-full opacity-0" : "translate-x-0 opacity-100"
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
          className={`relative block h-full w-full object-cover select-none rounded-md transition-opacity duration-200 ${
            ready ? "opacity-100" : "opacity-0"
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
            if (cached && cached !== src) {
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

      {isUploading ? (
        <div className="pointer-events-none absolute right-1.5 bottom-1.5 flex size-6 items-center justify-center rounded-full bg-neutral-900/80 text-white shadow-md z-10">
          <Loader2 className="size-3 animate-spin" aria-hidden="true" />
          <span className="sr-only">Uploading image</span>
        </div>
      ) : null}

      {/* Tile actions are hover/focus-gated and use a SOLID scrim, not
          backdrop-blur: four always-composited blur layers per tile on a
          transparent NSWindow is pure WindowServer tax. */}
      {!readOnly && !isUploading ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            slideOutAndRemove();
          }}
          onPointerDown={(e) => e.stopPropagation()}
          aria-label="Delete"
          title="Delete"
          className="absolute top-1.5 left-1.5 size-6 rounded-full bg-neutral-900/80 hover:bg-red-600/90 text-white flex items-center justify-center shadow-md z-10 cursor-pointer opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
        >
          <Trash2 className="size-3" aria-hidden="true" />
        </button>
      ) : null}

      {!isUploading ? <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          copyImage();
        }}
        onPointerDown={(e) => e.stopPropagation()}
        aria-label="Copy image"
        title="Copy image"
        className="absolute top-1.5 right-1.5 size-6 rounded-full bg-neutral-900/80 hover:bg-blue-600/90 text-white flex items-center justify-center shadow-md z-10 cursor-pointer opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
      >
        {isCopied ? (
          <Check className="size-3" aria-hidden="true" />
        ) : (
          <Copy className="size-3" aria-hidden="true" />
        )}
      </button> : null}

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
          className="absolute bottom-1.5 left-1.5 size-6 rounded-full bg-neutral-900/80 hover:bg-blue-600/90 text-white flex items-center justify-center shadow-md z-10 cursor-pointer disabled:cursor-wait opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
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
          className="absolute bottom-1.5 right-1.5 size-6 rounded-full bg-neutral-900/80 hover:bg-emerald-600/90 text-white flex items-center justify-center shadow-md z-10 cursor-pointer disabled:cursor-wait opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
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
