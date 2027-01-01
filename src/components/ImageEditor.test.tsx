import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { ImageEditor } from "./ImageEditor";

const events = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => unknown>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, callback: (event: { payload: unknown }) => unknown) => {
    events.set(name, callback);
    return () => { events.delete(name); };
  },
  emit: vi.fn().mockResolvedValue(undefined),
  emitTo: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({
  currentMonitor: async () => null,
  getCurrentWindow: () => ({
    isMaximized: async () => false,
    setFullscreen: async () => {},
    setAlwaysOnTop: async () => {},
    setDecorations: async () => {},
    onCloseRequested: async () => () => {},
  }),
}));
vi.mock("./editor/AnnotationToolbar", () => ({ AnnotationToolbar: () => <div>Editor toolbar</div> }));
vi.mock("./editor/AnnotationCanvas", () => ({
  AnnotationCanvas: ({ previewImage }: { previewImage: { src: string } }) => (
    <img src={previewImage.src} alt="Full-resolution screenshot" />
  ),
}));
vi.mock("./editor/OCRResultsDialog", () => ({ OCRResultsDialog: () => null }));
vi.mock("@/hooks/usePreviewGenerator", () => ({
  usePreviewGenerator: ({ screenshotImage }: { screenshotImage: HTMLImageElement | null }) => ({
    previewImage: screenshotImage, error: null,
  }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("keeps a loading preview open and uses only the matching original", async () => {
  const previewUrl = "data:image/jpeg;base64,YQ==";
  const initial = {
    imagePath: "syncshot-import://capture-one",
    previewUrl,
    readOnly: true,
    requestId: "first-request",
  };
  const originalUrl = "blob:full-resolution";
  const { URL: OriginalURL } = window;
  vi.stubGlobal("URL", class extends OriginalURL {
    static createObjectURL = vi.fn(() => originalUrl);
    static revokeObjectURL = vi.fn();
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray(16).fill(255) }),
  } as unknown as CanvasRenderingContext2D);
  const decoded = document.createElement("img");
  Object.defineProperties(decoded, { naturalWidth: { value: 1420 }, naturalHeight: { value: 1000 } });
  vi.stubGlobal("Image", function () { return decoded; });
  let finishRead!: (bytes: ArrayBuffer) => void;
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === "take_editor_pending_path") return initial;
    if (command === "read_image_bytes") return new Promise(resolve => { finishRead = resolve; });
    return null;
  });
  await act(async () => { render(<ImageEditor imagePath="__pending__" />); });
  expect(screen.getByAltText("Screenshot preview")).toHaveAttribute("src", previewUrl);
  expect(screen.getByRole("status")).toHaveTextContent("Loading full-resolution image");
  expect(emitTo).toHaveBeenCalledWith("main", "editor-original-request", { requestId: initial.requestId });
  expect(invoke).not.toHaveBeenCalledWith("read_image_bytes", expect.anything());
  expect(invoke).not.toHaveBeenCalledWith("read_remote_image_bytes", expect.anything());

  await act(async () => {
    events.get("editor-original-result")?.({ payload: { requestId: "old-request", imagePath: "/tmp/other.png" } });
  });
  expect(invoke).not.toHaveBeenCalledWith("read_image_bytes", expect.anything());

  await act(async () => {
    events.get("editor-original-result")?.({
      payload: { requestId: initial.requestId, imagePath: "/tmp/capture.png", localPath: "/tmp/retained.png" },
    });
  });
  expect(screen.getByText("Editor toolbar")).toBeInTheDocument();
  expect(screen.getByAltText("Screenshot preview")).toHaveAttribute("src", previewUrl);
  expect(invoke).toHaveBeenCalledWith("read_image_bytes", { path: "/tmp/retained.png" });
  await act(async () => { finishRead(new ArrayBuffer(64)); });
  await act(async () => { decoded.dispatchEvent(new Event("load")); });
  expect(screen.getByAltText("Full-resolution screenshot")).toHaveAttribute("src", originalUrl);
  expect(screen.queryByAltText("Screenshot preview")).toBeNull();
  expect(vi.mocked(invoke).mock.calls.filter(([name]) => name === "take_editor_pending_path")).toHaveLength(1);
});
