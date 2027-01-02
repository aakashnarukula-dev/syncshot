import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { toast } from "sonner";
import { cloudScreenshotPath } from "@/lib/sync/order";
import type { ScreenshotDoc } from "@/lib/sync/types";
import { incomingScreenshotSaved, useSyncStore } from "@/stores/syncStore";
import App from "./App";

const { shelf, open } = vi.hoisted(() => ({ shelf: vi.fn(), open: vi.fn() }));
vi.mock("./components/ScreenshotThumbnail", () => ({
  ScreenshotThumbnail: (props: unknown) => { shelf(props); return null; },
}));
const { autoCopy, callbacks } = vi.hoisted(() => ({
  autoCopy: vi.fn(),
  callbacks: new Map<string, (event: { payload: unknown }) => unknown>(),
}));
vi.mock("@/lib/license", () => ({ loadLicenseStatus: async () => ({ state: "licensed", key: "owner" }) }));
vi.mock("@/lib/sync/screenshots", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/sync/screenshots")>()),
  copyScreenshotToClipboard: autoCopy,
  publishScreenshot: async () => true,
}));
vi.mock("@/lib/sync/engine", () => ({
  startSyncEngine: vi.fn(), getDevice: () => ({ uid: "owner" }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, callback: (event: { payload: unknown }) => unknown) => {
    callbacks.set(event, callback);
    return () => { if (callbacks.get(event) === callback) callbacks.delete(event); };
  },
  emitTo: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-global-shortcut", () => ({ register: vi.fn(), unregister: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/plugin-store", () => ({
  Store: { load: async () => ({ onKeyChange: async () => () => {}, get: async () => undefined }) },
}));

const frame = { width: 40, height: 38, reveal: false };
const row = () => shelf.mock.lastCall![0];

beforeEach(async () => {
  useSyncStore.getState().reset();
  vi.useFakeTimers();
  Object.assign(getCurrentWindow(), {
    onDragDropEvent: async () => () => {},
    onResized: async () => () => {},
  });
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "open_editor_window") return open();
    if (command === "rail_hover_blocks_close") return false;
    return "";
  });
  await act(async () => { render(<App />); });
  await act(async () => row().onToggleCollapsed());
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", { width: 1024, height: 214, reveal: false });
  vi.mocked(invoke).mockClear();
});

