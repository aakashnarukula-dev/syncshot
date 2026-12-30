import { invoke } from "@tauri-apps/api/core";
import { afterEach, expect, it, vi } from "vitest";
import { cacheThumbBlob, cacheThumbDataUrl, clearThumbs, editorThumbnail, getCachedThumbUrl, requestRemoteThumbUrl, requestThumbUrl } from "./thumbCache";

afterEach(() => { clearThumbs(); vi.unstubAllGlobals(); });

it("discards a late decode without evicting a new session's request", async () => {
  vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:new"), revokeObjectURL: vi.fn() });
  let resolve!: (bytes: ArrayBuffer) => void;
  vi.mocked(invoke).mockResolvedValueOnce(new Promise<ArrayBuffer>(done => { resolve = done; }));
  const old = requestThumbUrl("same");
  clearThumbs();
  vi.mocked(invoke).mockResolvedValueOnce(new ArrayBuffer(4));
  const current = requestThumbUrl("same");
  resolve(new ArrayBuffer(8));
  await expect(old.promise).resolves.toBeNull();
  const url = await current.promise;
  expect(url).toBeTruthy();
  expect(getCachedThumbUrl("same")).toBe(url);
  clearThumbs();
});

it("transfers a cached thumbnail to the editor with its actual MIME and no extra fetch", async () => {
  vi.stubGlobal("URL", { createObjectURL: () => "blob:local", revokeObjectURL: vi.fn() });
  vi.mocked(invoke).mockClear().mockResolvedValueOnce(new Uint8Array([255, 216, 255]).buffer);
  const request = requestRemoteThumbUrl("old", "https://example.test/thumb.webp", true);
  await request.promise;
  request.release();
  expect(await editorThumbnail("old")).toBe("data:image/jpeg;base64,/9j/");
  expect(invoke).toHaveBeenCalledOnce();
  const inline = cacheThumbDataUrl("tiny", "data:image/png;base64,AAAA");
  expect(await editorThumbnail("tiny")).toBe(inline);
});

it("never serializes large imports or returns stale pixels across a session change", async () => {
  vi.stubGlobal("URL", { createObjectURL: () => "blob:local", revokeObjectURL: vi.fn() });
  cacheThumbBlob("big", new Blob([new Uint8Array(200_000)]));
  expect(await editorThumbnail("big")).toBeUndefined();
  cacheThumbBlob("small", new Blob(["abc"], { type: "image/png" }));
  const result = editorThumbnail("small");
  clearThumbs();
  expect(await result).toBeUndefined();
});
