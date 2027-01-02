import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenshotDoc } from "./types";
import { useSyncStore } from "@/stores/syncStore";
import { cloudScreenshotPath } from "./order";

const { invokeMock, getDownloadURL, refMock, runTransaction, hash } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  getDownloadURL: vi.fn(),
  runTransaction: vi.fn(),
  hash: vi.fn(),
  refMock: vi.fn((_storage: unknown, path: string) => ({ fullPath: path })),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  Channel: class { id = 47; onmessage = (_percent: number) => {}; },
  convertFileSrc: vi.fn((p: string) => p),
}));

// Module-load-time imports — stubbed so importing screenshots.ts is side-effect free.
vi.mock("./firebase", () => ({ db: {}, storage: {} }));
vi.mock("./hash", () => ({ sha256Hex: hash }));
vi.mock("firebase/storage", () => ({
  getDownloadURL,
  ref: refMock,
  uploadBytes: vi.fn(),
}));
vi.mock("firebase/firestore", () => ({
  collection: vi.fn(),
  doc: vi.fn(),
  getDocs: vi.fn(),
  limit: vi.fn(),
  onSnapshot: vi.fn(),
  orderBy: vi.fn(),
  query: vi.fn(),
  serverTimestamp: vi.fn(),
  setDoc: vi.fn(),
  updateDoc: vi.fn(),
  runTransaction,
  where: vi.fn(),
  Timestamp: class {},
}));

import {
  recoverPendingPhoneOriginals, clearPreloadedScreenshotImages,
  inlinePreview, preloadScreenshotImages,
  downloadScreenshotToDownloads,
  invalidateStorageDownloadUrl,
  prepareScreenshotDragSource,
  releaseScreenshotDragSource,
  resolveScreenshotFullImageUrl,
  resolveScreenshotThumbnailUrl,
  saveReceivedScreenshot,
  waitForScreenshotOriginal,
} from "./screenshots";

function makeDoc(overrides: Partial<ScreenshotDoc> = {}): ScreenshotDoc {
  return {
    id: "doc123",
    sha256: "abc",
    createdAt: 0,
    device: { uid: "u1", deviceId: "dev-a", name: "Android", platform: "android" },
    width: 100,
    height: 100,
    bytes: 10,
    mime: "image/png",
    thumbPath: "users/u1/screenshots/doc123/thumb.webp",
    fullPath: "users/u1/screenshots/doc123/full.png",
    status: "full",
    ...overrides,
  };
}

