import { THUMB_WEBP_QUALITY } from "./types";

/** WebKit can silently substitute PNG for WebP. Only try JPEG for opaque
 * thumbnails, and never read pixels from the full resolution source. */
export async function encodeThumbnail(
  encode: (mime: string, quality: number) => Promise<Blob>,
  pixels: () => Uint8ClampedArray,
): Promise<Blob> {
  const thumb = await encode("image/webp", THUMB_WEBP_QUALITY);
  if (thumb.type !== "image/png" || thumb.size <= 8192) return thumb;
  try {
    const rgba = pixels();
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i] !== 255) return thumb;
    }
    const jpeg = await encode("image/jpeg", 0.8);
    if (jpeg.type === "image/jpeg" && jpeg.size && jpeg.size < thumb.size) return jpeg;
  } catch {
    // The first encoding is still usable if readback or JPEG is unavailable.
  }
  return thumb;
}
