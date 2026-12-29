import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useSyncStore } from "@/stores/syncStore";
import App from "./App";

const { shelf, open } = vi.hoisted(() => ({ shelf: vi.fn(), open: vi.fn() }));
vi.mock("./components/ScreenshotThumbnail", () => ({
  ScreenshotThumbnail: (props: unknown) => { shelf(props); return null; },
}));
vi.mock("@/lib/sync/engine", () => ({ startSyncEngine: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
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

it("closes immediately after leaving a row that was only browsed", async () => {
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
