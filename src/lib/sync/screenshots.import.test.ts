import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceRef } from "./types";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  getDocs: vi.fn(),
  setDoc: vi.fn(),
  updateDoc: vi.fn(),
  uploadBytes: vi.fn(),
  cacheThumbBlob: vi.fn(),
  sha256Hex: vi.fn(),
  makeThumb: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("./firebase", () => ({ db: {}, storage: {} }));
vi.mock("./hash", () => ({ sha256Hex: mocks.sha256Hex }));
vi.mock("./thumbs", () => ({ makeThumb: mocks.makeThumb }));
vi.mock("@/lib/thumbCache", () => ({ cacheThumbBlob: mocks.cacheThumbBlob }));
vi.mock("firebase/storage", () => ({
  deleteObject: vi.fn(),
  getDownloadURL: vi.fn(),
  ref: vi.fn((_storage, path: string) => ({ fullPath: path })),
  uploadBytes: mocks.uploadBytes,
}));
vi.mock("firebase/firestore", () => ({
  collection: vi.fn(),
  deleteDoc: vi.fn(),
  doc: vi.fn((_col, id?: string) => ({ id: id ?? "new-doc", fullPath: id ?? "new-doc" })),
  getDocs: mocks.getDocs,
  getDocsFromServer: mocks.getDocs,
  runTransaction: vi.fn((_db, update) => update({
    get: async () => ({ exists: () => false }),
    set: mocks.setDoc,
  })),
  limit: vi.fn(),
  onSnapshot: vi.fn(),
  orderBy: vi.fn(),
  query: vi.fn(),
  serverTimestamp: vi.fn(() => "server-time"),
  setDoc: mocks.setDoc,
  updateDoc: mocks.updateDoc,
  where: vi.fn(),
  Timestamp: class {},
}));

import { registerRenameCapturePath, useSyncStore } from "@/stores/syncStore";
import { publishImportedImage, publishScreenshot, publishScreenshotReplacement, waitForScreenshotPublish } from "./screenshots";

const DEVICE: DeviceRef = {
  uid: "u1",
  deviceId: "mac-1",
  name: "Mac",
  platform: "mac",
};

