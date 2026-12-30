import { expect, it, vi } from "vitest";
import { encodeThumbnail } from "./thumbnailEncoding";

const makeBlob = (type: string, size: number) => new Blob([new Uint8Array(size)], { type });
const png = makeBlob("image/png", 40_000);
const jpeg = makeBlob("image/jpeg", 15_000);
const opaque = () => new Uint8ClampedArray([0, 0, 0, 255]);

it("uses a smaller JPEG only for an opaque WebKit PNG fallback", async () => {
  const encode = vi.fn(async (type: string) => type === "image/jpeg" ? jpeg : png);
  expect(await encodeThumbnail(encode, opaque)).toBe(jpeg);
  expect(encode.mock.calls.map(([mime]) => mime)).toEqual(["image/webp", "image/jpeg"]);
  encode.mockClear();
  expect(await encodeThumbnail(encode, () => new Uint8ClampedArray([...opaque(), 1, 2, 3, 254]))).toBe(png);
  expect(encode).toHaveBeenCalledOnce();
});

it("avoids pixel readback for WebP or compact PNG and keeps PNG if JPEG fails or is larger", async () => {
  const pixels = vi.fn(opaque);
  for (const blob of [makeBlob("image/webp", 10_000), makeBlob("image/png", 2000)]) {
    expect(await encodeThumbnail(async () => blob, pixels)).toBe(blob);
  }
  expect(pixels).not.toHaveBeenCalled();
  expect(await encodeThumbnail(async type => type === "image/jpeg" ? makeBlob(type, 50_000) : png, pixels)).toBe(png);
  expect(await encodeThumbnail(vi.fn().mockResolvedValueOnce(png).mockRejectedValueOnce(new Error()), pixels)).toBe(png);
});
