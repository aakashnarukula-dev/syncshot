export interface KeyboardShortcut {
  id: string;
  action: string;
  shortcut: string;
  enabled: boolean;
}

export const DEFAULT_SHORTCUTS: KeyboardShortcut[] = [
  { id: "region", action: "Capture Region", shortcut: "CommandOrControl+Shift+2", enabled: true },
  { id: "fullscreen", action: "Capture Screen", shortcut: "CommandOrControl+Shift+F", enabled: true },
  { id: "window", action: "Capture Window", shortcut: "CommandOrControl+Shift+W", enabled: true },
];

export function withDefaultShortcuts(saved: KeyboardShortcut[] = []): KeyboardShortcut[] {
  const savedIds = new Set(saved.map(({ id }) => id));
  return [...saved, ...DEFAULT_SHORTCUTS.filter(({ id }) => !savedIds.has(id))];
}
