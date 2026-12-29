import { describe, expect, it } from "vitest";
import {
  computePreloadRange,
  computeWindowRange,
  shouldLoadMore,
  windowItemOffset,
  windowTotalWidth,
} from "./railWindow";

const ITEM = 155;
const GAP = 20;
const STRIDE = ITEM + GAP;

describe("computeWindowRange", () => {
  it("renders from the start with overscan after at scrollLeft 0", () => {
    const r = computeWindowRange(0, 700, 371, ITEM, GAP, 12);
    expect(r.start).toBe(0);
    // ceil(700/175)=4 visible → +12 overscan
    expect(r.end).toBe(16);
  });

  it("windows the middle of a long list", () => {
    const scrollLeft = 100 * STRIDE; // item 100 at the left edge
    const r = computeWindowRange(scrollLeft, 700, 371, ITEM, GAP, 12);
    expect(r.start).toBe(88);
    expect(r.end).toBe(116);
    // A ~30-item window instead of all 371.
    expect(r.end - r.start).toBeLessThanOrEqual(30);
  });

  it("clamps at the end of the list", () => {
    const r = computeWindowRange(370 * STRIDE, 700, 371, ITEM, GAP, 12);
    expect(r.end).toBe(371);
    expect(r.start).toBeLessThan(371);
  });

  it("returns an empty range for an empty list or unmeasured item height", () => {
    expect(computeWindowRange(0, 700, 0, ITEM, GAP, 12)).toEqual({ start: 0, end: 0 });
    expect(computeWindowRange(0, 700, 10, 0, GAP, 12)).toEqual({ start: 0, end: 0 });
  });

  it("keeps the last visible tiles when a long list shrinks or rubber-bands past its end", () => {
    expect(computeWindowRange(20000, 700, 5, ITEM, GAP, 0)).toEqual({ start: 0, end: 5 });
    expect(computeWindowRange(20000, 700, 3, ITEM, GAP, 2)).toEqual({ start: 0, end: 3 });
  });

  it("tolerates negative scrollLeft (rubber-banding)", () => {
    const r = computeWindowRange(-50, 700, 371, ITEM, GAP, 2);
    expect(r.start).toBe(0);
    expect(r.end).toBeGreaterThan(0);
  });

  it("covers every visible item exactly (no gaps while scrolling)", () => {
    for (let scrollLeft = 0; scrollLeft < 20 * STRIDE; scrollLeft += 37) {
      const r = computeWindowRange(scrollLeft, 650, 371, ITEM, GAP, 0);
      // First fully/partially visible item must be included…
      expect(r.start).toBeLessThanOrEqual(Math.floor(scrollLeft / STRIDE));
      // …and the last one at the bottom edge too (an item whose top sits
      // exactly AT the bottom edge is not visible yet).
      const lastVisible = Math.min(370, Math.ceil((scrollLeft + 650) / STRIDE) - 1);
      expect(r.end).toBeGreaterThan(lastVisible);
    }
  });
});

describe("windowTotalWidth", () => {
  it("matches the flex-column height it replaces", () => {
    expect(windowTotalWidth(0, ITEM, GAP)).toBe(0);
    expect(windowTotalWidth(1, ITEM, GAP)).toBe(ITEM);
    expect(windowTotalWidth(4, ITEM, GAP)).toBe(4 * ITEM + 3 * GAP);
  });
});

describe("windowItemOffset", () => {
  it("positions items on the stride grid", () => {
    expect(windowItemOffset(0, ITEM, GAP)).toBe(0);
    expect(windowItemOffset(5, ITEM, GAP)).toBe(5 * STRIDE);
  });
});

describe("computePreloadRange", () => {
  it("keeps visible items plus twelve older screenshots warm", () => {
    expect(computePreloadRange(10, 15, 100)).toEqual({ start: 10, end: 27 });
  });

  it("clamps the buffer at the end without revisiting older cached items", () => {
    expect(computePreloadRange(97, 100, 100)).toEqual({ start: 97, end: 100 });
  });
});

describe("shouldLoadMore", () => {
  it("requests metadata before the warm thumbnail buffer is exhausted", () => {
    expect(shouldLoadMore(0, 5 * STRIDE, 16 * STRIDE, STRIDE)).toBe(true);
    expect(shouldLoadMore(0, 5 * STRIDE, 32 * STRIDE, STRIDE)).toBe(false);
    expect(shouldLoadMore(15 * STRIDE, 5 * STRIDE, 32 * STRIDE, STRIDE)).toBe(true);
  });

  it("rejects unmeasured lists", () => {
    expect(shouldLoadMore(0, 500, 0, STRIDE)).toBe(false);
    expect(shouldLoadMore(0, 500, 1000, 0)).toBe(false);
  });
});
