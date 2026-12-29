import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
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

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("folds the shelf only after the preview window opens, without waiting for idle", async () => {
  let finish!: () => void;
  open.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const pending = row().onEdit("/Desktop/fixture.png");
  await act(async () => {});
  expect(open).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await act(async () => { finish(); await pending; });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});

it("leaves the row available for retry if opening the preview fails", async () => {
  open.mockRejectedValueOnce(new Error("Editor unavailable"));
  await act(async () => row().onEdit("/Desktop/fixture.png"));
  expect(open).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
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

it("reverses a brief pass over the notch and leaves a held drag alone", async () => {
  await act(async () => row().onToggleCollapsed());
  vi.mocked(invoke).mockClear();
  await act(async () => { hover("icon"); hover("outside"); });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", expanded);
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
  vi.mocked(invoke).mockClear();
  await act(async () => row().onToggleCollapsed());
  hover("row");
  row().onDragStateChange(true);
  vi.mocked(invoke).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  hover("outside");
  await advance(250);
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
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


it("does not immediately reverse a hover open when the same gesture ends in a tap", async () => {
  await act(async () => row().onToggleCollapsed());
  vi.mocked(invoke).mockClear();
  await act(async () => { hover("icon"); });
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", expanded);
  const tap = () => row().onToggleCollapsed(new Event("syncshot-rail-pill"));
  await act(async () => tap());
  expect(invoke).not.toHaveBeenCalledWith("set_rail_frame", frame);
  await act(async () => tap());
  expect(invoke).toHaveBeenCalledWith("set_rail_frame", frame);
});
