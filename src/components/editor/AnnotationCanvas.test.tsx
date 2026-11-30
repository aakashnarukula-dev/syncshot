import { fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnnotationCanvas } from "./AnnotationCanvas";
import type { Annotation } from "@/types/annotations";

const image = Object.assign(document.createElement("canvas"), { width: 2000, height: 1000 });
const zoomHost = document.createElement("div");
const props = {
  zoomHost,
  annotations: [] as Annotation[], selectedAnnotation: null, selectedTool: "rectangle" as const, previewImage: image,
  onAnnotationAdd: vi.fn(), onAnnotationUpdate: vi.fn(), onAnnotationSelect: vi.fn(), onCrop: vi.fn(),
};

beforeEach(() => {
  HTMLElement.prototype.setPointerCapture = vi.fn();
  document.body.append(zoomHost);
  vi.clearAllMocks();
  const context = { clearRect: vi.fn(), drawImage: vi.fn(), save: vi.fn(), restore: vi.fn(), strokeRect: vi.fn(), setLineDash: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 1000, height: 500 } as DOMRect);
});
afterEach(() => { zoomHost.remove(); vi.restoreAllMocks(); delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture; });

describe("preview transforms preserve editing pixels", () => {
  it("draws at original image coordinates after zoom without resampling the bitmap", () => {
    const view = render(<AnnotationCanvas {...props} />);
    const canvas = view.container.querySelector("canvas")!;
    expect(zoomHost).toContainElement(view.getByRole("group", { name: "Preview zoom" }));
    expect(view.container.querySelector("[data-editor-viewport]")).not.toContainElement(zoomHost);
    expect(view.getByRole("button", { name: "Zoom out" })).toBeDisabled();
    fireEvent.click(view.getByRole("button", { name: "Actual image size" }));
    expect(view.getByRole("button", { name: "Zoom out" })).toBeEnabled();
    expect(view.container.querySelector("[data-editor-transform]")).toHaveStyle({ transform: "translate(0px, 0px) scale(2)" });
    expect(view.getByLabelText("Image zoom")).toHaveTextContent("100%");
    expect(canvas.width).toBe(2000);
    expect(canvas.height).toBe(1000);
    // Browser geometry at 1:1: the centered 2000×1000 image exceeds the viewport.
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({ left: -500, top: -250, width: 2000, height: 1000 } as DOMRect);
    fireEvent.pointerDown(canvas, { clientX: 0, clientY: 0 });
    fireEvent.pointerMove(canvas, { clientX: 100, clientY: 100 });
    fireEvent.pointerUp(canvas, { clientX: 100, clientY: 100 });
    expect(props.onAnnotationAdd).toHaveBeenCalledWith(expect.objectContaining({ type: "rectangle", x: 500, y: 250, width: 100, height: 100 }));
    fireEvent.click(view.getByRole("button", { name: "Fit image to window" }));
    expect(view.getByRole("button", { name: "Zoom out" })).toBeDisabled();
    expect(view.container.querySelector("[data-editor-transform]")).toHaveStyle({ transform: "translate(0px, 0px) scale(1)" });
  });

  it("keeps text editing inside the same transformed surface", () => {
    const text: Annotation = {
      id: "text", type: "text", x: 200, y: 100, width: 400, height: 120, fontSize: 48, fontFamily: "Arial", text: "Editable",
      fill: { hex: "#FF3300", opacity: 100 }, border: { width: 5, color: { hex: "#FF3300", opacity: 100 } },
      alignment: { horizontal: "left", vertical: "top" },
    };
    const context = HTMLCanvasElement.prototype.getContext("2d")!;
    Object.assign(context, { fillText: vi.fn(), measureText: vi.fn(() => ({ width: 100 })) });
    const view = render(<AnnotationCanvas {...props} annotations={[text]} selectedTool="select" />);
    const canvas = view.container.querySelector("canvas")!;
    fireEvent.doubleClick(canvas, { clientX: 150, clientY: 75 });
    const input = view.getByRole("textbox");
    expect(input.closest("[data-editor-transform]")).toBeTruthy();
    expect(input.closest("[data-text-box]")).toHaveStyle({ left: "100px", top: "50px", width: "200px", height: "60px" });
    fireEvent.click(view.getByRole("button", { name: "Zoom in" }));
    expect(input.closest("[data-editor-transform]")).toHaveStyle({ transform: "translate(0px, 0px) scale(1.25)" });
    expect(input.closest("[data-text-box]")).toHaveStyle({ left: "100px", top: "50px" });
  });
});

