import type { Worker } from "tesseract.js";

let workerPromise: Promise<Worker> | null = null;

async function initializeWorker(): Promise<Worker> {
  const { createWorker, PSM } = await import("tesseract.js");
  const basePath = "/tesseract";
  const worker = await createWorker("eng", 1, {
    workerPath: `${basePath}/worker.min.js`,
    corePath: basePath,
    langPath: basePath,
  });
  try {
    await worker.setParameters({
      tessedit_pageseg_mode: PSM.AUTO,
      preserve_interword_spaces: "1",
    });
    return worker;
  } catch (error) {
    await worker.terminate();
    throw error;
  }
}

function getWorker(): Promise<Worker> {
  if (!workerPromise) {
    const pending = initializeWorker();
    workerPromise = pending;
    void pending.catch(() => { if (workerPromise === pending) workerPromise = null; });
  }
  return workerPromise;
}

// Upscale small labels, but keep Retina and panoramic captures within a
// bounded pixel and edge budget before WebKit and Tesseract allocate copies.
export function ocrDimensions(width: number, height: number) {
  const scale = Math.min(300 / 72, Math.sqrt(8_000_000 / (width * height)), 8192 / Math.max(width, height));
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

function preprocessImageForOCR(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const processedCanvas = document.createElement("canvas");
  const size = ocrDimensions(canvas.width, canvas.height);
  processedCanvas.width = size.width;
  processedCanvas.height = size.height;

  const ctx = processedCanvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("Failed to get canvas context for preprocessing");
  }
  
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, size.width, size.height);
  ctx.drawImage(canvas, 0, 0, size.width, size.height);
  
  const imageData = ctx.getImageData(0, 0, processedCanvas.width, processedCanvas.height);
  const data = imageData.data;
  for (let i = 0; i < data.length; i += 4) {
    const gray = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    const binary = (gray - 128) * 1.8 + 138 > 140 ? 255 : 0;
    data[i] = binary;
    data[i + 1] = binary;
    data[i + 2] = binary;
  }
  
  ctx.putImageData(imageData, 0, 0);
  
  return processedCanvas;
}

export async function recognizeTextFromCanvas(
  canvas: HTMLCanvasElement,
  region?: { x: number; y: number; width: number; height: number }
): Promise<string> {
  const worker = await getWorker();

  let sourceCanvas: HTMLCanvasElement = canvas;

  if (region) {
    const tempCanvas = document.createElement("canvas");
    tempCanvas.width = region.width;
    tempCanvas.height = region.height;
    const ctx = tempCanvas.getContext("2d");
    if (!ctx) {
      throw new Error("Failed to create temporary canvas context");
    }
    ctx.drawImage(
      canvas,
      region.x,
      region.y,
      region.width,
      region.height,
      0,
      0,
      region.width,
      region.height
    );
    sourceCanvas = tempCanvas;
  }

  const processedCanvas = preprocessImageForOCR(sourceCanvas);

  const { data } = await worker.recognize(processedCanvas, {
    rotateAuto: true,
  });
  
  return data.text.trim();
}

export async function recognizeTextFromImageData(
  imageData: ImageData
): Promise<string> {
  const worker = await getWorker();
  
  const tempCanvas = document.createElement("canvas");
  tempCanvas.width = imageData.width;
  tempCanvas.height = imageData.height;
  const ctx = tempCanvas.getContext("2d");
  if (!ctx) {
    throw new Error("Failed to create canvas context");
  }
  ctx.putImageData(imageData, 0, 0);
  
  const processedCanvas = preprocessImageForOCR(tempCanvas);
  
  const { data } = await worker.recognize(processedCanvas, {
    rotateAuto: true,
  });
  
  return data.text.trim();
}

export async function terminateWorker(): Promise<void> {
  const pending = workerPromise;
  workerPromise = null;
  const worker = await pending;
  await worker?.terminate();
}
