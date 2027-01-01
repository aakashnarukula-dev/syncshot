import { toast } from "sonner";
import { invoke } from "@tauri-apps/api/core";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { startDragMock, prepareDragMock, releaseDragMock } = vi.hoisted(() => ({
  startDragMock: vi.fn().mockResolvedValue(undefined),
  prepareDragMock: vi.fn((path: string, _transfer?: { signal: AbortSignal; onProgress: (n: number) => void }) => Promise.resolve({ path, temporary: false })),
  releaseDragMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/thumbCache", () => ({
  dropThumb: vi.fn(),
  peekInlineThumb: vi.fn(),
  requestRemoteThumbUrl: vi.fn(() => ({ promise: Promise.resolve(null), release: vi.fn(), prioritize: vi.fn() })),
  getCachedThumbUrl: vi.fn(() => "data:image/png;base64,iVBORw0KGgo="),
  requestThumbUrl: vi.fn(() => ({
    promise: Promise.resolve(null),
    release: vi.fn(),
    prioritize: vi.fn(),
  })),
}));

vi.mock("@crabnebula/tauri-plugin-drag", () => ({
  startDrag: startDragMock,
}));

const { copyScreenshotToClipboard, downloadScreenshotToDownloads } = vi.hoisted(() => ({
  copyScreenshotToClipboard: vi.fn().mockResolvedValue(true),
  downloadScreenshotToDownloads: vi.fn().mockResolvedValue("/Users/test/Downloads/shot.png"),
}));
vi.mock("@/lib/sync/screenshots", () => ({
  findDocForCachePath: vi.fn(() => null),
  copyScreenshotToClipboard,
  setScreenshotPinned: vi.fn().mockResolvedValue(undefined),
  shareScreenshotLink: vi.fn().mockResolvedValue("https://example.test/shot"),
  downloadScreenshotToDownloads,
  prepareScreenshotDragSource: prepareDragMock,
  receivedCacheName: () => "older.png",
  resolveScreenshotFullImageUrl: (item: { fullUrl: string }) => Promise.resolve(item.fullUrl),
  releaseScreenshotDragSource: releaseDragMock,
}));

vi.mock("@/lib/sync/engine", () => ({ getDevice: () => ({ id: "fixture" }) }));
vi.mock("@/lib/sync/clipboard", () => ({ setLocalClipboard: vi.fn() }));

import { ScreenshotThumbnail, ThumbnailItem } from "./ScreenshotThumbnail";
import { cloudScreenshotPath } from "@/lib/sync/order";
import { useSyncStore } from "@/stores/syncStore";
import type { ClipboardDoc, ScreenshotDoc } from "@/lib/sync/types";
import { prepareScreenshotDragSource } from "@/lib/sync/screenshots";

const columnProps = {
  paths: [] as string[],
  isCollapsed: false,
  columnView: "screenshots" as const,
  onColumnViewChange: vi.fn(),
  onAddImage: vi.fn(),
  onOpenPreferences: vi.fn(),
  onEdit: vi.fn(),
  onRemove: vi.fn(),
  onToggleCollapsed: vi.fn(),
};

