import { useLayoutEffect, useRef, type CSSProperties, type PointerEvent } from "react";
import { Move } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { TextAnnotation } from "@/types/annotations";
import { TEXT_LINE_HEIGHT, transformText, type TextHandle } from "@/lib/text-layout";

const handles = [
  ["nw", "0%", "0%", "Scale text from top left", "nwse-resize"],
  ["ne", "100%", "0%", "Scale text from top right", "nesw-resize"],
  ["sw", "0%", "100%", "Scale text from bottom left", "nesw-resize"],
  ["se", "100%", "100%", "Scale text from bottom right", "nwse-resize"],
  ["w", "0%", "50%", "Resize paragraph from left", "ew-resize"],
  ["e", "100%", "50%", "Resize paragraph from right", "ew-resize"],
  ["move", "50%", "0%", "Move text box", "move"],
] as const;

type Props = {
  box: TextAnnotation;
  editing: boolean;
  zoom: number;
  displayScale: number;
  context: CanvasRenderingContext2D;
  onPreview: (box: TextAnnotation | null) => void;
  onTransform: (box: TextAnnotation) => void;
  onInput: (value: string) => void;
  onFinish: (cancel?: boolean) => void;
};

export function TextBoxOverlay({ box, editing, zoom, displayScale, context, onPreview, onTransform, onInput, onFinish }: Props) {
  const input = useRef<HTMLTextAreaElement>(null);
  const gesture = useRef<{ box: TextAnnotation; handle: TextHandle; x: number; y: number; id: number; scale: number } | null>(null);
  useLayoutEffect(() => {
    if (editing) {
      input.current?.focus({ preventScroll: true });
      input.current?.select();
    }
  }, [editing, box.id]);

  function start(event: PointerEvent<HTMLElement>, handle: TextHandle) {
    if (event.button !== 0 || gesture.current) return;
    event.preventDefault(); // Keep the insertion point while manipulating an active text box.
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { box, handle, x: event.clientX, y: event.clientY, id: event.pointerId, scale: displayScale };
  }

  function drag(event: PointerEvent, finish: boolean) {
    const g = gesture.current;
    if (!g || event.pointerId !== g.id) return;
    const next = transformText(g.box, g.handle, (event.clientX - g.x) / g.scale, (event.clientY - g.y) / g.scale, context);
    if (finish) {
      gesture.current = null;
      onPreview(null);
      if (next !== g.box) onTransform(next);
    } else onPreview(next);
  }

  function cancel(event: PointerEvent) {
    if (gesture.current?.id === event.pointerId) {
      gesture.current = null;
      onPreview(null);
    }
  }

  const fit = displayScale / zoom;
  const accent = "#2684ff";
  const hit = 18 / zoom;
  const edge = 8 / zoom;
  const sides: CSSProperties[] = [
    { top: -edge / 2, left: 0, width: "100%", height: edge },
    { bottom: -edge / 2, left: 0, width: "100%", height: edge },
    { left: -edge / 2, top: 0, height: "100%", width: edge },
    { right: -edge / 2, top: 0, height: "100%", width: edge },
  ];

  return (
    <div data-text-box role="group" aria-label="Text box"
      onPointerMove={e => drag(e, false)} onPointerUp={e => drag(e, true)}
      onPointerCancel={cancel} onLostPointerCapture={cancel}
      style={{ position: "absolute", left: box.x * fit, top: box.y * fit, width: box.width * fit, height: box.height * fit,
        outline: `${1 / zoom}px solid ${accent}`, pointerEvents: "none" }}>
      {editing && <textarea ref={input} aria-label="Annotation text" value={box.text} data-annotation-input
        onChange={e => onInput(e.target.value)} onBlur={() => onFinish()} spellCheck={false}
        wrap={box.wrap ? "soft" : "off"}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
            e.preventDefault();
            e.stopPropagation();
            onFinish(e.key === "Escape");
          }
        }}
        style={{ position: "absolute", top: 0, left: 0, width: box.width, height: box.height, transformOrigin: "top left", transform: `scale(${fit})`, pointerEvents: "auto", userSelect: "text",
          color: box.fill.hex, opacity: box.fill.opacity / 100, font: `${box.fontSize}px/${TEXT_LINE_HEIGHT} ${box.fontFamily}`,
          whiteSpace: box.wrap ? "pre-wrap" : "pre", overflowWrap: "anywhere", padding: 0, margin: 0,
          border: 0, borderRadius: 0, outline: 0, resize: "none", background: "transparent", overflow: "hidden" }} />}
      {sides.map((style, index) => <div key={index} data-text-edge title="Drag to move text"
        onPointerDown={e => start(e, "move")} style={{ position: "absolute", pointerEvents: "auto", cursor: "move", ...style }} />)}
      {handles.map(([handle, left, top, label, cursor]) => (
        <Button key={handle} variant="ghost" size="icon" type="button" aria-label={label} title={label}
          onPointerDown={e => start(e, handle)}
          onKeyDown={e => {
            const step = e.shiftKey ? 10 : 1;
            const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
            const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
            if (!dx && !dy) return;
            e.preventDefault();
            onTransform(transformText(box, handle, dx, dy, context));
          }}
          style={{ position: "absolute", left, top, width: hit, height: hit, transform: "translate(-50%, -50%)", cursor,
            pointerEvents: "auto", display: "grid", placeItems: "center", padding: 0, border: 0, background: "transparent" }}>
          {handle === "move"
            ? <span style={{ display: "grid", placeItems: "center", width: 16 / zoom, height: 16 / zoom, borderRadius: "50%", background: accent }}>
                <Move aria-hidden="true" style={{ width: 12 / zoom, height: 12 / zoom, color: "white" }} />
              </span>
            : <span style={{ width: 8 / zoom, height: 8 / zoom, borderRadius: "50%", background: "white", border: `${1.5 / zoom}px solid ${accent}` }} />}
        </Button>
      ))}
    </div>
  );
}