it("draws a fresh crop inside the initial full frame and leaves a cancelled crop cleared", () => {
  const ctx = HTMLCanvasElement.prototype.getContext("2d")!;
  Object.assign(ctx, { rect: vi.fn(), fill: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn() });
  const view = render(<AnnotationCanvas {...props} selectedTool="crop" />);
  const canvas = view.container.querySelector("canvas")!;
  fireEvent.pointerDown(canvas, { clientX: 100, clientY: 100 });
  fireEvent.pointerMove(canvas, { clientX: 400, clientY: 300 });
  fireEvent.pointerUp(canvas, { clientX: 400, clientY: 300 });
  fireEvent.keyDown(window, { key: "Enter" });
  expect(props.onCrop).toHaveBeenCalledWith({ x: 200, y: 200, width: 600, height: 400 });
  view.rerender(<AnnotationCanvas {...props} selectedTool="select" />);
  view.rerender(<AnnotationCanvas {...props} selectedTool="crop" />);
  fireEvent.keyDown(window, { key: "Escape" });
  fireEvent.keyDown(window, { key: "Enter" });
  expect(props.onCrop).toHaveBeenCalledOnce();
});

it("commits a drag once at the release position while keeping the original geometry for undo", () => {
  const rect: Annotation = {
    id: "shape", type: "rectangle", x: 200, y: 100, width: 400, height: 200,
    fill: { hex: "#ff0000", opacity: 100 }, border: { width: 5, color: { hex: "#ff0000", opacity: 100 } },
    alignment: { horizontal: "left", vertical: "top" },
  };
  Object.assign(HTMLCanvasElement.prototype.getContext("2d")!, {
    beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(), stroke: vi.fn(),
  });
  const view = render(<AnnotationCanvas {...props} annotations={[rect]} selectedTool="select" />);
  const canvas = view.container.querySelector("canvas")!;
  fireEvent.pointerDown(canvas, { clientX: 200, clientY: 100 });
  fireEvent.pointerMove(canvas, { clientX: 240, clientY: 110 });
  expect(props.onAnnotationUpdate).not.toHaveBeenCalled();
  fireEvent.pointerUp(canvas, { clientX: 250, clientY: 125 });
  expect(props.onAnnotationUpdate).toHaveBeenCalledExactlyOnceWith({ ...rect, x: 300, y: 150 });
  expect(rect.x).toBe(200);
});

it("keeps a new text draft through handle drags and commits it only once", () => {
  Object.assign(HTMLCanvasElement.prototype.getContext("2d")!, { measureText: (value: string) => ({ width: value.length * 20 }) });
  const view = render(<AnnotationCanvas {...props} selectedTool="text" />);
  const canvas = view.container.querySelector("canvas")!;
  fireEvent.pointerDown(canvas, { clientX: 100, clientY: 75 });
  fireEvent.pointerUp(canvas, { clientX: 300, clientY: 125 });
  const input = view.getByRole("textbox", { name: "Annotation text" });
  fireEvent.change(input, { target: { value: "Hello\nworld" } });
  const handle = view.getByRole("button", { name: "Scale text from bottom right" });
  fireEvent.pointerDown(handle, { pointerId: 1, clientX: 300, clientY: 125 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: 400, clientY: 155 });
  fireEvent.pointerUp(handle, { pointerId: 1, clientX: 400, clientY: 155 });
  expect(props.onAnnotationAdd).not.toHaveBeenCalled();
  expect(props.onAnnotationUpdate).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter", metaKey: true });
  expect(props.onAnnotationAdd).toHaveBeenCalledOnce();
  expect(props.onAnnotationAdd.mock.calls[0][0]).toMatchObject({ x: 200, y: 150, text: "Hello\nworld", wrap: true });
  expect(props.onAnnotationAdd.mock.calls[0][0].fontSize).toBeGreaterThan(48);
  expect(view.queryByRole("textbox")).toBeNull();

  fireEvent.pointerDown(canvas); fireEvent.pointerUp(canvas);
  fireEvent.change(view.getByRole("textbox"), { target: { value: "discard" } });
  fireEvent.keyDown(view.getByRole("textbox"), { key: "Escape" });
  expect(props.onAnnotationAdd).toHaveBeenCalledOnce();
});