afterEach(async () => {
  cleanup();
  await vi.dynamicImportSettled();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("opens the native Preferences window before collapsing the shelf", async () => {
  let finish!: () => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const opening = row().onOpenPreferences();
  expect(invoke).toHaveBeenCalledWith("open_preferences_window");
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await act(async () => { finish(); await opening; });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("opens the preview and closes the shelf two seconds after the action", async () => {
  await act(async () => row().onEdit("/Desktop/fixture.png"));
  expect(open).toHaveBeenCalledOnce();
  await act(async () => { hover("outside"); });
  await advance(1999);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await advance(1);
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("leaves the row available for retry if opening the preview fails", async () => {
  open.mockRejectedValueOnce(new Error("Editor unavailable"));
  await act(async () => row().onEdit("/Desktop/fixture.png"));
  expect(open).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
});

it("upgrades a capture opened while its PNG is still being written", async () => {
  const previewUrl = "data:image/jpeg;base64,YQ==";
  let finish!: (value: { path: string }) => void;
  let announceCapture!: () => void;
  const captureStarted = new Promise<void>(resolve => { announceCapture = resolve; });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "capture_screenshot") {
      (args as { onPreview: { onmessage: (url: string) => void } }).onPreview.onmessage(previewUrl);
      announceCapture();
      return new Promise(resolve => { finish = resolve; });
    }
    if (command === "get_capture_outbox") return "/tmp";
    if (command === "list_screenshots") return [];
    if (command === "prepare_local_drag_image") return "/tmp/retained.png";
    if (command === "request_capture_permission" || command === "file_exists") return true;
    return null;
  });
  await act(async () => { useSyncStore.setState({ uid: "owner", authState: "signedIn" }); });
  await act(async () => {
    void callbacks.get("capture-fullscreen")?.({ payload: null });
    await captureStarted;
  });
  const [stagingPath] = row().paths;
  expect(stagingPath).toMatch(/^syncshot-import:\/\/capture-/);
  await act(async () => { await row().onEdit(stagingPath); });
  const opened = vi.mocked(invoke).mock.calls.find(([command]) => command === "open_editor_window")![1] as {
    requestId: string;
  };
  expect(opened).toMatchObject({ imagePath: stagingPath, previewUrl, readOnly: true });
  expect(opened.requestId).toBeTruthy();
  await act(async () => { callbacks.get("editor-original-request")?.({ payload: { requestId: opened.requestId } }); });
  expect(emitTo).not.toHaveBeenCalled();
  await act(async () => { finish({ path: "/tmp/capture.png" }); await vi.dynamicImportSettled(); });
  await vi.waitFor(() => expect(emitTo).toHaveBeenCalledWith("editor-main", "editor-original-result", {
    requestId: opened.requestId, imagePath: "/tmp/capture.png", localPath: "/tmp/retained.png",
  }));
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "open_editor_window")).toHaveLength(1);
});

it("upgrades a synced thumbnail and cancels a closed preview without requesting a reopen", async () => {
  await act(async () => { useSyncStore.setState({ uid: "owner", authState: "signedIn" }); });
  const item = { id: "shot", sha256: "v1", status: "thumb", preview: "data:image/jpeg;base64,YQ==" } as ScreenshotDoc;
  const path = cloudScreenshotPath(item.id, item.sha256);
  const openPreview = async () => {
    await act(async () => { useSyncStore.getState().setScreenshots([item], false); });
    await act(async () => { await row().onEdit(path); });
    const calls = vi.mocked(invoke).mock.calls.filter(([command]) => command === "open_editor_window");
    const opened = calls[calls.length - 1][1] as { requestId: string };
    expect(opened).toMatchObject({ imagePath: path, previewUrl: item.preview, readOnly: true });
    expect(opened).not.toHaveProperty("imageUrl", item.preview);
    callbacks.get("editor-original-request")?.({ payload: { requestId: opened.requestId } });
    return opened.requestId;
  };
  const requestId = await openPreview();
  const original: ScreenshotDoc = {
    ...item, status: "full", fullPath: "users/owner/screenshots/shot/full.png",
    fullUrl: "https://example.test/original.png",
  };
  await act(async () => { useSyncStore.getState().setScreenshots([original], false); });
  expect(emitTo).toHaveBeenCalledWith("editor-main", "editor-original-result", {
    requestId, imagePath: path, imageUrl: original.fullUrl + "?syncshotVersion=v1",
  });
  const closing = await openPreview();
  callbacks.get("editor-closed")?.({ payload: { requestId: closing } });
  await act(async () => { useSyncStore.getState().setScreenshots([original], false); });
  expect(emitTo).toHaveBeenCalledTimes(1);
});

it("honors the action deadline when deleting the final screenshot", async () => {
  row().onScreenshotAction();
  await advance(220); // The delete animation removes the item before the row closes.
  await act(async () => row().onRemove("/tmp/syncshot-fixture.png"));
  expect(invoke).toHaveBeenCalledWith("delete_file", { path: "/tmp/syncshot-fixture.png" });
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", { ...frame, reveal: true });
  await act(async () => { hover("outside"); });
  await advance(1779);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await advance(1);
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("checks for hover and closes after two seconds of inactivity", async () => {
  await advance(1999);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await advance(1);
  expect(invoke).toHaveBeenCalledWith("rail_hover_blocks_close", { idleMs: 2000 });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

const hover = (detail: "icon" | "row" | "outside") =>
  window.dispatchEvent(new CustomEvent("syncshot-rail-hover", { detail }));
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const expanded = { width: 1024, height: 214, reveal: false };

it("requests the genie on entry without a timer, survives the crossing, then closes on exit", async () => {
  await act(async () => row().onToggleCollapsed());
  vi.mocked(invoke).mockClear();
  await act(async () => { hover("icon"); });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", expanded);
  await act(async () => { hover("row"); });
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await act(async () => { hover("outside"); });
  expect(invoke).toHaveBeenCalledWith("rail_hover_blocks_close", { idleMs: 0 });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("cancels an in-flight exit check when the pointer reaches the row", async () => {
  let finish!: (value: boolean) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
  await act(async () => { hover("outside"); });
  expect(invoke).toHaveBeenCalledWith("rail_hover_blocks_close", { idleMs: 0 });
  await act(async () => { hover("row"); finish(false); });
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
});

it("checks a fast crossing against the expanded frame, even before the resize returns", async () => {
  await act(async () => row().onToggleCollapsed());
  vi.mocked(invoke).mockClear();
  let finish!: () => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(true);
  await act(async () => { hover("icon"); hover("outside"); });
  expect(invoke).not.toHaveBeenCalledWith("rail_hover_blocks_close", { idleMs: 0 });
  await act(async () => { finish(); });
  expect(invoke).toHaveBeenCalledWith("rail_hover_blocks_close", { idleMs: 0 });
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
});

it("does not reopen after a manual close under a stationary pointer", async () => {
  hover("icon");
  await act(async () => row().onToggleCollapsed());
  await advance(200);
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", expanded);
});

it("reverses a brief pass over the notch", async () => {
  await act(async () => row().onToggleCollapsed());
  vi.mocked(invoke).mockClear();
  await act(async () => { hover("icon"); hover("outside"); });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", expanded);
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("keeps the row open during a drag and for two seconds after it ends outside", async () => {
  row().onDragStateChange(true);
  await act(async () => { hover("outside"); });
  await advance(6000);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  row().onDragStateChange(false);
  await advance(1999);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await advance(1);
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("keeps a newer drag open when the previous drag finishes late", async () => {
  row().onDragStateChange(true);
  row().onDragStateChange(true);
  row().onDragStateChange(false);
  await act(async () => { hover("outside"); });
  await advance(5000);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  row().onDragStateChange(false);
  await advance(1999);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await advance(1);
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it.each(["icon", "row"] as const)("keeps the shelf open after returning to the %s after a drop", async (zone) => {
  row().onDragStateChange(true);
  await act(async () => { hover("outside"); });
  row().onDragStateChange(false);
  await advance(1700);
  await act(async () => { hover(zone); });
  // Cancel the drop timer before the native hover check has caught up.
  await advance(300);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await act(async () => { hover("outside"); });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("keeps the shelf open if the pointer returned before the native drop callback", async () => {
  row().onDragStateChange(true);
  await act(async () => { hover("outside"); hover("row"); });
  row().onDragStateChange(false);
  vi.mocked(invoke).mockImplementation(async (command, args) =>
    command === "rail_hover_blocks_close" && (args as { idleMs: number }).idleMs === 0,
  );
  await advance(2000);
  expect(invoke).toHaveBeenCalledWith("rail_hover_blocks_close", { idleMs: 0 });
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
});

it("cancels a pending drop close when the native pointer enters the shelf", async () => {
  row().onDragStateChange(true);
  await act(async () => { hover("outside"); });
  row().onDragStateChange(false);
  let finish!: (hovered: boolean) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
  await advance(2000);
  expect(invoke).toHaveBeenCalledWith("rail_hover_blocks_close", { idleMs: 0 });
  await act(async () => { hover("row"); finish(false); });
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
});

it("restarts for another action and ignores browsing when an action owns the timer", async () => {
  row().onScreenshotAction();
  await advance(1000);
  row().onScreenshotAction();
  await advance(1999);
  row().onActivity();
  await act(async () => { hover("outside"); });
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await advance(1);
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it.each(["screenshots", "clipboard"] as const)("holds %s for exactly two seconds after one sideways scroll", async view => {
  await act(async () => row().onColumnViewChange(view));
  expect(row().columnView).toBe(view);
  row().onHorizontalScroll();
  await act(async () => { hover("outside"); });
  await advance(1999);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await advance(1);
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("restarts the hold on each scroll without letting ordinary pointer movement extend it", async () => {
  row().onHorizontalScroll();
  await advance(1700);
  row().onHorizontalScroll();
  await advance(1999);
  row().onActivity();
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await advance(1);
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("closes immediately after hovering without scrolling", async () => {
  await act(async () => { hover("row"); });
  row().onActivity();
  await act(async () => { hover("outside"); });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("does not collapse an action if an exit check was already in flight", async () => {
  let finish!: (hovered: boolean) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
  await act(async () => { hover("outside"); });
  row().onScreenshotAction();
  await act(async () => { finish(false); });
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await advance(2000);
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("ignores a late editor response after the user reopens the row", async () => {
  let finish!: () => void;
  open.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const pending = row().onEdit("/Desktop/fixture.png");
  await act(async () => {});
  await act(async () => row().onToggleCollapsed());
  await act(async () => row().onToggleCollapsed());
  vi.mocked(invoke).mockClear();
  await act(async () => { finish(); await pending; });
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
});

it("waits through a slow copy and closes two seconds after the last clipboard write", async () => {
  const finishImage = row().onCopyStart();
  const finishLink = row().onCopyStart();
  await act(async () => { hover("outside"); });
  await advance(6000);
  finishLink();
  await advance(2500);
  finishImage();
  await advance(1999);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await advance(1);
  expect(invoke).toHaveBeenCalledWith("rail_hover_blocks_close", { idleMs: 0 });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("protects the copy confirmation on early exit and resumes hover on return", async () => {
  const finish = row().onCopyStart();
  await advance(1500);
  finish();
  await act(async () => { hover("row"); hover("outside"); });
  await advance(1900);
  await act(async () => { hover("row"); });
  vi.mocked(invoke).mockImplementation(async command => command === "rail_hover_blocks_close");
  await advance(2500);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  vi.mocked(invoke).mockResolvedValue(false);
  await act(async () => { hover("outside"); });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("does not let a late copy pin a reopened shelf", async () => {
  const finish = row().onCopyStart();
  await act(async () => row().onToggleCollapsed());
  await act(async () => row().onToggleCollapsed());
  vi.mocked(invoke).mockClear();
  finish();
  await act(async () => { hover("outside"); });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("ignores an outdated pointer check if the user returns at the copy deadline", async () => {
  const finish = row().onCopyStart();
  finish();
  let respond!: (inside: boolean) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise<boolean>(resolve => { respond = resolve; }));
  await advance(2000);
  await act(async () => { hover("row"); respond(false); });
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await act(async () => { hover("outside"); });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it.each(["screenshots", "clipboard"] as const)("never collapses %s under a stationary pointer after scrolling", async view => {
  await act(async () => { row().onColumnViewChange(view); hover("row"); });
  let inside = true;
  vi.mocked(invoke).mockImplementation(async cmd => cmd === "rail_hover_blocks_close" && inside);
  row().onHorizontalScroll();
  await advance(6000);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  expect(invoke).toHaveBeenCalledWith("rail_hover_blocks_close", { idleMs: 0 });
  inside = false;
  await act(async () => { hover("outside"); });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("keeps an action open after re-entry even if the first pointer sample fails", async () => {
  row().onScreenshotAction();
  await act(async () => { hover("outside"); hover("row"); });
  vi.mocked(invoke).mockRejectedValueOnce(new Error("Native sample unavailable"));
  await advance(2000);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await act(async () => { hover("outside"); });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("confirms a received screenshot on its versioned tile only after the guarded clipboard write", async () => {
  const item = { id: "phone", sha256: "v1" } as ScreenshotDoc;
  const path = cloudScreenshotPath(item.id, item.sha256);
  const success = vi.spyOn(toast, "success");
  let finish!: (result: boolean) => void;
  autoCopy.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
  vi.mocked(invoke).mockImplementation(async name => name === "clipboard_revision" ? 42 : false);
  try {
    await act(async () => { useSyncStore.setState({ uid: "owner" }); });
    await act(async () => { incomingScreenshotSaved(item, path); await vi.dynamicImportSettled(); });
    expect(autoCopy).toHaveBeenCalledWith(path, 42);
    expect(row().autoCopiedPath).toBeUndefined();
    expect(invoke).not.toHaveBeenCalledWith("show_image_copied");
    await act(async () => { finish(true); });
    expect(success).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("show_image_copied");
    expect(row().autoCopiedPath).toBe(path);
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(row().autoCopiedPath).toBeUndefined();
  } finally {
    success.mockRestore();
  }
});

it("skips feedback for a changed clipboard or a copy completing after an account switch", async () => {
  const item = { id: "phone", sha256: "v1" } as ScreenshotDoc;
  const path = cloudScreenshotPath(item.id, item.sha256);
  vi.mocked(invoke).mockImplementation(async name => name === "clipboard_revision" ? 11 : false);
  const success = vi.spyOn(toast, "success");
  try {
    await act(async () => { useSyncStore.setState({ uid: "owner" }); });
    autoCopy.mockResolvedValueOnce(false);
    await act(async () => { incomingScreenshotSaved(item, path); await vi.dynamicImportSettled(); });
    expect(row().autoCopiedPath).toBeUndefined();
    let finish!: (result: boolean) => void;
    autoCopy.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    await act(async () => { incomingScreenshotSaved(item, path); await vi.dynamicImportSettled(); });
    await act(async () => { useSyncStore.setState({ uid: "next" }); finish(true); });
    expect(success).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("show_image_copied");
    expect(row().autoCopiedPath).toBeUndefined();
  } finally {
    success.mockRestore();
  }
});
