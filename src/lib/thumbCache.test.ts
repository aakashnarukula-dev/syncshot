import { invoke } from "@tauri-apps/api/core";
import { afterEach, expect, it, vi } from "vitest";
import { clearThumbs, getCachedThumbUrl, requestThumbUrl } from "./thumbCache";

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
