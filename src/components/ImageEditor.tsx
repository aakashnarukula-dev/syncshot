import { createEditorPersistence, type EditorSaveSession } from "@/lib/editorPersistence";
import { editorSnapshot, hasUnsavedEdits } from "@/stores/editorStore";
import { nativeListeners } from "@/lib/nativeListeners";
import { useState, useRef, useEffect, useCallback } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { getCurrentWindow, currentMonitor } from "@tauri-apps/api/window";
import { emit, emitTo, listen } from "@tauri-apps/api/event";
import { toast } from "sonner";
import { offsetAnnotation } from "@/lib/annotation-utils";
import { AnnotationToolbar } from "./editor/AnnotationToolbar";
import { AnnotationCanvas } from "./editor/AnnotationCanvas";
import { OCRResultsDialog } from "./editor/OCRResultsDialog";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "./ui/dialog";
import { Button } from "./ui/button";
import { Annotation, ToolType } from "@/types/annotations";
import { usePreviewGenerator } from "@/hooks/usePreviewGenerator";
import type { EditorOriginalResult } from "@/lib/editorOriginal";

import {
  useSettings,
  useAnnotations,
  editorActions,
  useEditorStore,
} from "@/stores";

interface ImageEditorProps {
  // The editor window is a reused singleton (hidden on close, shown on the
  // next open), so save/cancel/export are handled INTERNALLY — no shell
  // callbacks.
  imagePath: string;
}

interface EditorPendingSource {
  imagePath: string;
  imageUrl?: string | null;
  previewUrl?: string | null;
  requestId?: string | null;
  localPath?: string;
  ownerUid?: string | null;
  readOnly?: boolean;
  anchor?: [number, number] | null;
}

/** URL sentinel the singleton window boots with before any image is chosen. */
const PENDING_SENTINEL = "__pending__";

/** Opaque screenshots do not need the expensive full-image alpha scan. */
function hasTransparentOuterCorner(image: HTMLImageElement): boolean {
  const w = image.naturalWidth;
  const h = image.naturalHeight;
  if (w < 1 || h < 1) return false;
  const probe = document.createElement("canvas");
  probe.width = 2;
  probe.height = 2;
  const ctx = probe.getContext("2d");
  if (!ctx) return true;
  ctx.drawImage(image, 0, 0, 1, 1, 0, 0, 1, 1);
  ctx.drawImage(image, w - 1, 0, 1, 1, 1, 0, 1, 1);
  ctx.drawImage(image, 0, h - 1, 1, 1, 0, 1, 1, 1);
  ctx.drawImage(image, w - 1, h - 1, 1, 1, 1, 1, 1, 1);
  const data = ctx.getImageData(0, 0, 2, 2).data;
  return data[3] < 250 || data[7] < 250 || data[11] < 250 || data[15] < 250;
}

/** Small cross-window preview for an immediate rail replacement after save. */
function makeOptimisticThumbnail(canvas: HTMLCanvasElement): string {
  const maxEdge = 512;
  const scale = Math.min(1, maxEdge / Math.max(canvas.width, canvas.height));
  const thumb = document.createElement("canvas");
  thumb.width = Math.max(1, Math.round(canvas.width * scale));
  thumb.height = Math.max(1, Math.round(canvas.height * scale));
  const ctx = thumb.getContext("2d");
  if (!ctx) return "";
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(canvas, 0, 0, thumb.width, thumb.height);
  return thumb.toDataURL("image/webp", 0.78);
}

function finishActiveText() {
  const active = document.activeElement;
  if (active instanceof HTMLTextAreaElement && active.hasAttribute("data-annotation-input")) active.blur();
}

