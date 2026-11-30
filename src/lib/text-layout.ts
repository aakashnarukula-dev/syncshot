/// <reference lib="es2022.intl" />
import type { TextAnnotation } from "@/types/annotations";

export const TEXT_LINE_HEIGHT = 1.2;
export type TextHandle = "nw" | "ne" | "sw" | "se" | "w" | "e" | "move";

type Measure = (value: string) => number;

// Preserve explicit lines and spaces. Break long tokens only when they cannot
// fit on a line of their own (URLs are common in screenshot annotations).
export function textLines(box: TextAnnotation, measure: Measure): string[] {
  const paragraphs = box.text.split(/\r\n?|\n/);
  if (!box.wrap) return paragraphs;
  const lines: string[] = [];
  for (const paragraph of paragraphs) {
    let line = "";
    for (const token of paragraph.match(/\s+|\S+/gu) ?? []) {
      if (/^\s/u.test(token)) {
        line += token;
        continue;
      }
      if (line && measure(line + token) > box.width + 0.01) {
        lines.push(line);
        line = "";
      }
      if (measure(token) <= box.width + 0.01) {
        line += token;
        continue;
      }
      for (const segment of splitGraphemes(token)) {
        if (line && measure(line + segment) > box.width + 0.01) {
          lines.push(line);
          line = "";
        }
        line += segment;
      }
    }
    lines.push(line);
  }
  return lines;
}

const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

function* splitGraphemes(token: string) {
  if (!graphemes) yield* token;
  else for (const { segment } of graphemes.segment(token)) yield segment;
}

export function fitText(box: TextAnnotation, ctx: CanvasRenderingContext2D): TextAnnotation {
  ctx.save();
  ctx.font = `${box.fontSize}px ${box.fontFamily}`;
  const measure: Measure = value => ctx.measureText(value).width;
  const lines = textLines(box, measure);
  const width = box.wrap ? box.width : lines.reduce((w, line) => Math.max(w, measure(line) + 1), box.fontSize);
  ctx.restore();
  return { ...box, width, height: Math.max(box.minHeight ?? 0, lines.length * box.fontSize * TEXT_LINE_HEIGHT) };
}

export function transformText(box: TextAnnotation, handle: TextHandle, dx: number, dy: number, ctx: CanvasRenderingContext2D): TextAnnotation {
  if (!dx && !dy) return box;
  if (handle === "move") return { ...box, x: box.x + dx, y: box.y + dy };
  const west = handle.includes("w");
  if (handle === "w" || handle === "e") {
    const width = Math.max(box.fontSize, box.width + (west ? -dx : dx));
    return fitText({ ...box, x: west ? box.x + box.width - width : box.x, width, wrap: true }, ctx);
  }
  const north = handle.includes("n");
  const diagonal = box.width ** 2 + box.height ** 2;
  const delta = (west ? -dx : dx) * box.width + (north ? -dy : dy) * box.height;
  const scale = Math.max(6 / box.fontSize, 1 + delta / Math.max(1, diagonal));
  const width = box.width * scale;
  const height = box.height * scale;
  return { ...box, fontSize: box.fontSize * scale, width, height, minHeight: (box.minHeight ?? 0) * scale,
    x: west ? box.x + box.width - width : box.x,
    y: north ? box.y + box.height - height : box.y,
  };
}
