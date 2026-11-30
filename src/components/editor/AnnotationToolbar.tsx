import { memo } from "react";
import { Circle, Square, Minus, ArrowUpRight, Type, Hash, MousePointer2, Hand, Trash2, Scan, Crop, FileText, Loader2, Check, Undo2, Redo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { ToolType } from "@/types/annotations";
import { cn } from "@/lib/utils";

interface AnnotationToolbarProps {
  zoomHostRef: React.Ref<HTMLDivElement>;
  selectedTool: ToolType;
  onToolSelect: (tool: ToolType) => void;
  onUndo: () => void;
  onRedo: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onDelete?: () => void;
  onExtractText?: () => void;
  isExtracting?: boolean;
  onSave?: () => void;
  isSaving?: boolean;
  hasChanges?: boolean;
  color?: string;
  onColorChange?: (hex: string) => void;
}

const tools: Array<{ type: ToolType; icon: React.ReactNode; label: string }> = [
  { type: "select", icon: <MousePointer2 className="size-4" />, label: "Select" },
  { type: "pan", icon: <Hand className="size-4" />, label: "Move image — or hold Space and drag" },
  { type: "circle", icon: <Circle className="size-4" />, label: "Circle" },
  { type: "rectangle", icon: <Square className="size-4" />, label: "Rectangle" },
  { type: "line", icon: <Minus className="size-4" />, label: "Line" },
  { type: "arrow", icon: <ArrowUpRight className="size-4" />, label: "Arrow" },
  { type: "number", icon: <Hash className="size-4" />, label: "Number" },
  { type: "text", icon: <Type className="size-4" />, label: "Text" },
  { type: "blur", icon: <Scan className="size-4" />, label: "Blur an area" },
  { type: "crop", icon: <Crop className="size-4" />, label: "Crop — drag, adjust handles, Enter" },
];

export const AnnotationToolbar = memo(function AnnotationToolbar({ zoomHostRef, selectedTool, onToolSelect, onUndo, onRedo, canUndo, canRedo, onDelete, onExtractText, isExtracting, onSave, isSaving, hasChanges, color = "#FF3300", onColorChange }: AnnotationToolbarProps) {
  return (
    <TooltipProvider delayDuration={200}>
      <div
        data-tauri-drag-region
        role="group" aria-label="Screenshot editing tools"
        className="flex items-center gap-1 overflow-x-auto pr-3 h-11 bg-card border-b border-border"
      >
        <div data-tauri-drag-region className="flex-1 h-full" />
        <div ref={zoomHostRef} className="shrink-0" />
        <div className="flex shrink-0 items-center gap-1">
          {([{ label: "Undo", Icon: Undo2, run: onUndo, enabled: canUndo, shortcut: "⌘Z" },
             { label: "Redo", Icon: Redo2, run: onRedo, enabled: canRedo, shortcut: "⇧⌘Z" }]).map(({ label, Icon, run, enabled, shortcut }) => (
            <Tooltip key={label}>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon" className="size-8" disabled={!enabled} aria-label={label} onClick={run}><Icon className="size-4" /></Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{label} <kbd>{shortcut}</kbd></TooltipContent>
            </Tooltip>
          ))}
          {tools.map((tool) => (
            <Tooltip key={tool.type}>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => onToolSelect(tool.type)}
                  className={cn(
                    "size-8 rounded-md",
                    selectedTool === tool.type
                      ? "bg-accent text-accent-foreground"
                      : "text-muted-foreground hover:text-foreground hover:bg-muted"
                  )}
                  aria-label={tool.label}
                  aria-pressed={selectedTool === tool.type}
                >
                  {tool.icon}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="text-xs">
                {tool.type === "text" ? "Click to type or drag a paragraph. Drag corners to scale, sides to wrap, or the arrow handle to move." : tool.label}
              </TooltipContent>
            </Tooltip>
          ))}
          {onColorChange && (
            <Tooltip>
              <TooltipTrigger asChild>
                <label
                  className="relative size-8 rounded-md focus-within:ring-2 focus-within:ring-ring grid place-items-center cursor-pointer hover:bg-muted"
                >
                  <span
                    className="size-4 rounded-full border border-input shadow-inner"
                    style={{ backgroundColor: color }}
                  />
                  <input
                    type="color"
                    aria-label="Annotation color"
                    value={color}
                    onChange={(e) => onColorChange(e.target.value)}
                    className="absolute inset-0 size-full cursor-pointer opacity-0"
                  />
                </label>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="text-xs">
                Color
              </TooltipContent>
            </Tooltip>
          )}
        </div>
        <div className="ml-1 flex shrink-0 items-center gap-1">
          {onSave && hasChanges && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={onSave}
                  disabled={isSaving}
                  className="size-8 rounded-md text-primary hover:bg-accent disabled:opacity-50 cursor-pointer"
                  aria-label="Save & Close"
                >
                  {isSaving ? <Loader2 className="size-4 animate-spin" /> : <Check className="size-4" />}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="text-xs">
                Save & Close <kbd className="ml-1 opacity-70">⌘S</kbd>
              </TooltipContent>
            </Tooltip>
          )}
          {onExtractText && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={onExtractText}
                  disabled={isExtracting}
                  className="size-8 rounded-md text-muted-foreground hover:text-foreground hover:bg-secondary disabled:opacity-50"
                  aria-label="Extract Text"
                >
                  {isExtracting ? <Loader2 className="size-4 animate-spin" /> : <FileText className="size-4" />}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="text-xs">
                Extract Text (OCR)
              </TooltipContent>
            </Tooltip>
          )}
          {onDelete && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={onDelete}
                  className="size-8 rounded-md text-destructive hover:bg-destructive/10"
                  aria-label="Delete"
                >
                  <Trash2 className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" className="text-xs">
                Delete
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      </div>
    </TooltipProvider>
  );
});