export function ImageEditor({ imagePath }: ImageEditorProps) {
  // Use Zustand store with selectors for optimized re-renders
  const settings = useSettings();
  const annotations = useAnnotations();
  // Use stable actions object (not a hook, doesn't cause re-renders)
  const actions = editorActions;
  
  // The image currently open. `nonce` forces a fresh load + AnnotationCanvas
  // remount even when the SAME path is reopened (a crop may have replaced the
  // in-memory base image, and canvas-local zoom/pan must reset per session).
  const [openReq, setOpenReq] = useState(() => ({
    path: imagePath && imagePath !== PENDING_SENTINEL ? imagePath : "",
    url: "",
    previewUrl: "",
    requestId: null as string | null,
    localPath: "",
    readOnly: false,
    anchor: null as [number, number] | null,
    nonce: 0,
  }));
  // True from "new image requested" until the preview for it lands — the hook
  // keeps the PREVIOUS session's preview bitmap until it regenerates, so render a
  // loading state instead of flashing the old screenshot.
  const [awaitingPreview, setAwaitingPreview] = useState(false);

  // Screenshot image state
  const screenshotImage = useEditorStore((state) => state.image);
  const [hasTextDraft, setHasTextDraft] = useState(false);
  const hasChanges = useEditorStore(hasUnsavedEdits);
  const canUndo = useEditorStore(state => state.past.length > 0);
  const canRedo = useEditorStore(state => state.future.length > 0);
  const [imageLoaded, setImageLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  
  // Save/copy state
  const [isSaving, setIsSaving] = useState(false);
  const [isCopying, setIsCopying] = useState(false);
  
  // OCR state
  const [isOCRProcessing, setIsOCRProcessing] = useState(false);
  const [ocrResults, setOcrResults] = useState<string>("");
  const [showOCRDialog, setShowOCRDialog] = useState(false);

  // Unsaved-changes confirm dialog
  const [showCloseConfirm, setShowCloseConfirm] = useState(false);
  const nextImageRef = useRef<EditorPendingSource | null>(null);

  // Annotation UI state (not part of undo/redo)
  const [selectedTool, setSelectedTool] = useState<ToolType>("select");
  const [selectedAnnotation, setSelectedAnnotation] = useState<Annotation | null>(null);
  const [activeColor, setActiveColor] = useState("#FF3300");

  // Tracks the path represented by the latest persisted editor result. Every
  // crop/save creates a replacement file; the main window serially removes the
  // previous local/cloud version. Unique paths keep rapid edits race-free and
  // force the thumbnail/webview to decode the new bytes immediately.
  const saveSessionRef = useRef<EditorSaveSession>({ path: imagePath });
  const persistRef = useRef<ReturnType<typeof createEditorPersistence> | null>(null);
  if (!persistRef.current) persistRef.current = createEditorPersistence();

  const canvasRef = useRef<HTMLCanvasElement>(null);

  // Toolbar wrapper — measured (not hardcoded) so the window height budget
  // matches the real toolbar row exactly. Fallback to 45 if unmeasurable.
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [zoomHost, setZoomHost] = useState<HTMLDivElement | null>(null);
  // Reopening the same live preview preserves its edits and in-flight image load.
  const activeSource = useRef<EditorPendingSource | null>(null);
  const autoCopiedNonceRef = useRef<number>(-1);

  // Preview generator hook
  const { previewImage, error: previewError, renderHighQualityCanvas } = usePreviewGenerator({
    screenshotImage,
    settings,
    canvasRef,
    padding: settings.padding,
  });

  // Combined error
  const error = loadError || previewError;

  useEffect(() => {
    editorActions.initialize();
  }, []);

  // Wipe everything a previous editing session could leave behind. Runs on
  // every open AND close so a reused window always starts clean.
  const resetEditorSession = useCallback(() => {
    editorActions.reset();
    nextImageRef.current = null;
    setIsSaving(false);
    setIsCopying(false);
    setIsOCRProcessing(false);
    saveSessionRef.current = { path: "" };
    setSelectedAnnotation(null);
    setSelectedTool("select");
    setShowCloseConfirm(false);
    setShowOCRDialog(false);
    setOcrResults("");
    setImageLoaded(false);
    setLoadError(null);
  }, []);

  const openImage = useCallback((source: EditorPendingSource) => {
    const previousId = activeSource.current?.requestId;
    if (previousId && previousId !== source.requestId) {
      void emit("editor-closed", { requestId: previousId }).catch(console.error);
    }
    resetEditorSession();
    activeSource.current = source;
    saveSessionRef.current = { path: source.imagePath, ownerUid: source.ownerUid };
    editorActions.initialize();
    setAwaitingPreview(true);
    setOpenReq((prev) => ({
      path: source.imagePath,
      url: source.imageUrl ?? "",
      previewUrl: source.previewUrl ?? "",
      requestId: source.requestId ?? null,
      localPath: source.localPath ?? "",
      readOnly: !!source.readOnly,
      anchor: source.anchor ?? null,
      nonce: prev.nonce + 1,
    }));
  }, [resetEditorSession]);

  // Close = reset + HIDE (never destroy) so the webview stays warm for the
  // next open. Notify listeners before returning the singleton to idle.
  const closeEditor = useCallback(async () => {
    const hiding = getCurrentWindow().hide().catch(() => {});
    const requestId = activeSource.current?.requestId;
    resetEditorSession();
    activeSource.current = null;
    setOpenReq((prev) => ({ path: "", url: "", previewUrl: "", requestId: null, localPath: "", readOnly: false, anchor: null, nonce: prev.nonce + 1 }));
    await Promise.all([hiding, emit("editor-closed", { requestId }).catch(() => {})]);
  }, [resetEditorSession]);

  // Image delivery: opens park the path in a Rust slot and ping "editor-open".
  // Pulling (take semantics) instead of reading event payloads makes delivery
  // race-free across webview boot — a ping that fired mid-boot is covered by
  // the take on mount, and each request is consumed exactly once.
  const consumePendingOpen = useCallback(async () => {
    try {
      const pending = await invoke<EditorPendingSource | null>("take_editor_pending_path");
      if (!pending) return;
      const active = activeSource.current;
      if (active && active.imagePath === pending.imagePath && active.imageUrl === pending.imageUrl &&
          active.ownerUid === pending.ownerUid && active.readOnly === pending.readOnly &&
          active.requestId === pending.requestId) return;
      finishActiveText();
      if (hasUnsavedEdits(useEditorStore.getState())) {
        nextImageRef.current = pending;
        setShowCloseConfirm(true);
        await getCurrentWindow().show();
        await getCurrentWindow().setFocus();
      } else openImage(pending);
    } catch (e) {
      console.error("take_editor_pending_path failed:", e);
    }
  }, [openImage]);

  useEffect(() => {
    let disposed = false;
    const listeners = nativeListeners();
    (async () => {
      try {
        await listeners.add(listen<EditorOriginalResult>("editor-original-result", ({ payload }) => {
          const active = activeSource.current;
          if (disposed || !active?.readOnly || active.requestId !== payload.requestId) return;
          if ("error" in payload) setLoadError(payload.error);
          else openImage({ ...active, ...payload, readOnly: false });
        }));
        await listeners.add(listen("editor-open", () => { if (!disposed) void consumePendingOpen(); }));
      } catch {}
      if (!disposed) void consumePendingOpen();
    })();
    return () => { disposed = true; listeners.dispose(); };
  }, [consumePendingOpen, openImage]);

  const pendingOriginal = openReq.readOnly && !!openReq.requestId;
  useEffect(() => {
    if (!pendingOriginal) return;
    void emitTo("main", "editor-original-request", { requestId: openReq.requestId })
      .catch(() => setLoadError("Could not request the full screenshot."));
  }, [pendingOriginal, openReq.requestId, openReq.nonce]);

  useEffect(() => {
    const w = getCurrentWindow();
    const listeners = nativeListeners();
    (async () => {
      try {
        await listeners.add(w.onCloseRequested(async (event) => {
          // Always intercept: the singleton window hides instead of closing.
          event.preventDefault();
          finishActiveText();
          if (hasUnsavedEdits(useEditorStore.getState())) {
            setShowCloseConfirm(true);
            return;
          }
          await closeEditor();
        }));
      } catch {}
    })();
    return listeners.dispose;
  }, [closeEditor]);

  // Restore window state on every open (a reused window may have been left
  // fullscreen OR maximized/zoomed by the previous session). A maximized macOS
  // window will NOT shrink on setSize(), so it must be un-maximized here before
  // the img.onload handler resizes it — otherwise the canvas contain-fits into
  // an oversized window and leaves a thick black letterbox.
  useEffect(() => {
    if (!openReq.path) return;
    const restoreWindowState = async () => {
      const appWindow = getCurrentWindow();
      // Un-fullscreen / un-maximize first, each guarded so one failing (or a
      // method being unavailable) never blocks the others.
      try { await appWindow.setFullscreen(false); } catch (err) { console.error("setFullscreen(false) failed:", err); }
      try {
        if (await appWindow.isMaximized()) await appWindow.unmaximize();
      } catch {
        // isMaximized() unavailable/failed — un-maximize unconditionally.
        try { await appWindow.unmaximize(); } catch (err) { console.error("unmaximize failed:", err); }
      }
      try { await appWindow.setAlwaysOnTop(false); } catch (err) { console.error("setAlwaysOnTop(false) failed:", err); }
      try { await appWindow.setDecorations(true); } catch (err) { console.error("setDecorations(true) failed:", err); }
    };
    restoreWindowState();
  }, [openReq]);

  // The preview hook keeps the previous bitmap until it regenerates for
  // the new image; any change after an open means the fresh one landed.
  useEffect(() => {
    if (previewImage) setAwaitingPreview(false);
  }, [previewImage]);

  // Load main screenshot image
  useEffect(() => {
    const imagePath = openReq.path;
    setLoadError(null);
    setImageLoaded(false);

    // No image yet — pre-warmed window (or between sessions). Idle quietly in
    // the loading state until an open delivers a path.
    if (!imagePath || pendingOriginal) return;

    let cancelled = false;
    let objectUrl: string | null = null;
    let trimmedUrl: string | null = null;
    const img = new Image();
    img.decoding = "async";
    img.onload = async () => {
      if (cancelled) return;

      // macOS WINDOW captures bake a wide fully-transparent margin (the
      // drop-shadow area) around the opaque window. The editor renders on a
      // black background, so that margin shows as black padding. Auto-trim it
      // on open. Region/full-screen captures have no such margin (bbox == full
      // image) and fall through unchanged. Done here so the trimmed image is
      // the base everything downstream (preview, canvas, save/copy/crop/OCR)
      // is relative to — no annotation math elsewhere needs to change.
      let baseImg: HTMLImageElement = img;
      try {
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        // A four-pixel probe makes the common opaque screenshot path O(1).
        // Only native window captures have transparent outer corners and need
        // the full RGBA bounding-box pass below.
        if (hasTransparentOuterCorner(img)) {
        const trimCanvas = document.createElement("canvas");
        trimCanvas.width = w;
        trimCanvas.height = h;
        const tctx = trimCanvas.getContext("2d");
        if (tctx) {
          tctx.drawImage(img, 0, 0);
          // Throws (taints) only on the convertFileSrc crossOrigin fallback;
          // the primary blob: path is same-origin and untainted.
          const { data } = tctx.getImageData(0, 0, w, h);
          // Bounding box of "content" (alpha >= 250 ~= opaque) pixels.
          let top = -1, bottom = -1, left = w, right = -1;
          for (let y = 0; y < h; y++) {
            const rowStart = y * w * 4;
            let rowHasContent = false;
            for (let x = 0; x < w; x++) {
              if (data[rowStart + x * 4 + 3] >= 250) {
                rowHasContent = true;
                if (x < left) left = x;
                if (x > right) right = x;
              }
            }
            if (rowHasContent) {
              if (top === -1) top = y;
              bottom = y;
            }
          }
          const hasContent = top !== -1 && right !== -1;
          const bx = left;
          const by = top;
          const bw = right - left + 1;
          const bh = bottom - top + 1;
          // Skip when fully transparent (no content) or when the bbox spans
          // the whole image (no margin — the common region/full-screen case).
          if (hasContent && !(bx === 0 && by === 0 && bw === w && bh === h)) {
            const cropCanvas = document.createElement("canvas");
            cropCanvas.width = bw;
            cropCanvas.height = bh;
            const cctx = cropCanvas.getContext("2d");
            if (cctx) {
              cctx.drawImage(img, bx, by, bw, bh, 0, 0, bw, bh);
              // Square the rounded window corners. After trimming to the opaque
              // bbox, the four corner regions inside the rectangle but outside
              // the window's rounded corner are still transparent, showing the
              // editor's black background as notches. By construction every row
              // in the cropped bbox has at least one opaque pixel, so extend the
              // window's edge color horizontally into the transparent leading /
              // trailing run of each row. This fills the corner notches (and any
              // anti-aliased fringe) making all four corners square. No-op for
              // rows with no transparent leading/trailing run.
              const cropData = cctx.getImageData(0, 0, bw, bh);
              const cd = cropData.data;
              for (let y = 0; y < bh; y++) {
                const rowStart = y * bw * 4;
                // Extend from the LEFT: find the first opaque pixel and fill the
                // transparent run before it with that pixel's RGB, alpha 255.
                let firstOpaque = -1;
                for (let x = 0; x < bw; x++) {
                  if (cd[rowStart + x * 4 + 3] >= 250) {
                    firstOpaque = x;
                    break;
                  }
                }
                // firstOpaque is always found (row has content), but guard anyway.
                if (firstOpaque > 0) {
                  const src = rowStart + firstOpaque * 4;
                  const r = cd[src], g = cd[src + 1], b = cd[src + 2];
                  for (let x = 0; x < firstOpaque; x++) {
                    const p = rowStart + x * 4;
                    cd[p] = r;
                    cd[p + 1] = g;
                    cd[p + 2] = b;
                    cd[p + 3] = 255;
                  }
                }
                // Extend from the RIGHT: find the last opaque pixel and fill the
                // trailing transparent run after it.
                let lastOpaque = -1;
                for (let x = bw - 1; x >= 0; x--) {
                  if (cd[rowStart + x * 4 + 3] >= 250) {
                    lastOpaque = x;
                    break;
                  }
                }
                if (lastOpaque !== -1 && lastOpaque < bw - 1) {
                  const src = rowStart + lastOpaque * 4;
                  const r = cd[src], g = cd[src + 1], b = cd[src + 2];
                  for (let x = lastOpaque + 1; x < bw; x++) {
                    const p = rowStart + x * 4;
                    cd[p] = r;
                    cd[p + 1] = g;
                    cd[p + 2] = b;
                    cd[p + 3] = 255;
                  }
                }
              }
              cctx.putImageData(cropData, 0, 0);
              const blob = await new Promise<Blob | null>((resolve) =>
                cropCanvas.toBlob(resolve, "image/png"),
              );
              if (cancelled) return;
              if (blob) {
                trimmedUrl = URL.createObjectURL(blob);
                const cropped = new Image();
                cropped.decoding = "async";
                await new Promise<void>((resolve, reject) => {
                  cropped.onload = () => resolve();
                  cropped.onerror = () => reject(new Error("cropped image load failed"));
                  cropped.src = trimmedUrl as string;
                });
                if (cancelled) return;
                baseImg = cropped;
              }
            }
          }
        }
        }
      } catch {
        // getImageData tainted (crossOrigin fallback) or any trim failure —
        // use the original image unchanged.
        baseImg = img;
      }

      try {
        // Size the window to the SCREENSHOT's own aspect ratio so the canvas
        // fills it edge-to-edge with no dark letterbox, scaled up to ~85% of
        // the current display (whichever dimension binds). The fixed toolbar
        // row sits above the canvas, so it's excluded from the image's height
        // budget and added back to the window height.
        const m = await currentMonitor();
        if (cancelled) return;
        const scale = m?.scaleFactor || 1;
        const monLogW = (m?.size.width || 1440) / scale;
        const monLogH = (m?.size.height || 900) / scale;
        // Screenshot pixels are physical (a Retina capture is stored at the
        // display's device resolution); divide by the scale factor for the
        // logical size the window is measured in. Use the TRIMMED image's
        // dimensions so the window fits the visible content, not the margin.
        const imgLogW = baseImg.naturalWidth / scale;
        const imgLogH = baseImg.naturalHeight / scale;
        // Keep the toolbar's measured height out of the image fit budget.
        const toolbarH = toolbarRef.current?.offsetHeight || 45;
        const availW = monLogW * 0.85;
        const availH = monLogH * 0.85 - toolbarH;
        // Do NOT clamp to <=1 — smaller screenshots scale UP to a large window.
        const fit = Math.min(availW / imgLogW, availH / imgLogH);
        const finalW = Math.max(260, Math.round(imgLogW * fit));
        const contentH = Math.max(1, Math.round(imgLogH * fit));
        const finalH = contentH + toolbarH;

        const win = getCurrentWindow();
        // Defense in depth: a maximized/fullscreen window won't shrink on
        // setSize, so ensure it isn't before sizing (restoreWindowState also
        // does this, but ordering across the two async effects isn't
        // guaranteed).
        try { await win.setFullscreen(false); } catch {}
        try {
          if (await win.isMaximized()) await win.unmaximize();
        } catch {
          try { await win.unmaximize(); } catch {}
        }
        if (cancelled) return;
        await invoke("center_editor_window", { anchor: openReq.anchor, width: finalW, height: finalH });
      } catch (e) {
        console.error("Failed to size editor window:", e);
      }

      if (cancelled) return;
      // Replace the loading preview once original pixels and final geometry are ready.
      useEditorStore.getState().loadImage(baseImg);
      setImageLoaded(true);
    };
    img.onerror = () => {
      if (cancelled) return;
      activeSource.current = null;
      setLoadError(`Failed to load image from: ${imagePath}`);
    };

    // PRIMARY: read the file's bytes over IPC and load a same-origin `blob:`
    // URL. The old `convertFileSrc` + crossOrigin="anonymous" load needs a
    // CORS-approved `asset://` response, which the RELEASE webview's
    // `http://localhost:38217` origin never gets — the editor's image load was
    // slow/broken in release builds (same root cause as the sync layer's old
    // fetch(convertFileSrc), fixed with read_image_bytes). A blob URL decodes
    // origin-independently AND leaves the canvas untainted (same-origin), so
    // save/copy/crop/OCR all keep working. Asset URL kept as a dev fallback.
    (async () => {
      try {
        if (openReq.readOnly && openReq.url.startsWith("data:image/")) {
          img.src = openReq.url;
          return;
        }
        const buf = openReq.url
          ? await invoke<ArrayBuffer>("read_remote_image_bytes", { url: openReq.url })
          : await invoke<ArrayBuffer>("read_image_bytes", { path: openReq.localPath || imagePath });
        if (cancelled) return;
        objectUrl = URL.createObjectURL(new Blob([buf]));
        img.src = objectUrl;
        // The read above populated Rust's short-lived memory cache. Auto-copy
        // from that cache now, so opening a cloud image performs one Firebase
        // download instead of two concurrent full-resolution downloads.
        if (!openReq.readOnly && !openReq.requestId && openReq.url && autoCopiedNonceRef.current !== openReq.nonce) {
          autoCopiedNonceRef.current = openReq.nonce;
          void invoke("copy_remote_image_to_clipboard", { url: openReq.url })
            .then(() => toast.success("Copied to clipboard", { duration: 1500 }))
            .catch((e) => console.error("copy on open failed:", e));
        }
      } catch {
        if (cancelled) return;
        if (openReq.url) {
          activeSource.current = null;
          setLoadError("Failed to download screenshot from Firebase");
          return;
        }
        img.crossOrigin = "anonymous";
        img.src = convertFileSrc(openReq.localPath || imagePath);
      }
    })();

    return () => {
      cancelled = true;
      img.onload = null;
      img.onerror = null;
      // The decoded HTMLImageElement keeps its bitmap after revoke; only a
      // fresh load of the dead URL would fail, which never happens here.
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (trimmedUrl) URL.revokeObjectURL(trimmedUrl);
    };
  }, [openReq, pendingOriginal]);

  const finishEditing = useCallback(async () => {
    const next = nextImageRef.current;
    if (next) openImage(next);
    else await closeEditor();
  }, [closeEditor, openImage]);

  // Save handler — persists to the save dir + clipboard, notifies the main
  // window, then hides this one (was EditorOnlyApp's onSave + destroy).
  const handleSave = useCallback(async () => {
    if (!screenshotImage || isSaving || isCopying) return;

    finishActiveText();
    setIsSaving(true);
    const session = saveSessionRef.current;
    const snapshot = editorSnapshot(useEditorStore.getState());
    try {
      const highQualityCanvas = await renderHighQualityCanvas(snapshot.annotations);
      if (!highQualityCanvas) return;

      if (session !== saveSessionRef.current) return;
      await persistRef.current!(session, highQualityCanvas, makeOptimisticThumbnail(highQualityCanvas));
      if (session !== saveSessionRef.current) return;
      useEditorStore.getState().markSaved(snapshot);
      if (!hasUnsavedEdits(useEditorStore.getState())) await finishEditing();
    } catch (err) {
      if (session !== saveSessionRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setLoadError(`Failed to save: ${msg}`);
      toast.error("Failed to save image", { description: msg, duration: 5000 });
    } finally {
      if (session === saveSessionRef.current) setIsSaving(false);
    }
  }, [screenshotImage, annotations, renderHighQualityCanvas, isSaving, isCopying, finishEditing]);

  // Copy commits the full rendered editor result too. This keeps the rail and
  // Firebase on the exact image placed on the clipboard, including every
  // annotation/effect—not only crops or explicit Save clicks.
  const handleCopy = useCallback(async () => {
    if (!screenshotImage || isSaving || isCopying) return;
    
    finishActiveText();
    setIsCopying(true);
    const session = saveSessionRef.current;
    const snapshot = editorSnapshot(useEditorStore.getState());
    try {
      const highQualityCanvas = await renderHighQualityCanvas(snapshot.annotations);
      
      if (!highQualityCanvas) return;

      if (session !== saveSessionRef.current) return;
      await persistRef.current!(session, highQualityCanvas, makeOptimisticThumbnail(highQualityCanvas));
      if (session !== saveSessionRef.current) return;
      useEditorStore.getState().markSaved(snapshot);
      
      toast.success("Screenshot copied to clipboard!", {
        duration: 2000,
      });
    } catch (err) {
      if (session !== saveSessionRef.current) return;
      const errorMessage = err instanceof Error ? err.message : String(err);
      setLoadError(`Failed to copy: ${errorMessage}`);
      toast.error("Failed to copy", {
        description: errorMessage,
        duration: 3000,
      });
    } finally {
      if (session === saveSessionRef.current) setIsCopying(false);
    }
  }, [screenshotImage, annotations, renderHighQualityCanvas, isSaving, isCopying]);

  const handleOCRFullImage = useCallback(async () => {
    if (!screenshotImage || isOCRProcessing) return;
    setIsOCRProcessing(true);
    const session = saveSessionRef.current;
    try {
      const hq = await renderHighQualityCanvas(annotations);
      if (!hq || session !== saveSessionRef.current) return;
      const { recognizeTextFromCanvas } = await import("@/lib/ocr");
      if (session !== saveSessionRef.current) return;
      const text = await recognizeTextFromCanvas(hq);
      if (session !== saveSessionRef.current) return;
      setOcrResults(text);
      setShowOCRDialog(true);
    } catch (err) {
      if (session !== saveSessionRef.current) return;
      toast.error("OCR failed", {
        description: err instanceof Error ? err.message : String(err),
        duration: 5000,
      });
    } finally {
      if (session === saveSessionRef.current) setIsOCRProcessing(false);
    }
  }, [screenshotImage, annotations, renderHighQualityCanvas, isOCRProcessing]);

  // Annotation handlers
  const handleAnnotationAdd = useCallback((annotation: Annotation) => {
    actions.addAnnotation(annotation);
    setSelectedAnnotation(annotation);
    setSelectedTool("select");
  }, [actions]);

  const handleAnnotationUpdate = useCallback((annotation: Annotation) => {
    actions.updateAnnotation(annotation);
    setSelectedAnnotation(annotation);
  }, [actions]);

  const handleAnnotationDelete = useCallback((id: string) => {
    actions.deleteAnnotation(id);
    setSelectedAnnotation((prev) => prev?.id === id ? null : prev);
  }, [actions]);

  const handleDeleteSelected = useCallback(() => {
    if (selectedAnnotation) {
      handleAnnotationDelete(selectedAnnotation.id);
    }
  }, [selectedAnnotation, handleAnnotationDelete]);

  // Color picker — sets the color for new shapes and recolors the selected one.
  const handleColorChange = useCallback((hex: string) => {
    setActiveColor(hex);
    if (selectedAnnotation) {
      const updated = {
        ...selectedAnnotation,
        fill: { ...selectedAnnotation.fill, hex },
        border: { ...selectedAnnotation.border, color: { ...selectedAnnotation.border.color, hex } },
      } as Annotation;
      actions.updateAnnotation(updated);
      setSelectedAnnotation(updated);
    }
  }, [selectedAnnotation, actions]);

  // Crop — rect is in preview-pixel coordinates. Two outputs from the same rect:
  //   1. EXPORT: composite WITH annotations baked → saved to folder + clipboard.
  //   2. BASE:   composite WITHOUT annotations → the new editing image, with the
  //      annotation objects offset so they stay editable over the cropped base.
  // Both canvases share the preview's dimensions, so the rect maps 1:1.
  const handleCrop = useCallback(async (rect: { x: number; y: number; width: number; height: number }) => {
    if (!previewImage || !screenshotImage) return;

    const sx = Math.max(0, Math.round(rect.x));
    const sy = Math.max(0, Math.round(rect.y));
    const sw = Math.min(previewImage.width - sx, Math.round(rect.width));
    const sh = Math.min(previewImage.height - sy, Math.round(rect.height));
    if (sw < 1 || sh < 1) return;

    const cropTo = (source: CanvasImageSource) => {
      const canvas = document.createElement("canvas");
      canvas.width = sw;
      canvas.height = sh;
      canvas.getContext("2d")!.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
      return canvas;
    };
    const session = saveSessionRef.current;
    const newBase = cropTo(previewImage);
    // Snapshot export before changing editor state. Annotations stay editable
    // on the new base; only the saved output has them baked in.
    const baked = annotations.length ? await renderHighQualityCanvas(annotations) : null;
    if (session !== saveSessionRef.current || (annotations.length && !baked)) return;
    const exported = baked ? cropTo(baked) : newBase;
    useEditorStore.getState().crop(newBase, annotations.map((a) => offsetAnnotation(a, -sx, -sy)));
    setSelectedAnnotation(null);
    setSelectedTool("select");
    const snapshot = editorSnapshot(useEditorStore.getState());
    try {
      await persistRef.current!(session, exported, makeOptimisticThumbnail(exported));
      if (session !== saveSessionRef.current) return;
      useEditorStore.getState().markSaved(snapshot);
      toast.success("Cropped screenshot saved & copied", { duration: 2000 });
    } catch (err) {
      if (session === saveSessionRef.current) {
        toast.error("Failed to save crop", { description: String(err), duration: 5000 });
      }
    }
  }, [previewImage, screenshotImage, annotations, renderHighQualityCanvas]);

  const requestClose = useCallback(() => {
    finishActiveText();
    if (hasUnsavedEdits(useEditorStore.getState())) {
      setShowCloseConfirm(true);
    } else {
      void closeEditor();
    }
  }, [closeEditor]);

  const handleDiscardAndClose = useCallback(() => {
    setShowCloseConfirm(false);
    void finishEditing();
  }, [finishEditing]);

  const handleSaveAndClose = useCallback(() => {
    setShowCloseConfirm(false);
    handleSave();
  }, [handleSave]);

  // Crops and annotations share one chronological history.
  const handleUndo = useCallback(() => {
    actions.undo();
    setSelectedAnnotation(null);
  }, [actions]);

  const handleRedo = useCallback(() => {
    actions.redo();
    setSelectedAnnotation(null);
  }, [actions]);

  // Delete annotation with keyboard
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || showCloseConfirm || showOCRDialog || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }
      
      if (e.key === "Delete" || e.key === "Backspace") {
        if (selectedAnnotation) {
          e.preventDefault();
          handleAnnotationDelete(selectedAnnotation.id);
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [selectedAnnotation, handleAnnotationDelete, showCloseConfirm, showOCRDialog]);

  // Keyboard shortcuts for save/copy/undo/redo
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (openReq.readOnly) {
        if (e.key === "Escape") requestClose();
        return;
      }
      if (e.target instanceof HTMLTextAreaElement && e.target.hasAttribute("data-annotation-input") &&
          (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave();
        return;
      }
      // Skip if typing in input fields
      if (e.defaultPrevented || showCloseConfirm || showOCRDialog || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }

      const key = e.key.toLowerCase();
      // Save: Cmd+S
      if ((e.metaKey || e.ctrlKey) && key === "s") {
        e.preventDefault();
        if (imageLoaded && !isSaving && !isCopying) {
          handleSave();
        }
      }
      // Copy: Cmd+Shift+C
      if ((e.metaKey || e.ctrlKey) && key === "c" && e.shiftKey) {
        e.preventDefault();
        if (imageLoaded && !isSaving && !isCopying) {
          handleCopy();
        }
      }
      // Undo: Cmd+Z
      if ((e.metaKey || e.ctrlKey) && key === "z" && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      }
      // Redo: Cmd+Shift+Z or Cmd+Y
      if ((e.metaKey || e.ctrlKey) && ((key === "z" && e.shiftKey) || key === "y")) {
        e.preventDefault();
        handleRedo();
      }
      // Cancel: Escape
      if (e.key === "Escape") {
        requestClose();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [imageLoaded, isSaving, isCopying, handleSave, handleCopy, handleUndo, handleRedo, requestClose, showCloseConfirm, showOCRDialog, openReq.readOnly]);


  return (
    <div className="flex flex-col h-dvh w-dvw bg-background text-foreground overflow-hidden">
      <div ref={toolbarRef} data-tauri-drag-region className="shrink-0 bg-card">
        {openReq.readOnly ? <div className="flex h-11 items-center gap-3 pl-[88px] text-sm text-muted-foreground" data-tauri-drag-region>
          Screenshot preview
          {pendingOriginal && !error && <span role="status">Loading full-resolution image…</span>}
        </div> : <AnnotationToolbar
          zoomHostRef={setZoomHost}
          selectedTool={selectedTool}
          onToolSelect={setSelectedTool}
          onUndo={handleUndo}
          onRedo={handleRedo}
          canUndo={canUndo}
          canRedo={canRedo}
          onDelete={selectedAnnotation ? handleDeleteSelected : undefined}
          onExtractText={handleOCRFullImage}
          isExtracting={isOCRProcessing}
          onSave={handleSave}
          isSaving={isSaving}
          hasChanges={hasChanges || hasTextDraft}
          color={activeColor}
          onColorChange={handleColorChange}
        />}
      </div>

      <div className="flex-1 flex items-center justify-center min-w-0 min-h-0 overflow-hidden">
        {openReq.readOnly && screenshotImage && imageLoaded && "src" in screenshotImage ? (
          <img className="size-full object-contain" src={screenshotImage.src} alt="Screenshot preview" />
        ) : previewImage && !awaitingPreview && !openReq.readOnly ? (
          <AnnotationCanvas
            key={openReq.nonce}
            zoomHost={zoomHost}
            annotations={annotations}
            selectedAnnotation={selectedAnnotation}
            selectedTool={selectedTool}
            previewImage={previewImage}
            showTransparencyGrid={false}
            activeColor={activeColor}
            onTextDirty={setHasTextDraft}
            onTextEditStart={() => setSelectedTool("select")}
            onAnnotationAdd={handleAnnotationAdd}
            onAnnotationUpdate={handleAnnotationUpdate}
            onAnnotationSelect={setSelectedAnnotation}
            onAnnotationDelete={handleAnnotationDelete}
            onCrop={handleCrop}
          />
        ) : error ? (
          <div role="alert" className="space-y-2 text-center text-destructive p-5">
            <p className="mb-2 text-base font-medium text-balance">Could not load image</p>
            <p className="text-muted-foreground text-sm text-pretty">{error}</p>
            {loadError && <Button variant="outline" onClick={() => setOpenReq(req => ({ ...req, nonce: req.nonce + 1 }))}>Try again</Button>}
          </div>
        ) : openReq.previewUrl ? (
          <img className="size-full object-contain" src={openReq.previewUrl} alt="Screenshot preview" />
        ) : imageLoaded ? (
          <div role="status" className="text-muted-foreground text-base text-pretty">Generating preview...</div>
        ) : (
          <div role="status" className="text-muted-foreground text-base text-pretty">Loading image...</div>
        )}
        <canvas ref={canvasRef} style={{ display: "none" }} />
      </div>
      <OCRResultsDialog
        open={showOCRDialog}
        onOpenChange={setShowOCRDialog}
        text={ocrResults}
      />
      <Dialog open={showCloseConfirm} onOpenChange={(open) => { if (!open) nextImageRef.current = null; setShowCloseConfirm(open); }}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>Unsaved changes</DialogTitle>
            <DialogDescription>
              Save your changes before leaving this screenshot?
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="ghost" onClick={() => { nextImageRef.current = null; setShowCloseConfirm(false); }}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleDiscardAndClose}>
              Discard
            </Button>
            <Button onClick={handleSaveAndClose} disabled={isSaving}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