describe("screenshot drag source", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    getDownloadURL.mockReset();
    hash.mockReset();
    runTransaction.mockReset();
    useSyncStore.getState().reset();
    invalidateStorageDownloadUrl("users/u1/screenshots/doc123/full.png");
    invalidateStorageDownloadUrl("users/u1/screenshots/doc123/full.jpg");
  });

  it("releases a download slot when an unpublished original scrolls away", async () => {
    useSyncStore.getState().setScreenshots([makeDoc({ status: "thumb" })], false);
    const controller = new AbortController();
    const pending = prepareScreenshotDragSource(cloudScreenshotPath("doc123", "abc"),
      { signal: controller.signal, onProgress: vi.fn() });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it.each([true, false])("cancels native staging once, abort before acknowledgement = %s", async early => {
    useSyncStore.getState().setScreenshots([makeDoc({ fullUrl: "https://example.test/image" })], false);
    const controller = new AbortController();
    const onProgress = vi.fn();
    invokeMock.mockImplementation(async (command, { progress }) => {
      if (command !== "stage_drag_image") return;
      if (early) controller.abort();
      progress.onmessage(0);
      if (!early) controller.abort();
      progress.onmessage(75);
      throw new Error("cancelled");
    });
    await expect(prepareScreenshotDragSource(cloudScreenshotPath("doc123", "abc"),
      { signal: controller.signal, onProgress })).rejects.toThrow("cancelled");
    expect(invokeMock).toHaveBeenCalledWith("cancel_drag_image", { id: 47 });
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("holds the first cloud drag until the original is published", async () => {
    const store = useSyncStore.getState();
    store.setScreenshots([makeDoc({ status: "thumb" })], false);
    invokeMock.mockResolvedValue("/tmp/syncshot-cloud-doc123.png");
    const pending = prepareScreenshotDragSource(cloudScreenshotPath("doc123", "abc"));
    expect(invokeMock).not.toHaveBeenCalled();
    expect(getDownloadURL).not.toHaveBeenCalled();
    store.setScreenshots([makeDoc({ fullUrl: "https://example.test/image" })], false);
    await expect(pending).resolves.toEqual({ path: "/tmp/syncshot-cloud-doc123.png", temporary: true });
    expect(invokeMock).toHaveBeenCalledWith("download_temporary_image", expect.objectContaining({
      url: "https://example.test/image?syncshotVersion=abc",
    }));
  });

  it("keeps an open editor subscribed through a slow original upload", async () => {
    vi.useFakeTimers();
    try {
      const store = useSyncStore.getState();
      const path = cloudScreenshotPath("doc123", "abc");
      const controller = new AbortController();
      store.setScreenshots([makeDoc({ status: "thumb" })], false);
      const finished = vi.fn();
      const pending = waitForScreenshotOriginal(path, controller.signal, null).then(finished);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(finished).not.toHaveBeenCalled();
      const original = makeDoc();
      store.setScreenshots([original], false);
      await pending;
      expect(finished).toHaveBeenCalledWith(original);
      expect(getDownloadURL).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("cancels a pending original on edits, account changes and timeout", async () => {
    vi.useFakeTimers();
    try {
      const store = useSyncStore.getState();
      const start = () => {
        store.setScreenshots([makeDoc({ status: "thumb" })], false);
        return prepareScreenshotDragSource(cloudScreenshotPath("doc123", "abc"));
      };
      const edited = start();
      store.setScreenshots([makeDoc({ sha256: "different" })], false);
      await expect(edited).rejects.toThrow("Screenshot is still uploading");
      const switched = start();
      useSyncStore.setState({ uid: "another" });
      await expect(switched).rejects.toThrow("Screenshot is still uploading");
      const stalled = start();
      const rejected = expect(stalled).rejects.toThrow("Screenshot is still uploading");
      await vi.advanceTimersByTimeAsync(15_000);
      await rejected;
      expect(invokeMock).not.toHaveBeenCalled();
      expect(getDownloadURL).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each(["verified", "missing", "changed"] as const)(
    "retries a thumbnail-only Android upload with a %s original", async (outcome) => {
      const sha256 = "a".repeat(64);
      const item = makeDoc({
        sha256, status: "thumb", mime: "image/jpeg",
        fullPath: "users/u1/screenshots/doc123/full.jpg",
      });
      useSyncStore.setState({ uid: "u1" });
      useSyncStore.getState().setScreenshots([item], false);
      const url = "https://firebasestorage.googleapis.com/full.jpg?token=fresh";
      const path = "/tmp/syncshot-cloud-doc123.jpg";
      if (outcome === "missing") {
        getDownloadURL.mockRejectedValue(Object.assign(new Error("Original missing"), { code: "storage/object-not-found" }));
      } else {
        getDownloadURL.mockResolvedValue(url);
      }
      invokeMock.mockImplementation(async (command: string) => (
        command === "read_image_bytes" ? new ArrayBuffer(150) : path
      ));
      hash.mockResolvedValue(outcome === "changed" ? "b".repeat(64) : sha256);
      const update = vi.fn();
      runTransaction.mockImplementation(async (_db, callback) => callback({
        get: async () => ({ data: () => item }),
        update,
      }));

      const attempt = prepareScreenshotDragSource(cloudScreenshotPath(item.id, sha256), {
        signal: new AbortController().signal, onProgress: vi.fn(), recoverUpload: true,
      });
      if (outcome === "verified") {
        await expect(attempt).resolves.toEqual({ path, temporary: true });
        expect(invokeMock).toHaveBeenCalledWith("stage_drag_image", expect.objectContaining({
          url: url + "&syncshotVersion=" + sha256,
        }));
        expect(update).toHaveBeenCalledWith(undefined, { status: "full", bytes: 150 });
      } else {
        await expect(attempt).rejects.toThrow(outcome === "missing" ? "Original missing" : "does not match");
        expect(runTransaction).not.toHaveBeenCalled();
        if (outcome === "missing") expect(invokeMock).not.toHaveBeenCalled();
        else expect(invokeMock).toHaveBeenCalledWith("delete_file", { path });
      }
    },
  );

  it.each([0, 240_000])("repairs a phone original while its catalog row is pending (preview age %d ms)", async (age) => {
    vi.useFakeTimers();
    try {
      const sha256 = "a".repeat(64);
      const id = `sha256-${sha256}`;
      const item = makeDoc({ id, sha256, createdAt: Date.now() - age, status: "thumb", fullPath: `users/u1/screenshots/${id}/full.png` });
      useSyncStore.setState({ uid: "u1" });
      useSyncStore.getState().setScreenshots([item], false);
      const url = "https://firebasestorage.googleapis.com/full.png?token=fresh";
      const storedAt = Date.now() + (age ? 0 : 63_000);
      getDownloadURL.mockImplementation(async () => {
        if (Date.now() >= storedAt) return url;
        throw Object.assign(new Error("Still uploading"), { code: "storage/object-not-found" });
      });
      const staged = "/tmp/syncshot-cloud-original.png";
      invokeMock.mockImplementation(async (command: string) => {
        if (command === "read_image_bytes") return new ArrayBuffer(item.bytes);
        if (command === "stat_file") return { size: item.bytes, mtimeMs: 1 };
        if (command === "stage_drag_image") return staged;
      });
      hash.mockResolvedValue(sha256);
      const update = vi.fn(() => useSyncStore.getState().setScreenshots([{ ...item, status: "full" }], false));
      runTransaction.mockImplementation(async (_db, callback) => callback({
        get: async () => ({ data: () => item }),
        update,
      }));

      recoverPendingPhoneOriginals([item]);
      if (!age) {
        await vi.advanceTimersByTimeAsync(63_000);
        expect(invokeMock).not.toHaveBeenCalled();
      }
      await vi.advanceTimersByTimeAsync(age ? 0 : 1600);
      expect(getDownloadURL).toHaveBeenCalledTimes(age ? 1 : 9);
      expect(invokeMock).toHaveBeenCalledWith("stage_drag_image", expect.objectContaining({
        url: url + "&syncshotVersion=" + sha256,
      }));
      expect(update).toHaveBeenCalledWith(undefined, { status: "full", bytes: item.bytes });
      expect(invokeMock).not.toHaveBeenCalledWith("delete_file", { path: staged });
    } finally {
      clearPreloadedScreenshotImages();
      vi.useRealTimers();
    }
  });

  it("keeps an existing own-device staging file after drag", async () => {
    const stagingPath = "/cache/shot_123.png";
    useSyncStore.getState().setScreenshots([makeDoc()], false);
    useSyncStore.getState().mapLocalCapture(stagingPath, "doc123");
    invokeMock.mockImplementation((command: string, args: { path?: string }) =>
      command === "file_exists" ? Promise.resolve(args.path === stagingPath) :
        command === "prepare_local_drag_image" ? Promise.resolve("/tmp/syncshot-drag-copy.png") : Promise.resolve(),
    );

    const source = await prepareScreenshotDragSource(cloudScreenshotPath("doc123"));
    expect(source).toEqual({ path: "/tmp/syncshot-drag-copy.png", temporary: true });
    await releaseScreenshotDragSource(source);
    expect(invokeMock).toHaveBeenCalledWith("delete_file", { path: source.path });
    expect(invokeMock).not.toHaveBeenCalledWith("delete_file", { path: stagingPath });
  });

  it("uses local staging while the cloud original is still uploading", async () => {
    useSyncStore.getState().setScreenshots([makeDoc({ fullPath: null, status: "thumb" })], false);
    useSyncStore.getState().mapLocalCapture("/cache/new.png", "doc123");
    invokeMock.mockImplementation((command: string, args: { path?: string }) => {
      if (command === "file_exists") return Promise.resolve(args.path === "/cache/new.png");
      if (command === "prepare_local_drag_image") return Promise.resolve("/tmp/syncshot-drag-new.png");
      return Promise.resolve();
    });
    const source = await prepareScreenshotDragSource(cloudScreenshotPath("doc123"));
    expect(source.path).toBe("/tmp/syncshot-drag-new.png");
    expect(getDownloadURL).not.toHaveBeenCalled();
  });

  it("recovers if upload deletes staging between file probe and drag preparation", async () => {
    useSyncStore.getState().setScreenshots([makeDoc()], false);
    useSyncStore.getState().mapLocalCapture("/cache/race.png", "doc123");
    getDownloadURL.mockResolvedValue("https://firebasestorage.googleapis.com/full.png?token=r");
    invokeMock.mockImplementation((command: string) => {
      if (command === "file_exists") return Promise.resolve(true);
      if (command === "prepare_local_drag_image") return Promise.reject(new Error("file gone"));
      if (command === "download_temporary_image") return Promise.resolve("/tmp/syncshot-cloud-race.png");
      return Promise.resolve();
    });
    expect(await prepareScreenshotDragSource("/cache/race.png")).toEqual({ path: "/tmp/syncshot-cloud-race.png", temporary: true });
  });

  it("removes only its downloaded cloud file after drop", async () => {
    useSyncStore.getState().setScreenshots([makeDoc()], false);
    getDownloadURL.mockResolvedValue("https://firebasestorage.googleapis.com/full.png?token=t");
    invokeMock.mockImplementation((command: string) => {
      if (command === "file_exists") return Promise.resolve(false);
      if (command === "download_temporary_image") return Promise.resolve("/tmp/syncshot-cloud-doc123.png");
      return Promise.resolve();
    });

    const source = await prepareScreenshotDragSource(cloudScreenshotPath("doc123"));
    expect(source).toEqual({ path: "/tmp/syncshot-cloud-doc123.png", temporary: true });
    expect(invokeMock).not.toHaveBeenCalledWith("delete_file", expect.anything());
    await releaseScreenshotDragSource(source);
    expect(invokeMock).toHaveBeenCalledWith("delete_file", { path: source.path });
  });
});

describe("saveReceivedScreenshot", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    getDownloadURL.mockReset();
    refMock.mockClear();
    invalidateStorageDownloadUrl("users/u1/screenshots/doc123/full.png");
    invalidateStorageDownloadUrl("users/u1/screenshots/doc123/full.jpg");
  });

  it("resolves a download URL and fetches the bytes via the Rust HTTP command (no getBytes/CORS)", async () => {
    getDownloadURL.mockResolvedValue("https://firebasestorage.googleapis.com/full.png?token=t");
    invokeMock.mockResolvedValue("/tmp/syncshot-cloud-doc123.png");

    const saved = await saveReceivedScreenshot(makeDoc());

    expect(refMock).toHaveBeenCalledWith({}, "users/u1/screenshots/doc123/full.png");
    expect(getDownloadURL).toHaveBeenCalledWith({
      fullPath: "users/u1/screenshots/doc123/full.png",
    });
    expect(invokeMock).toHaveBeenCalledWith("download_temporary_image", {
      url: "https://firebasestorage.googleapis.com/full.png?token=t",
      name: "doc123.png",
    });
    expect(saved).toBe("/tmp/syncshot-cloud-doc123.png");
  });

  it("saves a phone JPEG under a .jpg name (real mime), not a hardcoded .png", async () => {
    getDownloadURL.mockResolvedValue("https://firebasestorage.googleapis.com/full.jpg?token=t");
    invokeMock.mockResolvedValue("/cache/doc123.jpg");

    await saveReceivedScreenshot(
      makeDoc({ mime: "image/jpeg", fullPath: "users/u1/screenshots/doc123/full.jpg" }),
    );

    expect(invokeMock).toHaveBeenCalledWith("download_temporary_image", {
      url: "https://firebasestorage.googleapis.com/full.jpg?token=t",
      name: "doc123.jpg",
    });
  });

  it("derives the extension from the Storage object when mime is missing/unknown", async () => {
    getDownloadURL.mockResolvedValue("https://firebasestorage.googleapis.com/full.webp?token=t");
    invokeMock.mockResolvedValue("/cache/doc123.webp");

    await saveReceivedScreenshot(
      makeDoc({ mime: "", fullPath: "users/u1/screenshots/doc123/full.webp" }),
    );

    expect(invokeMock).toHaveBeenCalledWith("download_temporary_image", {
      url: "https://firebasestorage.googleapis.com/full.webp?token=t",
      name: "doc123.webp",
    });
  });

  it("throws before any network call when the full image is not uploaded yet", async () => {
    await expect(
      saveReceivedScreenshot(makeDoc({ fullPath: null, status: "thumb" })),
    ).rejects.toThrow("no full image");
    expect(getDownloadURL).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("downloadScreenshotToDownloads", () => {
  it("saves a local full-resolution image through the native Downloads command", async () => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue("/Users/test/Downloads/shot.png");

    await expect(downloadScreenshotToDownloads("/tmp/shot.png")).resolves.toBe(
      "/Users/test/Downloads/shot.png",
    );
    expect(invokeMock).toHaveBeenCalledWith("save_image_to_downloads", {
      path: "/tmp/shot.png",
      url: null,
      name: "shot.png",
    });
  });
});

describe("editor/preload URL identity", () => {
  it("versions direct Firestore URLs so editor hits preloaded Rust RAM bytes", async () => {
    const item = makeDoc({
      sha256: "sha-edited",
      thumbUrl: "https://firebasestorage.googleapis.com/thumb.webp?token=t",
      fullUrl: "https://firebasestorage.googleapis.com/full.png?token=t",
    });

    await expect(resolveScreenshotThumbnailUrl(item)).resolves.toBe(
      "https://firebasestorage.googleapis.com/thumb.webp?token=t&syncshotVersion=sha-edited",
    );
    await expect(resolveScreenshotFullImageUrl(item)).resolves.toBe(
      "https://firebasestorage.googleapis.com/full.png?token=t&syncshotVersion=sha-edited",
    );
    expect(getDownloadURL).not.toHaveBeenCalled();
  });

  it("does not append duplicate content versions", async () => {
    const item = makeDoc({
      sha256: "sha-edited",
      fullUrl:
        "https://firebasestorage.googleapis.com/full.png?token=t&syncshotVersion=sha-edited",
    });

    await expect(resolveScreenshotFullImageUrl(item)).resolves.toBe(item.fullUrl);
  });
});


it("renders bounded inline previews without a Storage lookup and rejects non-image payloads", async () => {
  const { getCachedThumbUrl, clearThumbs } = await import("../thumbCache");
  const preview = "data:image/webp;base64,dGh1bWI=";
  expect(inlinePreview(preview)).toBe(preview);
  expect(inlinePreview("data:image/svg+xml;base64,dGh1bWI=")).toBeNull();
  expect(inlinePreview(preview + "x".repeat(22000))).toBeNull();
  getDownloadURL.mockClear();
  preloadScreenshotImages([makeDoc({preview})]);
  expect(getCachedThumbUrl(cloudScreenshotPath("doc123", "abc"))).toBe(preview);
  expect(getDownloadURL).not.toHaveBeenCalled();
  clearThumbs();
});

it("notices a repaired preview even when the encoded length stays the same", async () => {
  const { sameScreenshot } = await import("./types");
  expect(sameScreenshot(
    makeDoc({ preview: "data:image/png;base64,AAAA" }),
    makeDoc({ preview: "data:image/png;base64,BBBB" }),
  )).toBe(false);
});