describe("ScreenshotThumbnail shelf", () => {
  beforeEach(() => expect(prepareScreenshotDragSource).toBe(prepareDragMock));
  afterEach(async () => {
    // A measured viewport starts lazy preloads. Drain them before the next
    // test changes the drag mocks or the screenshot store.
    await vi.dynamicImportSettled();
  });

  it("shows the phone preview before the original arrives and enables drag after staging", async () => {
    const item: ScreenshotDoc = {
      id: "phone-shot", sha256: "fixture", createdAt: 1, device: {
        uid: "fixture", deviceId: "phone", name: "Android", platform: "android",
      },
      width: 1440, height: 3088, bytes: 467086, mime: "image/jpeg",
      status: "thumb", preview: "data:image/png;base64,iVBORw0KGgo=",
      thumbPath: "phone/thumb.webp", fullPath: "phone/full.jpg",
    };
    prepareDragMock.mockClear();
    useSyncStore.getState().setScreenshots([item], false);
    const view = render(<ThumbnailItem path={cloudScreenshotPath(item.id, item.sha256)}
      warmDrag readOnly={false} onEdit={vi.fn()} onRemove={vi.fn()} />);
    const image = view.getByRole("button", { name: "Open screenshot" });
    expect(view.getByAltText("Screenshot preview")).toHaveAttribute("src", item.preview);
    expect(image).not.toHaveStyle({ filter: "blur(4px)" });
    expect(view.getByText("Syncing original")).toHaveAttribute("role", "status");
    expect(image).toHaveAttribute("data-drag-disabled", "true");
    expect(prepareDragMock).not.toHaveBeenCalled();
    act(() => useSyncStore.getState().setScreenshots([{ ...item, status: "full" }], false));
    await waitFor(() => expect(image).not.toHaveAttribute("data-drag-disabled"));
    expect(view.queryByText("Syncing original")).toBeNull();
    view.unmount();
    useSyncStore.getState().setScreenshots([], false);
  });

  it("opens Preferences from the gear just before Add image", () => {
    const openPreferences = vi.fn();
    const view = render(<ScreenshotThumbnail {...columnProps} onOpenPreferences={openPreferences} />);
    const gear = view.getByRole("button", { name: "Preferences" });
    expect(gear.nextElementSibling).toBe(view.getByRole("button", { name: "Add image" }));
    expect(gear).toHaveAttribute("title", "Preferences");
    fireEvent.click(gear);
    expect(openPreferences).toHaveBeenCalledOnce();
  });

  it("passes the selected image to the uploader and permits reselecting it", () => {
    const onAddImage = vi.fn();
    const view = render(<ScreenshotThumbnail {...columnProps} onAddImage={onAddImage} />);
    const input = view.getByLabelText("Choose image") as HTMLInputElement;
    const file = new File(["png"], "manual.png", { type: "image/png" });

    expect(view.getByRole("button", { name: "Add image" })).toBeTruthy();
    fireEvent.change(input, { target: { files: [file] } });

    expect(onAddImage).toHaveBeenCalledWith(file);
    expect(input.value).toBe("");
  });

  it("ignores pointer clicks and accepts keyboard activation once", () => {
    const toggle = vi.fn();
    const view = render(<ScreenshotThumbnail {...columnProps} isCollapsed onToggleCollapsed={toggle} />);
    const pill = view.getByRole("button", { name: "Show screenshots" });
    fireEvent.pointerDown(pill, { button: 0 });
    fireEvent.click(pill, { detail: 1 });
    expect(toggle).not.toHaveBeenCalled();
    fireEvent.click(pill, { detail: 0 });
    expect(toggle).toHaveBeenCalledOnce();
  });

  it("Escape immediately collapses an empty rail", () => {
    const onToggleCollapsed = vi.fn();
    render(<ScreenshotThumbnail {...columnProps} onToggleCollapsed={onToggleCollapsed} />);
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(window, { key: "Escape", repeat: true });
    expect(onToggleCollapsed).toHaveBeenCalledOnce();
  });

  it("closes on keyboard activation without delay when Reduce Motion is enabled", () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));
    try {
      const toggle = vi.fn();
      const view = render(<ScreenshotThumbnail {...columnProps} onToggleCollapsed={toggle} />);
      fireEvent.click(view.getByRole("button", { name: "Hide screenshots" }), { detail: 0 });
      expect(toggle).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });

  it("uses sideways gestures over the row and header without translating vertical scroll", () => {
    const toggle = vi.fn();
    const paths = Array.from({ length: 8 }, (_, i) => `/managed/shot-${i}.png`);
    const hold = vi.fn();
    const view = render(<ScreenshotThumbnail {...columnProps} paths={paths} onToggleCollapsed={toggle} onHorizontalScroll={hold} />);
    const scroller = view.container.querySelector<HTMLElement>("[data-thumb-scroll]")!;
    Object.defineProperties(scroller, { clientWidth: { value: 600 }, scrollWidth: { value: 1600 } });
    scroller.scrollLeft = 200;
    fireEvent.wheel(scroller, { deltaY: 105 });
    fireEvent.wheel(scroller, { deltaY: -60, deltaX: 3 });
    expect(scroller.scrollLeft).toBe(200);
    expect(hold).not.toHaveBeenCalled();
    expect(fireEvent.wheel(scroller, { deltaX: 80, deltaY: 8 })).toBe(false);
    expect(scroller.scrollLeft).toBe(280);
    expect(hold).toHaveBeenCalledOnce();
    fireEvent.wheel(view.getByRole("button", { name: "Screenshots" }), { deltaX: -50 });
    expect(scroller.scrollLeft).toBe(230);
    fireEvent.wheel(scroller, { deltaY: 2, deltaMode: 1, shiftKey: true });
    expect(scroller.scrollLeft).toBe(262);
    fireEvent.wheel(scroller, { deltaX: 45, ctrlKey: true });
    expect(hold).toHaveBeenCalledTimes(3);
    fireEvent.wheel(scroller, { deltaX: 45, cancelable: false });
    expect(hold).toHaveBeenCalledTimes(4);
    expect(scroller.scrollLeft).toBe(262);
    fireEvent.click(view.getByRole("button", { name: "Collapse SyncShot" }));
    expect(toggle).toHaveBeenCalledOnce();
  });

  it("routes a single scroll to Text with Screenshots still mounted and never pages screenshot history", async () => {
    // Resolve the lazy module before measuring the first wheel event.
    await import("./ClipboardX/ClipboardColumnList");
    const previous = useSyncStore.getState().clipboard;
    useSyncStore.setState({ clipboard: [{ id: "clip", text: "Test", createdAt: 1, device: { name: "Mac" } } as ClipboardDoc] });
    const hold = vi.fn();
    const load = vi.fn();
    const view = render(<ScreenshotThumbnail {...columnProps} paths={["/managed/photo.png"]}
      columnView="clipboard" onHorizontalScroll={hold} onLoadMore={load} />);
    try {
      const text = await view.findByRole("list");
      const photos = view.container.querySelector<HTMLElement>('[data-thumb-scroll="screenshots"]')!;
      for (const list of [text, photos]) {
        Object.defineProperties(list, { clientWidth: { value: 600 }, scrollWidth: { value: 1600 } });
      }
      fireEvent.wheel(text, { deltaX: 1 });
      expect(text.scrollLeft).toBe(1);
      expect(hold).toHaveBeenCalledOnce();
      text.scrollLeft = 1000;
      fireEvent.wheel(view.getByRole("button", { name: "Text" }), { deltaX: 30 });
      expect(hold).toHaveBeenCalledTimes(2);
      expect(photos.scrollLeft).toBe(0);
      expect(load).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      useSyncStore.setState({ clipboard: previous });
    }
  });

  it("reveals the new capture after scrolling without jumping on ordinary refreshes", () => {
    const paths = Array.from({ length: 20 }, (_, i) => `/managed/shot-${i}.png`);
    const view = render(<ScreenshotThumbnail {...columnProps} paths={paths} />);
    const scroller = view.container.querySelector<HTMLElement>("[data-thumb-scroll]")!;
    Object.defineProperties(scroller, { clientWidth: { value: 600 }, scrollWidth: { value: 4200 } });
    scroller.scrollLeft = 2020;
    view.rerender(<ScreenshotThumbnail {...columnProps} paths={[...paths]} />);
    expect(scroller.scrollLeft).toBe(2020);
    const next = ["/managed/new.png", ...paths];
    view.rerender(<ScreenshotThumbnail {...columnProps} paths={next} revealPath={next[0]} />);
    expect(scroller.scrollLeft).toBe(0);
    scroller.scrollLeft = 810;
    view.rerender(<ScreenshotThumbnail {...columnProps} paths={[...next]} revealPath={next[0]} />);
    expect(scroller.scrollLeft).toBe(810);
  });

  it("preserves the visible screenshot when a new capture arrives ahead of it", () => {
    const paths = Array.from({ length: 100 }, (_, i) => `/managed/shot-${i}.png`);
    const view = render(<ScreenshotThumbnail {...columnProps} paths={paths} />);
    const scroller = view.container.querySelector<HTMLElement>("[data-thumb-scroll]")!;
    Object.defineProperties(scroller, { clientWidth: { value: 600 }, scrollWidth: { value: 9000 } });
    scroller.scrollLeft = 2050;
    fireEvent.scroll(scroller);
    view.rerender(<ScreenshotThumbnail {...columnProps} paths={["/managed/new.png", ...paths]} />);
    expect(scroller.scrollLeft).toBe(2252);
  });

  it("scrolls forward and back while older thumbnail requests never settle", async () => {
    const { getCachedThumbUrl, requestRemoteThumbUrl } = await import("@/lib/thumbCache");
    const old = Array.from({ length: 10_000 }, (_, i) => ({
      id: `old-${i}`, sha256: "v1", status: "full", fullPath: "original.png",
      thumbUrl: `https://storage.googleapis.com/thumb-${i}.webp`,
    } as ScreenshotDoc));
    const paths = old.map(item => cloudScreenshotPath(item.id, item.sha256));
    const previous = useSyncStore.getState().screenshots;
    vi.mocked(getCachedThumbUrl).mockReturnValue(null);
    const release = vi.fn();
    const prioritize = vi.fn();
    vi.mocked(requestRemoteThumbUrl).mockImplementation(() => ({
      promise: new Promise(() => {}), release, prioritize,
    }));
    prepareDragMock.mockClear();
    useSyncStore.setState({ screenshots: old });
    const view = render(<ScreenshotThumbnail {...columnProps} paths={paths} />);
    try {
      const scroller = view.container.querySelector<HTMLElement>("[data-thumb-scroll]")!;
      Object.defineProperties(scroller, { clientWidth: { value: 600 }, scrollWidth: { value: 2_020_000 } });
      fireEvent.resize(window);
      fireEvent.wheel(scroller, { deltaX: 1_200_000 });
      fireEvent.scroll(scroller);
      expect(scroller.scrollLeft).toBe(1_200_000);
      expect(view.container.querySelectorAll("[data-rail-thumbnail]").length).toBeLessThanOrEqual(10);
      const controls = view.container.querySelectorAll('[aria-label="Copy image"]');
      expect(controls.length).toBeGreaterThan(0);
      expect(controls.length).toBeLessThanOrEqual(4);
      expect(release).toHaveBeenCalled();
      fireEvent.wheel(scroller, { deltaX: -700 });
      fireEvent.scroll(scroller);
      expect(scroller.scrollLeft).toBe(1_199_300);
      fireEvent.wheel(scroller, { deltaX: -1_300_000 });
      fireEvent.scroll(scroller);
      expect(scroller.scrollLeft).toBe(0);
      expect(view.queryByText("Loading screenshot history…")).toBeNull();
      expect(prepareDragMock).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      useSyncStore.setState({ screenshots: previous });
      vi.mocked(getCachedThumbUrl).mockReturnValue("data:image/png;base64,iVBORw0KGgo=");
      vi.mocked(requestRemoteThumbUrl).mockImplementation(() => ({
        promise: Promise.resolve(null), release: vi.fn(), prioritize: vi.fn(),
      }));
    }
  });

  it("keeps pinned shots ahead of a new remote preview and reveals its entire tile", () => {
    const previous = useSyncStore.getState().screenshots;
    const pins = Array.from({ length: 6 }, (_, i) => ({
      id: `pin-${i}`, pinned: true, sha256: "test",
    } as ScreenshotDoc));
    useSyncStore.setState({ screenshots: pins });
    const paths = pins.map(item => cloudScreenshotPath(item.id, item.sha256));
    const view = render(<ScreenshotThumbnail {...columnProps} paths={paths} />);
    try {
      const scroller = view.container.querySelector<HTMLElement>("[data-thumb-scroll]")!;
      Object.defineProperty(scroller, "clientWidth", { value: 600 });
      const remote = cloudScreenshotPath("incoming", "v1");
      view.rerender(<ScreenshotThumbnail {...columnProps} paths={[remote, ...paths]} revealPath={remote} />);
      expect(scroller.scrollLeft).toBe(6 * 202 + 190 - (600 - 24));
    } finally {
      view.unmount();
      useSyncStore.setState({ screenshots: previous });
    }
  });

  it("keeps the reveal when a preview is saved before the window finishes expanding", () => {
    const paths = Array.from({ length: 20 }, (_, i) => `/managed/shot-${i}.png`);
    const view = render(<ScreenshotThumbnail {...columnProps} paths={paths} isCollapsed />);
    const scroller = view.container.querySelector<HTMLElement>("[data-thumb-scroll]")!;
    scroller.scrollLeft = 2020;
    const preview = "syncshot-import://capture-test";
    view.rerender(<ScreenshotThumbnail {...columnProps} paths={[preview, ...paths]} revealPath={preview} />);
    view.rerender(<ScreenshotThumbnail {...columnProps} paths={["/managed/new.png", ...paths]} revealPath={preview} />);
    Object.defineProperty(scroller, "clientWidth", { value: 1024 });
    fireEvent.resize(window);
    expect(scroller.scrollLeft).toBe(0);
  });

  it("reports real rail input without treating a parked pointer as activity", () => {
    const onActivity = vi.fn();
    const view = render(
      <ScreenshotThumbnail
        {...columnProps}
        paths={["/managed/shot.png"]}
        isReadOnly={() => false}
        onActivity={onActivity}
      />,
    );
    const rail = view.container.querySelector(".bs-glass-rail");
    const scroller = view.container.querySelector("[data-thumb-scroll]");

    expect(rail).toBeTruthy();
    expect(scroller).toBeTruthy();
    fireEvent.mouseEnter(rail!);
    fireEvent.pointerMove(rail!, { movementX: 0, movementY: 0 });
    expect(onActivity).not.toHaveBeenCalled();
    fireEvent.pointerMove(rail!, { movementX: 3 });
    fireEvent.pointerDown(rail!);
    fireEvent.keyDown(rail!, { key: "ArrowDown" });
    fireEvent.wheel(rail!, { deltaY: 12 });
    fireEvent.scroll(scroller!);
    expect(onActivity).toHaveBeenCalledTimes(5);
  });
});

