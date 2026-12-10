import { afterEach, expect, it, vi } from "vitest";
import { ocrDimensions, recognizeTextFromCanvas, terminateWorker } from "./ocr";

const createWorker = vi.hoisted(() => vi.fn());
vi.mock("tesseract.js", () => ({ createWorker, PSM: { AUTO: 3 } }));

afterEach(async () => {
  await terminateWorker();
  vi.restoreAllMocks();
});

it("bounds both memory and edge length for Retina and panoramic images", () => {
  for (const [width, height] of [[5120, 2880], [40000, 2], [1, 30000]]) {
    const size = ocrDimensions(width, height);
    expect(size.width * size.height).toBeLessThanOrEqual(8_000_000);
    expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(8192);
    expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(1);
  }
  expect(ocrDimensions(200, 100).width).toBeGreaterThan(200);
});

it("retries failed initialization and shares one worker across simultaneous requests", async () => {
  const canvas = document.createElement("canvas");
  const worker = { setParameters: vi.fn(), recognize: vi.fn().mockResolvedValue({ data: { text: "  SyncShot  " } }), terminate: vi.fn() };
  createWorker.mockRejectedValueOnce(new Error("load failed")).mockResolvedValueOnce(worker);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(), fillRect: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray(4) }), putImageData: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  await expect(recognizeTextFromCanvas(canvas)).rejects.toThrow("load failed");
  expect(await Promise.all([recognizeTextFromCanvas(canvas), recognizeTextFromCanvas(canvas)])).toEqual(["SyncShot", "SyncShot"]);
  expect(createWorker).toHaveBeenCalledTimes(2);
  expect(worker.setParameters).toHaveBeenCalledOnce();
  expect(worker.terminate).toHaveBeenCalledOnce();
});