describe("publishImportedImage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDocs.mockResolvedValue({ empty: true, docs: [] });
    mocks.sha256Hex.mockResolvedValue("sha-import");
    mocks.makeThumb.mockResolvedValue({
      width: 1200,
      height: 800,
      thumb: new Blob(["thumb"], { type: "image/webp" }),
    });
    mocks.uploadBytes.mockResolvedValue(undefined);
    mocks.setDoc.mockResolvedValue(undefined);
    mocks.updateDoc.mockResolvedValue(undefined);
  });

  afterEach(() => {
    registerRenameCapturePath(null);
    useSyncStore.getState().reset();
  });

  it("uploads from memory with the real type and reveals it only after full upload", async () => {
    const swaps: Array<[string, string]> = [];
    registerRenameCapturePath((from, to) => swaps.push([from, to]));
    const staging = "syncshot-import://one";
    const file = new File(["jpeg-bytes"], "photo.jpg", { type: "image/jpeg" });

    const result = await publishImportedImage("u1", DEVICE, staging, file);

    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.uploadBytes).toHaveBeenNthCalledWith(
      1,
      { fullPath: "users/u1/screenshots/sha256-sha-import/thumb.webp" },
      expect.any(Blob),
      { contentType: "image/webp" },
    );
    expect(mocks.uploadBytes).toHaveBeenNthCalledWith(
      2,
      { fullPath: "users/u1/screenshots/sha256-sha-import/full.jpg" },
      file,
      { contentType: "image/jpeg" },
    );
    expect(mocks.setDoc).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ preview: "data:image/webp;base64,dGh1bWI=", mime: "image/jpeg", status: "full", fullPath: "users/u1/screenshots/sha256-sha-import/full.jpg" }),
    );
    expect(swaps).toEqual([[staging, "syncshot-cloud://sha256-sha-import?v=sha-import"]]);
    expect(result.cloudPath).toBe("syncshot-cloud://sha256-sha-import?v=sha-import");
  });

  it("holds original deletion until a capture upload finishes, including its final document update", async () => {
    let finishUpload!: () => void;
    mocks.invoke.mockImplementation(async (command) => command === "read_image_bytes" ? new ArrayBuffer(4) : undefined);
    mocks.uploadBytes.mockImplementation(async (target: { fullPath: string }) => {
      if (target.fullPath.endsWith("full.png")) {
        await new Promise<void>((resolve) => { finishUpload = resolve; });
      }
    });
    const publishing = publishScreenshot("u1", DEVICE, "/tmp/original.png");
    const safeToDelete = vi.fn();
    const waiting = waitForScreenshotPublish("/tmp/original.png").then(safeToDelete);
    await vi.waitFor(() => expect(mocks.uploadBytes).toHaveBeenCalledTimes(2));
    expect(safeToDelete).not.toHaveBeenCalled();
    finishUpload();
    await publishing;
    await waiting;
    expect(safeToDelete).toHaveBeenCalledOnce();
    expect(mocks.updateDoc).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ status: "full" }));
  });

  it("resumes an Android thumbnail with a planned fullPath and keeps staging on upload failure", async () => {
    const path = "/tmp/incomplete.png";
    const legacy = { id: "old", ref: { id: "old" }, data: () => ({ status: "thumb", fullPath: "planned/full.png" }) };
    mocks.getDocs.mockResolvedValue({ docs: [legacy] });
    mocks.invoke.mockResolvedValue(new ArrayBuffer(4));
    mocks.uploadBytes.mockRejectedValueOnce(new Error("offline"));
    await expect(publishScreenshot("u1", DEVICE, path)).rejects.toThrow("offline");
    expect(mocks.invoke).not.toHaveBeenCalledWith("delete_file", expect.anything());
    await publishScreenshot("u1", DEVICE, path);
    expect(mocks.updateDoc).toHaveBeenCalledWith(legacy.ref, expect.objectContaining({
      status: "full", fullPath: "users/u1/screenshots/old/full.png",
    }));
    expect(mocks.invoke).toHaveBeenCalledWith("delete_file", { path });
  });

  it("coalesces concurrent identical imports and leaves both paths mapped", async () => {
    const file = new File(["abc"], "x.png", { type: "image/png" });
    let finish!: () => void;
    mocks.getDocs.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { docs: [] };
    });
    const imports = Promise.all(["a", "b"].map(path => publishImportedImage("u1", DEVICE, `syncshot-import://${path}`, file)));
    await vi.waitFor(() => expect(finish).toBeDefined());
    finish();
    const results = await imports;
    expect(results[0].docId).toBe(results[1].docId);
    expect(mocks.uploadBytes).toHaveBeenCalledTimes(2);
    expect(Object.keys(useSyncStore.getState().localCaptureDocIds)).toEqual(expect.arrayContaining(["syncshot-import://a", "syncshot-import://b"]));
  });

  it("does not expose an edited screenshot until the complete original is uploaded", async () => {
    let finish!: () => void;
    mocks.invoke.mockResolvedValueOnce(new ArrayBuffer(10));
    mocks.uploadBytes.mockResolvedValueOnce(undefined).mockImplementationOnce(
      () => new Promise<void>(resolve => { finish = resolve; }),
    );
    const save = publishScreenshotReplacement("u1", DEVICE, "/tmp/edited.png");

    await vi.waitFor(() => expect(finish).toBeDefined());
    expect(mocks.setDoc).not.toHaveBeenCalled();

    finish();
    await save;
    expect(mocks.setDoc).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "full", fullPath: "users/u1/screenshots/sha256-sha-import/full.png" }),
    );
    expect(mocks.updateDoc).not.toHaveBeenCalled();
  });

  it("rejects oversized imports before reading bytes or creating a preview", async () => {
    const file = new File(["a"], "large.png", { type: "image/png" });
    Object.defineProperty(file, "size", { value: 25 * 1024 * 1024 + 1 });
    await expect(publishImportedImage("u1", DEVICE, "syncshot-import://large", file)).rejects.toThrow("25 MB");
    expect(mocks.getDocs).not.toHaveBeenCalled();
    expect(mocks.makeThumb).not.toHaveBeenCalled();
  });

  it("rejects unsupported files before writing Firebase", async () => {
    const file = new File(["svg"], "shape.svg", { type: "image/svg+xml" });
    await expect(publishImportedImage("u1", DEVICE, "syncshot-import://two", file))
      .rejects.toThrow("Choose a PNG, JPEG, GIF, or WebP image");
    expect(mocks.uploadBytes).not.toHaveBeenCalled();
  });
});
