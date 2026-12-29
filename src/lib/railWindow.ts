/**
 * Windowing math for the top shelf: fixed-width slots in a horizontal
 * strip, so the visible index range is pure arithmetic — no per-item
 * measurement, no IntersectionObservers.
 */

export interface WindowRange {
  /** First rendered index (inclusive). */
  start: number;
  /** One past the last rendered index (exclusive). */
  end: number;
}

/** Number of older screenshots kept warm beyond the visible rail viewport.
 * Tiny 320px WebP thumbnails are cheap; one viewport plus a full scroll-ahead
 * page prevents fast trackpad movement from outrunning network decode. */
export const RAIL_THUMB_BUFFER = 12;

/**
 * Forward-only preload range for a newest-first rail. Items beyond the viewport
 * are older and are what a forward scroll reveals next. Earlier items were
 * already visible/cached, so re-requesting them would steal bandwidth from the
 * useful forward buffer.
 */
export function computePreloadRange(
  visibleStart: number,
  visibleEnd: number,
  count: number,
  buffer = RAIL_THUMB_BUFFER,
): WindowRange {
  const start = Math.max(0, Math.min(count, visibleStart));
  const end = Math.max(start, Math.min(count, visibleEnd + Math.max(0, buffer)));
  return { start, end };
}

export function computeWindowRange(
  scrollLeft: number,
  viewportWidth: number,
  count: number,
  itemWidth: number,
  gap: number,
  overscan: number,
): WindowRange {
  if (count <= 0 || itemWidth <= 0) return { start: 0, end: 0 };
  const stride = itemWidth + gap;
  // WebKit rubber-banding and a shrinking list can both report a position
  // beyond the final viewport. Never let start exceed end and blank the row.
  const width = Math.max(0, viewportWidth);
  const limit = Math.max(0, windowTotalWidth(count, itemWidth, gap) - width);
  const offset = Math.min(limit, Math.max(0, scrollLeft));
  const first = Math.floor(offset / stride);
  const last = Math.ceil((offset + width) / stride);
  return {
    start: Math.max(0, first - overscan),
    end: Math.min(count, last + overscan),
  };
}

export function windowTotalWidth(count: number, itemWidth: number, gap: number): number {
  if (count <= 0) return 0;
  return count * itemWidth + (count - 1) * gap;
}

export function windowItemOffset(index: number, itemWidth: number, gap: number): number {
  return index * (itemWidth + gap);
}

/** Start the next Firestore metadata page while the preloaded thumbnail buffer
 * is still ahead of the viewport, not after the user reaches the final tile. */
export function shouldLoadMore(
  scrollLeft: number,
  viewportWidth: number,
  totalWidth: number,
  itemStride: number,
  buffer = RAIL_THUMB_BUFFER,
): boolean {
  if (totalWidth <= 0 || itemStride <= 0) return false;
  const remaining = totalWidth - (Math.max(0, scrollLeft) + Math.max(0, viewportWidth));
  return remaining <= itemStride * Math.max(0, buffer);
}
