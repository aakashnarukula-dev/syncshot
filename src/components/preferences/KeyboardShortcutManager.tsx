import { useState, useEffect, useCallback, useRef } from "react";
import { Store } from "@tauri-apps/plugin-store";
import { toast } from "sonner";
import { Keyboard, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";

export interface KeyboardShortcut {
  id: string;
  action: string;
  shortcut: string;
  enabled: boolean;
}

const DEFAULT_SHORTCUTS: KeyboardShortcut[] = [
  { id: "region", action: "Capture Region", shortcut: "CommandOrControl+Shift+2", enabled: true },
  { id: "fullscreen", action: "Capture Screen", shortcut: "CommandOrControl+Shift+F", enabled: false },
  { id: "window", action: "Capture Window", shortcut: "CommandOrControl+Shift+D", enabled: false },
];

function formatShortcut(shortcut: string): string {
  return shortcut
    .replace(/CommandOrControl/g, "⌘")
    .replace(/Command/g, "⌘")
    .replace(/Control/g, "⌃")
    .replace(/Shift/g, "⇧")
    .replace(/Alt/g, "⌥")
    .replace(/Option/g, "⌥")
    .replace(/\+/g, "");
}

// Convert a keyboard event to Tauri shortcut format
function keyEventToShortcut(e: KeyboardEvent): string | null {
  const parts: string[] = [];
  
  // Build modifier string
  if (e.metaKey || e.ctrlKey) {
    parts.push("CommandOrControl");
  }
  if (e.shiftKey) {
    parts.push("Shift");
  }
  if (e.altKey) {
    parts.push("Alt");
  }
  
  // Get the key - ignore modifier-only presses
  const key = e.key;
  if (["Control", "Shift", "Alt", "Meta", "Command"].includes(key)) {
    return null; // Still waiting for the main key
  }
  
  // Need at least one modifier for a valid shortcut
  if (parts.length === 0) {
    return null;
  }
  
  // Convert key to proper format
  let keyName = key.toUpperCase();
  
  // Handle special keys
  if (key === " ") keyName = "Space";
  else if (key === "ArrowUp") keyName = "Up";
  else if (key === "ArrowDown") keyName = "Down";
  else if (key === "ArrowLeft") keyName = "Left";
  else if (key === "ArrowRight") keyName = "Right";
  else if (key === "Escape") keyName = "Escape";
  else if (key === "Enter") keyName = "Enter";
  else if (key === "Tab") keyName = "Tab";
  else if (key === "Backspace") keyName = "Backspace";
  else if (key === "Delete") keyName = "Delete";
  else if (key.length === 1) keyName = key.toUpperCase();
  else if (key.startsWith("F") && !isNaN(parseInt(key.slice(1)))) keyName = key; // F1-F12
  
  parts.push(keyName);
  
  return parts.join("+");
}

export function KeyboardShortcutManager() {
  const [shortcuts, setShortcuts] = useState<KeyboardShortcut[]>(DEFAULT_SHORTCUTS);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [recordedShortcut, setRecordedShortcut] = useState<string | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const recordingRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const loadShortcuts = async () => {
      try {
        const store = await Store.load("settings.json");
        const saved = await store.get<KeyboardShortcut[]>("keyboardShortcuts");
        if (saved && saved.length > 0) {
          // Merge saved shortcuts with defaults, preserving all saved values
          // Only add missing default shortcuts that don't exist in saved
          const savedIds = new Set(saved.map((s) => s.id));
          const missingDefaults = DEFAULT_SHORTCUTS.filter((d) => !savedIds.has(d.id));
          const mergedShortcuts = [...saved, ...missingDefaults];
          setShortcuts(mergedShortcuts);
        } else {
          setShortcuts(DEFAULT_SHORTCUTS);
        }
      } catch (err) {
        console.error("Failed to load shortcuts:", err);
        setShortcuts(DEFAULT_SHORTCUTS);
      }
    };
    loadShortcuts();
  }, []);

  // Keyboard recording effect
  useEffect(() => {
    if (!isRecording || !editingId) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      // Escape cancels recording
      if (e.key === "Escape") {
        setIsRecording(false);
        setEditingId(null);
        setRecordedShortcut(null);
        return;
      }

      const shortcut = keyEventToShortcut(e);
      if (shortcut) {
        setRecordedShortcut(shortcut);
      }
    };

    const handleKeyUp = async (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      // Only save when we have a recorded shortcut and user releases a key
      if (recordedShortcut && editingId) {
        const newShortcuts = shortcuts.map((s) =>
          s.id === editingId ? { ...s, shortcut: recordedShortcut } : s
        );
        setShortcuts(newShortcuts);
        
        try {
          const store = await Store.load("settings.json");
          await store.set("keyboardShortcuts", newShortcuts);
          await store.save();
          toast.success("Shortcut updated");
        } catch (err) {
          console.error("Failed to save shortcuts:", err);
          toast.error("Failed to save shortcuts");
        }

        setIsRecording(false);
        setEditingId(null);
        setRecordedShortcut(null);
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);

    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
    };
  }, [isRecording, editingId, recordedShortcut, shortcuts]);

  const saveShortcuts = useCallback(async (newShortcuts: KeyboardShortcut[]) => {
    try {
      const store = await Store.load("settings.json");
      await store.set("keyboardShortcuts", newShortcuts);
      await store.save();
    } catch (err) {
      console.error("Failed to save shortcuts:", err);
      toast.error("Failed to save shortcuts");
    }
  }, []);

  const handleStartRecording = useCallback((shortcut: KeyboardShortcut) => {
    setEditingId(shortcut.id);
    setRecordedShortcut(null);
    setIsRecording(true);
    // Focus the recording button to capture keyboard events
    setTimeout(() => recordingRef.current?.focus(), 0);
  }, []);

  const handleCancelRecording = useCallback(() => {
    setIsRecording(false);
    setEditingId(null);
    setRecordedShortcut(null);
  }, []);

  const handleToggle = useCallback(async (id: string) => {
    const newShortcuts = shortcuts.map((s) =>
      s.id === id ? { ...s, enabled: !s.enabled } : s
    );
    setShortcuts(newShortcuts);
    await saveShortcuts(newShortcuts);
  }, [shortcuts, saveShortcuts]);

  const handleDelete = useCallback(async (id: string) => {
    const newShortcuts = shortcuts.filter((s) => s.id !== id);
    setShortcuts(newShortcuts);
    await saveShortcuts(newShortcuts);
    toast.success("Shortcut removed");
  }, [shortcuts, saveShortcuts]);

  const handleAdd = useCallback(() => {
    const newId = `custom-${Date.now()}`;
    const newShortcut: KeyboardShortcut = {
      id: newId,
      action: "New Action",
      shortcut: "CommandOrControl+Shift+5",
      enabled: false,
    };
    const newShortcuts = [...shortcuts, newShortcut];
    setShortcuts(newShortcuts);
    saveShortcuts(newShortcuts);
    // Start recording for the new shortcut
    setTimeout(() => handleStartRecording(newShortcut), 100);
  }, [shortcuts, saveShortcuts, handleStartRecording]);

  const hasCustomShortcuts = shortcuts.some(({ id }) => id.startsWith("custom-"));

  return (
    <section aria-labelledby="keyboard-shortcuts" className="min-w-0 space-y-4 rounded-2xl border border-border bg-card p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="grid size-9 shrink-0 place-items-center rounded-full bg-secondary text-secondary-foreground">
            <Keyboard className="size-4" aria-hidden="true" />
          </div>
          <h2 id="keyboard-shortcuts" className="text-base font-medium">Keyboard shortcuts</h2>
        </div>
        <Button type="button" size="sm" className="rounded-full" onClick={handleAdd}>
          <Plus className="size-4" aria-hidden="true" />
          Add
        </Button>
      </div>

      <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-background">
        {shortcuts.map((shortcut) => (
          <li key={shortcut.id} className="flex min-h-16 items-center gap-3 px-4 py-2">
            {editingId === shortcut.id && isRecording ? (
              <>
                <button type="button" ref={recordingRef}
                  className="min-w-0 flex-1 rounded-lg border border-primary bg-card px-3 py-2 text-left text-sm">
                  {recordedShortcut ? formatShortcut(recordedShortcut) : "Press shortcut…"}
                </button>
                <Button type="button" size="sm" variant="ghost" onClick={handleCancelRecording}>Cancel</Button>
              </>
            ) : (
              <>
                <span className="min-w-0 flex-1 text-sm font-medium">{shortcut.action}</span>
                <button
                  type="button"
                  onClick={() => handleStartRecording(shortcut)}
                  className="grid min-w-16 shrink-0 place-items-center rounded-lg border border-border bg-card px-2.5 py-1.5 font-mono text-xs hover:bg-muted"
                  aria-label={`Edit ${shortcut.action} shortcut, currently ${formatShortcut(shortcut.shortcut)}`}
                >
                  {formatShortcut(shortcut.shortcut)}
                </button>
              </>
            )}
            <Switch checked={shortcut.enabled} onCheckedChange={() => handleToggle(shortcut.id)}
              aria-label={`Enable ${shortcut.action} shortcut`} />
            {hasCustomShortcuts && (
              <div className="grid w-9 shrink-0 place-items-center">
                {shortcut.id.startsWith("custom-") && (
                  <Button type="button" variant="ghost" size="icon" onClick={() => handleDelete(shortcut.id)}
                    aria-label={`Delete ${shortcut.action} shortcut`}>
                    <Trash2 className="size-4" aria-hidden="true" />
                  </Button>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
