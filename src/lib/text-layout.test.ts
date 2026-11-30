import { describe, expect, it, vi } from "vitest";
import type { TextAnnotation } from "@/types/annotations";
import { drawAnnotationOnCanvas } from "./annotation-utils";
import { fitText, textLines, transformText } from "./text-layout";

const box: TextAnnotation = {
  id: "caption", type: "text", text: "abc def", fontSize: 10, fontFamily: "Arial",
  x: 50, y: 60, width: 40, height: 12, wrap: true,
  fill: { hex: "#000000", opacity: 100 }, border: { width: 1, color: { hex: "#000000", opacity: 100 } },
  alignment: { horizontal: "left", vertical: "top" },
};
const measure = (s: string) => Array.from(s).length * 5;
function context() {
  return { save: vi.fn(), restore: vi.fn(), fillText: vi.fn(), measureText: (s: string) => ({ width: measure(s) }) } as unknown as CanvasRenderingContext2D;
}

describe("text box transforms", () => {
  it.each(["nw", "ne", "sw", "se"] as const)("scales letters about the opposite %s corner and keeps it fixed at minimum size", handle => {
    const west = handle.includes("w"), north = handle.includes("n");
    for (const distance of [1, -10]) {
      const next = transformText(box, handle, (west ? -1 : 1) * distance * box.width, (north ? -1 : 1) * distance * box.height, context());
      expect(next.fontSize).toBe(distance === 1 ? 20 : 6);
      expect(next.x + (west ? next.width : 0)).toBe(box.x + (west ? box.width : 0));
      expect(next.y + (north ? next.height : 0)).toBe(box.y + (north ? box.height : 0));
    }
  });

  it("reflows text from the side, preserving font size and opposite edge in the exported PNG", () => {
    const ctx = context();
    const next = transformText(box, "w", 24, 100, ctx);
    expect(next).toMatchObject({ x: 74, width: 16, height: 24, y: 60, fontSize: 10 });
    drawAnnotationOnCanvas(ctx, next);
    expect(vi.mocked(ctx.fillText).mock.calls).toEqual([["abc ", 74, 70], ["def", 74, 82]]);
  });

  it("keeps point text unwrapped and preserves blank lines, trailing returns and paragraph minimum height", () => {
    const next = fitText({ ...box, text: "one\n\nsecond line\n", wrap: undefined }, context());
    expect(textLines(next, measure)).toEqual(["one", "", "second line", ""]);
    expect(next).toMatchObject({ width: 56, height: 48 });
    expect(fitText({ ...box, minHeight: 100 }, context()).height).toBe(100);
  });

  it("keeps emoji clusters intact when wrapping oversized tokens", () => {
    expect(textLines({ ...box, text: "👩🏽‍💻👩🏽‍💻", width: 10 }, measure)).toEqual(["👩🏽‍💻", "👩🏽‍💻"]);
  });
});