describe("ThumbnailItem", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    startDragMock.mockClear();
    prepareDragMock.mockClear();
    releaseDragMock.mockClear();
  });

  it("paints a late history hint on a mounted tile before the remote thumbnail arrives", async () => {
    const { getCachedThumbUrl, peekInlineThumb, requestRemoteThumbUrl } = await import("@/lib/thumbCache");
    const previous = useSyncStore.getState().screenshots;
    const item = { id: "late-hint", sha256: "v1", status: "full", fullPath: "full.png",
      thumbUrl: "https://storage.googleapis.com/preview.webp" } as ScreenshotDoc;
    useSyncStore.setState({ screenshots: [item] });
    vi.mocked(getCachedThumbUrl).mockReturnValue(null);
    const pending = { promise: new Promise<null>(() => {}), release: vi.fn(), prioritize: vi.fn() };
    vi.mocked(requestRemoteThumbUrl).mockReturnValueOnce(pending).mockReturnValueOnce(pending);
    const view = render(<ThumbnailItem path={cloudScreenshotPath(item.id, item.sha256)}
      onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} visible />);
    try {
      expect(view.container.querySelector(".rail-shimmer")).toBeTruthy();
      const hint = "data:image/png;base64,iVBORw0KGgo=";
      vi.mocked(peekInlineThumb).mockReturnValue(hint);
      act(() => useSyncStore.setState({ screenshots: [{ ...item }] }));
      expect(view.container.querySelector(".rail-shimmer")).toBeNull();
      expect(view.container.querySelector("img")?.getAttribute("src")).toBe(hint);
    } finally {
      view.unmount();
      vi.mocked(peekInlineThumb).mockReset();
      vi.mocked(getCachedThumbUrl).mockReturnValue("data:image/png;base64,iVBORw0KGgo=");
      useSyncStore.setState({ screenshots: previous });
    }
  });

  it("shimmers only in view until a remote thumbnail decodes, even while the original stages", async () => {
    const { getCachedThumbUrl, requestRemoteThumbUrl } = await import("@/lib/thumbCache");
    prepareDragMock.mockClear();
    const item = { id: "slow-preview", sha256: "v1", status: "full", fullPath: "full.png",
      thumbUrl: "https://storage.googleapis.com/preview.webp" } as ScreenshotDoc;
    const previous = useSyncStore.getState().screenshots;
    useSyncStore.setState({ screenshots: [item] });
    vi.mocked(getCachedThumbUrl).mockReturnValue(null);
    let resolveThumb!: (url: string) => void;
    const promise = new Promise<string>(resolve => { resolveThumb = resolve; });
    vi.mocked(requestRemoteThumbUrl).mockReturnValueOnce({ promise, release: vi.fn(), prioritize: vi.fn() });
    let resolveOriginal!: (source: { path: string; temporary: boolean }) => void;
    prepareDragMock.mockReturnValueOnce(new Promise(resolve => { resolveOriginal = resolve; }));
    const props = { path: cloudScreenshotPath(item.id, item.sha256), onEdit: vi.fn(), onRemove: vi.fn(), readOnly: false };
    const view = render(<ThumbnailItem {...props} visible={false} />);
    try {
      expect(view.container.querySelector(".rail-shimmer")).toBeNull();
      view.rerender(<ThumbnailItem {...props} visible warmDrag />);
      const placeholder = view.getByRole("img", { name: "Thumbnail loading" });
      expect(placeholder.querySelector(".rail-shimmer")).toBeTruthy();
      expect(placeholder.querySelector("svg")).toBeNull();
      const button = view.getByRole("button", { name: "Open screenshot" });
      expect(button.style.filter).toBe("");
      await waitFor(() => expect(prepareDragMock).toHaveBeenCalledOnce());
      await act(async () => { resolveThumb("blob:thumbnail"); });
      expect(placeholder).toBeInTheDocument();
      expect(view.container.querySelector("canvas")).toBeNull();
      fireEvent.load(view.getByAltText("Screenshot preview"));
      expect(placeholder).not.toBeInTheDocument();
      expect(view.container.querySelector("[data-drag-readiness] canvas")).toBeTruthy();
      expect(button).toHaveAttribute("data-drag-disabled");
      await act(async () => { resolveOriginal({ path: "/managed/image.png", temporary: false }); });
      expect(button).not.toHaveAttribute("data-drag-disabled");
      expect(button).not.toHaveAttribute("aria-busy");
    } finally {
      view.unmount();
      resolveOriginal?.({ path: "/managed/image.png", temporary: false });
      useSyncStore.setState({ screenshots: previous });
      vi.mocked(getCachedThumbUrl).mockReturnValue("data:image/png;base64,iVBORw0KGgo=");
    }
  });

  it("stops shimmering when a preview genuinely fails and keeps its controls", async () => {
    const { getCachedThumbUrl } = await import("@/lib/thumbCache");
    vi.mocked(getCachedThumbUrl).mockReturnValue("blob:broken");
    const view = render(<ThumbnailItem path="/managed/broken.png" onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} />);
    try {
      expect(view.container.querySelector(".rail-shimmer")).toBeTruthy();
      fireEvent.error(view.getByAltText("Screenshot preview"));
      expect(view.getByText("Unavailable")).toBeInTheDocument();
      expect(view.container.querySelector(".rail-shimmer")).toBeNull();
      expect(view.getByRole("button", { name: "Delete" })).toBeEnabled();
    } finally {
      view.unmount();
      vi.mocked(getCachedThumbUrl).mockReturnValue("data:image/png;base64,iVBORw0KGgo=");
    }
  });

  it("falls back to the versioned URL after an inline preview fails to decode", async () => {
    const item = { id: "bad", sha256: "abc", thumbUrl: "https://example.test/thumb",
      preview: "data:image/png;base64,iVBORw0KGgo=" } as ScreenshotDoc;
    const previous = useSyncStore.getState().screenshots;
    useSyncStore.setState({ screenshots: [item] });
    const view = render(<ThumbnailItem path={cloudScreenshotPath(item.id, item.sha256)} onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} />);
    try {
      fireEvent.error(view.getByAltText("Screenshot preview"));
      await waitFor(() => expect(view.getByAltText("Screenshot preview").getAttribute("src")).toBe(item.thumbUrl + "?syncshotVersion=abc"));
    } finally {
      view.unmount();
      useSyncStore.setState({ screenshots: previous });
    }
  });

  it("removes Delete while a screenshot is pinned and restores it after unpinning", () => {
    const item: ScreenshotDoc = {
      id: "pinned-shot", sha256: "abc", createdAt: 1000,
      device: { uid: "test", deviceId: "mac", name: "Mac", platform: "mac" },
      width: 10, height: 10, bytes: 123, mime: "image/png", thumbPath: "",
      fullPath: null, status: "thumb", pinned: true,
    };
    const previous = useSyncStore.getState().screenshots;
    useSyncStore.setState({ screenshots: [item] });
    const view = render(<ThumbnailItem path={cloudScreenshotPath(item.id, item.sha256)} onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} />);
    try {
      expect(view.getByRole("button", { name: "Unpin screenshot" })).toBeTruthy();
      expect(view.queryByRole("button", { name: /^Delete$/ })).toBeNull();
      act(() => useSyncStore.setState({ screenshots: [{ ...item, pinned: false }] }));
      const pin = view.getByRole("button", { name: "Pin screenshot" });
      expect(pin.matches("[data-rail-thumbnail] > .rail-action")).toBe(true);
      expect(view.getByRole("button", { name: /^Delete$/ })).toBeTruthy();
    } finally {
      view.unmount();
      useSyncStore.setState({ screenshots: previous });
    }
  });

  it("only warms a cloud original when the pointer rests on its tile", async () => {
    vi.useFakeTimers();
    const view = render(<ThumbnailItem path="syncshot-cloud://old@version" warmDrag
      onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(prepareDragMock).not.toHaveBeenCalled();
    fireEvent.mouseEnter(view.getByAltText("Screenshot preview"));
    await act(async () => { await vi.advanceTimersByTimeAsync(151); });
    expect(prepareDragMock).toHaveBeenCalledOnce();
    view.unmount();
    await act(async () => { await vi.dynamicImportSettled(); });
  });

  it("does not reuse a prepared file when the tile changes to a new image version", async () => {
    const previous = { path: "/tmp/syncshot-drag-old.png", temporary: true };
    const updated = { path: "/tmp/syncshot-drag-updated.png", temporary: true };
    prepareDragMock.mockResolvedValueOnce(previous).mockResolvedValueOnce(updated);
    const props = { onEdit: vi.fn(), onRemove: vi.fn(), readOnly: false };
    const view = render(<ThumbnailItem {...props} path="/managed/previous.png" />);
    const button = view.getByRole("button", { name: "Open screenshot" });
    fireEvent.pointerDown(button, { button: 0 });
    await act(async () => { await vi.dynamicImportSettled(); });
    fireEvent.pointerUp(window);
    view.rerender(<ThumbnailItem {...props} path="/managed/updated.png" />);
    await waitFor(() => expect(releaseDragMock).toHaveBeenCalledWith(previous));
    fireEvent(view.getByRole("button", { name: "Open screenshot" }), new Event("syncshot-start-drag"));
    await waitFor(() => expect(startDragMock).toHaveBeenCalledWith(
      { item: [updated.path], icon: expect.any(String) }, expect.any(Function),
    ));
    startDragMock.mock.calls[0][1]({ result: "Cancelled" });
    await waitFor(() => expect(releaseDragMock).toHaveBeenCalledWith(updated));
    view.unmount();
  });

  it("drags a newly visible tile on its first press, before its preview exists", async () => {
    const { getCachedThumbUrl } = await import("@/lib/thumbCache");
    vi.mocked(getCachedThumbUrl).mockReturnValueOnce(null);
    const view = render(<ThumbnailItem path="/cache/shot_123.png" warmDrag onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} />);
    await waitFor(() => expect(prepareDragMock).toHaveBeenCalledWith("/cache/shot_123.png"));
    const button = view.getByRole("button", { name: "Open screenshot" });
    fireEvent.pointerDown(button, { button: 0, pointerId: 1, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(button, { pointerId: 1, buttons: 1, clientX: 35, clientY: 24 });
    await waitFor(() => expect(startDragMock).toHaveBeenCalledTimes(1));
    view.unmount();
  });

  it("starts drag on the first pointer gesture while unfocused, without a browser dragstart", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const source = { path: "/tmp/syncshot-cloud-one.png", temporary: true };
    prepareDragMock.mockResolvedValueOnce(source);
    const onDragStateChange = vi.fn();
    const onEdit = vi.fn();
    const view = render(
      <ThumbnailItem path="/managed/one.png" onEdit={onEdit} onRemove={vi.fn()} readOnly={false} onDragStateChange={onDragStateChange} />,
    );
    const image = view.getByAltText("Screenshot preview");
    expect(image).toHaveAttribute("draggable", "false");

    fireEvent.pointerDown(image, { button: 0, pointerId: 1, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(image, { pointerId: 1, buttons: 1, clientX: 40, clientY: 20 });
    fireEvent.pointerMove(image, { pointerId: 1, buttons: 1, clientX: 40, clientY: 20 });
    await waitFor(() => expect(startDragMock).toHaveBeenCalledTimes(1));
    expect(startDragMock).toHaveBeenCalledWith(
      { item: [source.path], icon: expect.any(String) }, expect.any(Function),
    );
    expect(releaseDragMock).not.toHaveBeenCalled();
    startDragMock.mock.calls[0][1]({ result: "Cancelled", cursorPos: { x: 1, y: 1 } });
    await waitFor(() => expect(releaseDragMock).toHaveBeenCalledWith(source));
    expect(onDragStateChange.mock.calls).toEqual([[true], [false]]);
    fireEvent.click(image);
    expect(onEdit).not.toHaveBeenCalled();
    view.unmount();
  });

  it("warms image on unfocused hover without requiring a click", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.useFakeTimers();
    const view = render(
      <ThumbnailItem path="/managed/hover.png" onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} />,
    );
    fireEvent.mouseEnter(view.getByAltText("Screenshot preview"));
    await act(async () => { vi.advanceTimersByTime(150); });
    expect(prepareDragMock).toHaveBeenCalledWith("/managed/hover.png");
    expect(startDragMock).not.toHaveBeenCalled();
    view.unmount();
    await act(async () => {});
  });

  it("opens once for a native release when WebKit swallows or duplicates the mouse click", () => {
    const onEdit = vi.fn();
    const view = render(<ThumbnailItem path="/managed/click.png" onEdit={onEdit} onRemove={vi.fn()} readOnly={false} />);
    const tile = view.getByRole("button", { name: "Open screenshot" });
    fireEvent(tile, new Event("syncshot-image-press"));
    fireEvent(tile, new Event("syncshot-image-click"));
    fireEvent.click(tile, { detail: 1 });
    expect(onEdit).toHaveBeenCalledTimes(1);
    fireEvent(tile, new Event("syncshot-image-press"));
    fireEvent.click(tile, { detail: 1 });
    fireEvent(tile, new Event("syncshot-image-click"));
    expect(onEdit).toHaveBeenCalledTimes(2);
  });

  it("keeps a click with small pointer jitter working on first attempt", async () => {
    const onEdit = vi.fn();
    const view = render(
      <ThumbnailItem path="/managed/click.png" onEdit={onEdit} onRemove={vi.fn()} readOnly={false} />,
    );
    const image = view.getByAltText("Screenshot preview");
    fireEvent.pointerDown(image, { button: 0, pointerId: 1, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(image, { pointerId: 1, buttons: 1, clientX: 22, clientY: 21 });
    fireEvent.pointerUp(image, { pointerId: 1 });
    fireEvent.click(image);
    expect(startDragMock).not.toHaveBeenCalled();
    expect(onEdit).toHaveBeenCalledWith("/managed/click.png");
    view.unmount();
    await act(async () => {});
  });

  it("does not start a late drag after mouse release", async () => {
    let resolvePreparation!: (source: { path: string; temporary: boolean }) => void;
    prepareDragMock.mockReturnValueOnce(new Promise((resolve) => { resolvePreparation = resolve; }));
    const view = render(
      <ThumbnailItem path="/managed/slow.png" onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} />,
    );
    const image = view.getByAltText("Screenshot preview");

    fireEvent.pointerDown(image, { button: 0, pointerId: 1, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(image, { pointerId: 1, buttons: 1, clientX: 40, clientY: 20 });
    fireEvent.pointerUp(window);
    resolvePreparation({ path: "/managed/slow.png", temporary: false });
    await act(async () => {});
    expect(startDragMock).not.toHaveBeenCalled();
    // The prepared file stays with the tile for the next press.
    expect(releaseDragMock).not.toHaveBeenCalled();
    view.unmount();
    await waitFor(() => expect(releaseDragMock).toHaveBeenCalled());
  });

  it("starts on the next press when the first was released while preparing", async () => {
    let resolvePreparation!: (source: { path: string; temporary: boolean }) => void;
    prepareDragMock.mockReturnValueOnce(new Promise((resolve) => { resolvePreparation = resolve; }));
    const view = render(
      <ThumbnailItem path="/managed/cold.png" onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} />,
    );
    const image = view.getByAltText("Screenshot preview");

    fireEvent.pointerDown(image, { button: 0, pointerId: 1, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(image, { pointerId: 1, buttons: 1, clientX: 40, clientY: 20 });
    fireEvent.pointerUp(window);

    // Second press arrives while the file is still being prepared.
    fireEvent.pointerDown(image, { button: 0, pointerId: 2, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(image, { pointerId: 2, buttons: 1, clientX: 40, clientY: 20 });
    resolvePreparation({ path: "/managed/cold.png", temporary: false });
    await waitFor(() => expect(startDragMock).toHaveBeenCalledTimes(1));
    expect(prepareDragMock).toHaveBeenCalledTimes(1);
    expect(releaseDragMock).not.toHaveBeenCalled();
    view.unmount();
  });

  it("starts once when AppKit tracks a drag consumed by the scrolling webview", async () => {
    const view = render(<ThumbnailItem path="/managed/scrolled.png" onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} />);
    const button = view.getByRole("button", { name: "Open screenshot" });
    act(() => {
      button.dispatchEvent(new Event("syncshot-start-drag"));
      button.dispatchEvent(new Event("syncshot-start-drag"));
    });
    await waitFor(() => expect(startDragMock).toHaveBeenCalledTimes(1));
    view.unmount();
  });

  it("restores an older original without waiting behind busy network slots", async () => {
    vi.useFakeTimers();
    const previous = useSyncStore.getState();
    const items = ["saved", "busy1", "busy2"].map(id => ({
      id, sha256: "v1", status: "full", device: { uid: "test" }, fullPath: id,
    } as ScreenshotDoc));
    const props = { warmDrag: true, visible: true, onRemove: vi.fn(), onEdit: vi.fn(), readOnly: false };
    const path = (id: string) => cloudScreenshotPath(id, "v1");
    useSyncStore.setState({ uid: "test", screenshots: items });
    vi.mocked(invoke).mockImplementation(async command =>
      command === "stat_file" ? { size: 1024, mtimeMs: 1 } :
      command === "prepare_local_drag_image" ? "/tmp/drag-link.png" : undefined);
    const saved = { path: "/tmp/test-original.png", temporary: true };
    prepareDragMock.mockResolvedValueOnce(saved);
    const first = render(<ThumbnailItem {...props} path={path("saved")} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(75); await vi.dynamicImportSettled(); });
    expect(first.getByRole("button", { name: "Open screenshot" })).not.toHaveAttribute("data-drag-disabled");
    first.unmount();
    await act(async () => { await vi.dynamicImportSettled(); });
    let finish!: (source: typeof saved) => void;
    const busy = new Promise<typeof saved>(resolve => { finish = resolve; });
    prepareDragMock.mockReturnValueOnce(busy).mockReturnValueOnce(busy);
    const view = render(<><ThumbnailItem {...props} path={path("busy1")} /><ThumbnailItem {...props} path={path("busy2")} /></>);
    await act(async () => { await vi.advanceTimersByTimeAsync(75); await vi.dynamicImportSettled(); });
    expect(prepareDragMock).toHaveBeenCalledTimes(3);
    const again = render(<ThumbnailItem {...props} path={path("saved")} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const button = again.container.querySelector("[data-rail-image]")!;
      expect(button).not.toHaveAttribute("data-drag-disabled");
      fireEvent(button, new Event("syncshot-image-press"));
      fireEvent(button, new Event("syncshot-start-drag"));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(startDragMock).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith("prepare_local_drag_image", { path: saved.path });
      expect(startDragMock.mock.calls[0][0].item).toEqual(["/tmp/drag-link.png"]);
      expect(prepareDragMock).toHaveBeenCalledTimes(3);
      startDragMock.mock.calls[0][1]({ result: "Cancelled" });
    } finally {
      view.unmount();
      again.unmount();
      useSyncStore.setState({ uid: previous.uid, screenshots: previous.screenshots });
      finish({ path: "/tmp/test-busy", temporary: false });
      await act(async () => { await vi.dynamicImportSettled(); });
    }
  });

  it("prepares only one older neighbor after a pause and reuses it on entry", async () => {
    vi.useFakeTimers();
    const previous = useSyncStore.getState().screenshots;
    const items = Array.from({ length: 20 }, (_, i) => ({
      id: "next-" + i, sha256: "v1", status: "full", fullPath: "image-" + i,
    } as ScreenshotDoc));
    const paths = items.map(item => cloudScreenshotPath(item.id, item.sha256));
    useSyncStore.setState({ screenshots: items });
    const view = render(<ScreenshotThumbnail {...columnProps} paths={paths} />);
    const advance = (ms: number) => act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
      await vi.dynamicImportSettled();
    });
    try {
      const scroller = view.container.querySelector<HTMLElement>("[data-thumb-scroll]")!;
      Object.defineProperty(scroller, "clientWidth", { value: 1024 });
      fireEvent.resize(window);
      await advance(449);
      expect(prepareDragMock.mock.calls.map(([path]) => path)).toEqual(paths.slice(0, 5));
      await advance(1);
      expect(prepareDragMock.mock.calls.map(([path]) => path)).toEqual(paths.slice(0, 6));
      scroller.scrollLeft = 202;
      fireEvent.scroll(scroller);
      expect(view.container.querySelectorAll("[data-rail-image]")[5]).not.toHaveAttribute("data-drag-disabled");
      await advance(100);
      expect(prepareDragMock).toHaveBeenCalledTimes(6);
      view.rerender(<ScreenshotThumbnail {...columnProps} paths={paths} isCollapsed />);
      await advance(1000);
      expect(prepareDragMock).toHaveBeenCalledTimes(6);
    } finally {
      view.unmount();
      useSyncStore.setState({ screenshots: previous });
    }
  });

  it("starts the inactive hovered original first and ignores fleeting tiles", async () => {
    vi.useFakeTimers();
    const previous = useSyncStore.getState().screenshots;
    const items = ["other", "target"].map(id => ({ id, sha256: "v1", status: "full", fullPath: id } as ScreenshotDoc));
    useSyncStore.setState({ screenshots: items });
    const props = { warmDrag: true, visible: true, onRemove: vi.fn(), onEdit: vi.fn(), readOnly: false };
    const view = render(<>{items.map(item => <ThumbnailItem key={item.id} {...props} path={cloudScreenshotPath(item.id, item.sha256)} />)}</>);
    try {
      const button = view.getAllByRole("button", { name: "Open screenshot" })[1];
      button.closest("[data-rail-thumbnail]")!.setAttribute("data-rail-hover", "");
      fireEvent(button, new Event("syncshot-image-hover"));
      await act(async () => { await vi.advanceTimersByTimeAsync(35); await vi.dynamicImportSettled(); });
      expect(prepareDragMock).toHaveBeenCalledOnce();
      expect(prepareDragMock.mock.calls[0][0]).toBe(cloudScreenshotPath("target", "v1"));
    } finally {
      view.unmount();
      useSyncStore.setState({ screenshots: previous });
    }
  });

  it("shows visible cloud drag readiness and transfers the staged original on the first ready press", async () => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    const previous = useSyncStore.getState().screenshots;
    const item = { id: "cold", sha256: "v1", fullUrl: "https://storage.googleapis.com/original.png",
      fullPath: "original.png", status: "full" } as ScreenshotDoc;
    useSyncStore.setState({ screenshots: [item] });
    let prepared!: (source: { path: string; temporary: boolean }) => void;
    prepareDragMock.mockReturnValueOnce(new Promise(resolve => { prepared = resolve; }));
    vi.mocked(invoke).mockImplementation(async command =>
      command === "staged_drag_press" ? 17 :
        command === "prepare_local_drag_image" ? "/tmp/syncshot-drag-first.png" :
          command === "start_staged_drag" ? true : undefined);
    const onDragStateChange = vi.fn();
    const path = cloudScreenshotPath(item.id, item.sha256);
    const view = render(<ThumbnailItem path={path} onEdit={vi.fn()} onRemove={vi.fn()}
      readOnly={false} visible warmDrag onDragStateChange={onDragStateChange} />);
    try {
      const button = view.getByRole("button", { name: "Open screenshot" });
      expect(view.queryByText("Preparing to drag")).toBeNull();
      expect(button).toHaveAttribute("data-drag-disabled");
      expect(button).toHaveClass("cursor-not-allowed");
      await waitFor(() => expect(prepareDragMock).toHaveBeenCalledOnce());
      expect(invoke).not.toHaveBeenCalledWith("start_staged_drag", expect.anything());
      const transfer = prepareDragMock.mock.calls[0][1]!;
      act(() => transfer.onProgress(45));
      const cover = view.container.querySelector("[data-drag-readiness]")!;
      expect(cover).toHaveStyle({ transform: "translateY(-45%)" });
      expect(cover.querySelector("canvas")).toHaveStyle({ transform: "translateY(45%)" });
      await act(async () => { prepared({ path: "/tmp/syncshot-cloud-original.png", temporary: true }); });
      expect(button).not.toHaveAttribute("data-drag-disabled");
      fireEvent(view.getByRole("button", { name: "Open screenshot" }), new Event("syncshot-start-drag"));
      await waitFor(() => expect(invoke).toHaveBeenCalledWith("start_staged_drag", expect.objectContaining({
        path: "/tmp/syncshot-drag-first.png", expectedPress: 17,
      })));
      const result = vi.mocked(invoke).mock.calls.find(([command]) => command === "start_staged_drag")?.[1] as
        { onEnd: { onmessage: (dropped: boolean) => void } };
      result.onEnd.onmessage(true);
      expect(onDragStateChange.mock.calls).toEqual([[true], [false]]);
      expect(prepareDragMock).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
      useSyncStore.setState({ screenshots: previous });
    }
  });

  it.each([true, false])("blocks an early press, movement before ready = %s", async moveEarly => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    let ready!: (source: { path: string; temporary: boolean }) => void;
    prepareDragMock.mockReturnValueOnce(new Promise(resolve => { ready = resolve; }));
    const onDragStateChange = vi.fn();
    const edit = vi.fn();
    const view = render(<ThumbnailItem path="syncshot-cloud://cold" onEdit={edit}
      onRemove={vi.fn()} readOnly={false} visible warmDrag onDragStateChange={onDragStateChange} />);
    const button = view.getByRole("button", { name: "Open screenshot" });
    fireEvent(button, new Event("syncshot-image-press"));
    const down = () => fireEvent.pointerDown(button, { button: 0, pointerId: 9, clientX: 10, clientY: 10 });
    if (moveEarly) down();
    await waitFor(() => expect(prepareDragMock).toHaveBeenCalledOnce());
    if (moveEarly) fireEvent(button, new Event("syncshot-start-drag"));
    await act(async () => { ready({ path: "/tmp/syncshot-cloud-cold.png", temporary: true }); });
    if (!moveEarly) down();
    fireEvent.pointerMove(button, { buttons: 1, pointerId: 9, clientX: 30, clientY: 10 });
    fireEvent(button, new Event("syncshot-start-drag"));
    fireEvent.pointerUp(window);
    fireEvent.click(button);
    expect(edit).not.toHaveBeenCalled();
    expect(onDragStateChange).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("staged_drag_press");
    expect(invoke).not.toHaveBeenCalledWith("start_staged_drag", expect.anything());
    view.unmount();
  });

  it("cancels a scrolled-away original and ignores its late progress and completion", async () => {
    let ready!: (source: { path: string; temporary: boolean }) => void;
    prepareDragMock.mockReturnValueOnce(new Promise(resolve => { ready = resolve; }));
    const props = { onEdit: vi.fn(), onRemove: vi.fn(), readOnly: false, visible: true, warmDrag: true };
    const view = render(<ThumbnailItem {...props} path="syncshot-cloud://cold" />);
    const button = view.getByRole("button", { name: "Open screenshot" });
    fireEvent.mouseEnter(button);
    await waitFor(() => expect(prepareDragMock).toHaveBeenCalledOnce());
    const transfer = prepareDragMock.mock.calls[0][1]!;
    view.rerender(<ThumbnailItem {...props} path="syncshot-cloud://new" />);
    expect(transfer.signal.aborted).toBe(true);
    await act(async () => {
      transfer.onProgress(95);
      ready({ path: "/tmp/syncshot-cloud-cold.png", temporary: true });
    });
    expect(button).toHaveAttribute("data-drag-disabled");
    expect(view.container.querySelector("[data-drag-readiness]")).toBeNull();
    expect(button).toHaveStyle({ filter: "blur(4px)" });
    expect(releaseDragMock).toHaveBeenCalledWith({ path: "/tmp/syncshot-cloud-cold.png", temporary: true });
    view.unmount();
  });

  it("abandons a pending remote drag if the button is released outside the shelf", async () => {
    vi.useFakeTimers();
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    let ready!: (source: { path: string; temporary: boolean }) => void;
    prepareDragMock.mockReturnValueOnce(new Promise(resolve => { ready = resolve; }));
    let press: number | null = 17;
    vi.mocked(invoke).mockImplementation(async command =>
      command === "staged_drag_press" ? press : undefined,
    );
    const onDragStateChange = vi.fn();
    const view = render(<ThumbnailItem path="/managed/cold.png" onEdit={vi.fn()}
      onRemove={vi.fn()} readOnly={false} onDragStateChange={onDragStateChange} />);
    await act(async () => {
      fireEvent(view.getByRole("button", { name: "Open screenshot" }), new Event("syncshot-start-drag"));
      await vi.dynamicImportSettled();
      press = null;
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(onDragStateChange.mock.calls).toEqual([[true], [false]]);
    await act(async () => { ready({ path: "/tmp/syncshot-cloud-cold.png", temporary: true }); });
    expect(invoke).not.toHaveBeenCalledWith("start_staged_drag", expect.anything());
    expect(startDragMock).not.toHaveBeenCalled();
    view.unmount();
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(releaseDragMock).toHaveBeenCalledWith({ path: "/tmp/syncshot-cloud-cold.png", temporary: true });
  });

  it("ends a pending drag when a new press is detected before the original arrives", async () => {
    vi.useFakeTimers();
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    let prepare!: (source: { path: string; temporary: boolean }) => void;
    prepareDragMock.mockReturnValueOnce(new Promise(resolve => { prepare = resolve; }));
    let press = 17;
    vi.mocked(invoke).mockImplementation(async command => command === "staged_drag_press" ? press : undefined);
    const onDragStateChange = vi.fn();
    const view = render(<ThumbnailItem path="/managed/older.png" onEdit={vi.fn()}
      onRemove={vi.fn()} readOnly={false} onDragStateChange={onDragStateChange} />);
    await act(async () => {
      fireEvent(view.getByRole("button", { name: "Open screenshot" }), new Event("syncshot-start-drag"));
      await vi.dynamicImportSettled();
      press++;
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(onDragStateChange.mock.calls).toEqual([[true], [false]]);
    await act(async () => { prepare({ path: "/tmp/syncshot-cloud-older.png", temporary: true }); });
    expect(invoke).not.toHaveBeenCalledWith("start_staged_drag", expect.anything());
    view.unmount();
    await act(async () => { await vi.dynamicImportSettled(); });
  });

  it("keeps a dropped file until the receiving app can read it", async () => {
    const source = { path: "/tmp/syncshot-cloud-two.png", temporary: true };
    prepareDragMock.mockResolvedValueOnce(source);
    const view = render(
      <ThumbnailItem path="/managed/two.png" onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} />,
    );
    const image = view.getByAltText("Screenshot preview");
    fireEvent.pointerDown(image, { button: 0, pointerId: 1, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(image, { pointerId: 1, buttons: 1, clientX: 40, clientY: 20 });
    await waitFor(() => expect(startDragMock).toHaveBeenCalledTimes(1));

    vi.useFakeTimers();
    startDragMock.mock.calls[0][1]({ result: "Dropped", cursorPos: { x: 1, y: 1 } });
    expect(releaseDragMock).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(119_999); });
    expect(releaseDragMock).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(releaseDragMock).toHaveBeenCalledWith(source);
    view.unmount();
  });

  it("waits for the file drag callback after its tile leaves the list", async () => {
    const onDragStateChange = vi.fn();
    const view = render(<ThumbnailItem path="/tmp/syncshot-fixture.png" onEdit={vi.fn()}
      onRemove={vi.fn()} readOnly={false} onDragStateChange={onDragStateChange} />);
    fireEvent(view.getByRole("button", { name: "Open screenshot" }), new Event("syncshot-start-drag"));
    await waitFor(() => expect(startDragMock).toHaveBeenCalledTimes(1));
    view.unmount();
    expect(onDragStateChange.mock.calls).toEqual([[true]]);
    startDragMock.mock.calls[0][1]({ result: "Dropped", cursorPos: { x: 2600, y: -100 } });
    expect(onDragStateChange.mock.calls).toEqual([[true], [false]]);
  });

  it("ends a file drag when native button-up is observed without a drop callback", async () => {
    vi.useFakeTimers();
    const onDragStateChange = vi.fn();
    let buttonHeld = true;
    vi.mocked(invoke).mockImplementation(async command =>
      command === "primary_mouse_button_down" ? buttonHeld : undefined,
    );
    const view = render(<ThumbnailItem path="/tmp/syncshot-fixture.png" onEdit={vi.fn()}
      onRemove={vi.fn()} readOnly={false} onDragStateChange={onDragStateChange} />);
    await act(async () => {
      fireEvent(view.getByRole("button", { name: "Open screenshot" }), new Event("syncshot-start-drag"));
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(startDragMock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(onDragStateChange.mock.calls).toEqual([[true]]);
    buttonHeld = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(onDragStateChange.mock.calls).toEqual([[true], [false]]);
    view.unmount();
  });

  it("still deletes after the screenshot was opened", () => {
    vi.useFakeTimers();
    const onEdit = vi.fn();
    const onRemove = vi.fn();
    const view = render(
      <ThumbnailItem
        path="/managed/original.png"
        onEdit={onEdit}
        onRemove={onRemove}
        readOnly={false}
      />,
    );

    fireEvent.click(view.getByAltText("Screenshot preview"));
    expect(onEdit).toHaveBeenCalledWith("/managed/original.png");

    fireEvent.click(view.getByRole("button", { name: "Delete" }));
    act(() => vi.advanceTimersByTime(220));

    expect(onRemove).toHaveBeenCalledWith("/managed/original.png");
  });

  it("signals the action deadline for pin, copy, share, download and delete", async () => {
    const item = { id: "actions", sha256: "abc" } as ScreenshotDoc;
    const { uid, screenshots } = useSyncStore.getState();
    useSyncStore.setState({ uid: "user", screenshots: [item] });
    const onScreenshotAction = vi.fn();
    const finish = vi.fn();
    const onCopyStart = vi.fn(() => finish);
    const view = render(<ThumbnailItem path={cloudScreenshotPath(item.id, item.sha256)}
      onScreenshotAction={onScreenshotAction} onCopyStart={onCopyStart} onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} />);
    try {
      for (const name of ["Pin screenshot", "Copy image", "Copy share link", "Download image", "Delete"]) {
        const button = await view.findByRole("button", { name });
        await act(async () => { fireEvent.click(button); await vi.dynamicImportSettled(); });
      }
      expect(onScreenshotAction).toHaveBeenCalledTimes(3);
      expect(onCopyStart).toHaveBeenCalledTimes(2);
      expect(finish).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      useSyncStore.setState({ uid, screenshots });
    }
  });

  it("keeps automatic copy feedback on the matching tile across reordering and version changes", () => {
    const first = "/managed/one.png";
    const second = "/managed/two.png";
    const view = render(<ScreenshotThumbnail {...columnProps} paths={[first, second]} autoCopiedPath={second} />);
    const labels = () => view.getAllByRole("button", { name: "Copy image" }).map(button => button.textContent);
    expect(labels()).toEqual(["", "Copied"]);
    view.rerender(<ScreenshotThumbnail {...columnProps} paths={[second, first]} autoCopiedPath={second} />);
    expect(labels()).toEqual(["Copied", ""]);
    view.rerender(<ScreenshotThumbnail {...columnProps} paths={["/managed/edited.png", first]} autoCopiedPath={second} />);
    expect(labels()).toEqual(["", ""]);
  });

  it("shows a successful download on its own thumbnail without a global notification", async () => {
    const success = vi.spyOn(toast, "success");
    try {
      const view = render(<ThumbnailItem path="/managed/test.png" onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} />);
      const button = view.getByRole("button", { name: "Download image" });
      await act(async () => { fireEvent.click(button); await vi.dynamicImportSettled(); });
      expect(success).not.toHaveBeenCalled();
      expect(button).toHaveTextContent("Saved");
    } finally {
      success.mockRestore();
    }
  });

  it("confirms the copy on the selected thumbnail only after the clipboard write", async () => {
    vi.useFakeTimers();
    const success = vi.spyOn(toast, "success");
    let finish!: (copied: boolean) => void;
    copyScreenshotToClipboard.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const view = render(<><ThumbnailItem path="/managed/one.png" onEdit={vi.fn()} onRemove={vi.fn()} readOnly />
      <ThumbnailItem path="/managed/two.png" onEdit={vi.fn()} onRemove={vi.fn()} readOnly /></>);
    const [copy, otherCopy] = view.getAllByRole("button", { name: "Copy image" });
    await act(async () => {
      fireEvent.click(copy);
      await vi.dynamicImportSettled();
    });
    expect(copyScreenshotToClipboard).toHaveBeenLastCalledWith("/managed/one.png");
    expect(copy).not.toHaveTextContent("Copied");
    expect(copy).toHaveAttribute("aria-disabled", "true");
    await act(async () => { finish(true); });
    expect(copy).toHaveTextContent("Copied");
    expect(otherCopy).not.toHaveTextContent("Copied");
    expect(success).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1500));
    expect(copy).not.toHaveTextContent("Copied");
  });

  it("finishes the shelf hold even when a pending image scrolls offscreen", async () => {
    let settle!: (ok: boolean) => void;
    copyScreenshotToClipboard.mockImplementationOnce(() => new Promise<boolean>(resolve => { settle = resolve; }));
    const finish = vi.fn();
    const view = render(<ThumbnailItem path="/managed/old.png" onCopyStart={() => finish}
      onEdit={vi.fn()} onRemove={vi.fn()} readOnly />);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Copy image" }));
      await vi.dynamicImportSettled();
    });
    view.unmount();
    expect(finish).not.toHaveBeenCalled();
    await act(async () => { settle(true); });
    expect(finish).toHaveBeenCalledOnce();
  });

  it("reports link success and failure only on the tile after the clipboard settles", async () => {
    const { setLocalClipboard } = await import("@/lib/sync/clipboard");
    const success = vi.spyOn(toast, "success");
    const error = vi.spyOn(toast, "error");
    const finish = vi.fn();
    let settle!: () => void;
    vi.mocked(setLocalClipboard).mockImplementationOnce(() => new Promise<void>(resolve => { settle = resolve; }));
    const { uid } = useSyncStore.getState();
    useSyncStore.setState({ uid: "fixture" });
    const view = render(<ThumbnailItem path="/managed/one.png" onCopyStart={() => finish}
      onEdit={vi.fn()} onRemove={vi.fn()} readOnly={false} />);
    try {
      const button = view.getByRole("button", { name: "Copy share link" });
      await act(async () => { fireEvent.click(button); await vi.dynamicImportSettled(); });
      expect(button).toHaveAttribute("aria-disabled", "true");
      expect(button).not.toHaveTextContent("Link copied");
      expect(finish).not.toHaveBeenCalled();
      await act(async () => { settle(); });
      expect(button).toHaveTextContent("Link copied");
      expect(button).not.toHaveClass("rail-action");
      expect(finish).toHaveBeenCalledOnce();
      vi.mocked(setLocalClipboard).mockRejectedValueOnce(new Error("Clipboard unavailable"));
      await act(async () => { fireEvent.click(button); await vi.dynamicImportSettled(); });
      expect(button).toHaveTextContent("Copy failed");
      expect(finish).toHaveBeenCalledTimes(2);
      useSyncStore.setState({ uid: null });
      await act(async () => { fireEvent.click(button); });
      expect(button).toHaveTextContent("Pair first");
      expect(finish).toHaveBeenCalledTimes(3);
      expect(success).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      useSyncStore.setState({ uid });
    }
  });

  it("shows a failed clipboard write only on the thumbnail", async () => {
    const success = vi.spyOn(toast, "success");
    const error = vi.spyOn(toast, "error");
    copyScreenshotToClipboard.mockResolvedValueOnce(false);
    const view = render(<ThumbnailItem path="/managed/one.png" onEdit={vi.fn()} onRemove={vi.fn()} readOnly />);
    const copy = view.getByRole("button", { name: "Copy image" });
    await act(async () => { fireEvent.click(copy); await vi.dynamicImportSettled(); });
    expect(copy).toHaveTextContent("Copy failed");
    expect(success).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("places four actions in their requested corners and downloads the image", async () => {
    const view = render(
      <ThumbnailItem
        path="/managed/original.png"
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        readOnly={false}
      />,
    );

    expect(view.getByRole("button", { name: "Delete" }).className).toContain("top-1.5 left-1.5");
    expect(view.getByRole("button", { name: "Copy image" }).className).toContain("top-1.5 right-1.5");
    expect(view.getByRole("button", { name: "Copy share link" }).className).toContain("bottom-1.5 left-1.5");
    const download = view.getByRole("button", { name: "Download image" });
    expect(download.className).toContain("bottom-1.5 right-1.5");

    for (const name of ["Delete", "Copy image", "Copy share link", "Download image"]) {
      const button = view.getByRole("button", { name });
      expect(button.matches("[data-rail-thumbnail] > .rail-action")).toBe(true);
      expect(button.className).toContain("focus-visible:opacity-100");
    }
    fireEvent.click(download);
    await waitFor(() => {
      expect(downloadScreenshotToDownloads).toHaveBeenCalledWith("/managed/original.png");
    });
  });
});
