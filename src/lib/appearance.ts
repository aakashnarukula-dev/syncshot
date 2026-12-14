import { useSyncExternalStore } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

export const appearances = ["system", "light", "dark"] as const;
export type Appearance = (typeof appearances)[number];
const key = "syncshot.appearance";
const subscribers = new Set<() => void>();
let mode: Appearance = "system";
let dark = false;
let colorQuery: MediaQueryList;
let transition: ViewTransition | undefined;
let revision = 0;

function readPreference(): Appearance {
  try {
    const saved = window.localStorage.getItem(key);
    return saved === "dark" || saved === "light" ? saved : "system";
  } catch {
    return "system";
  }
}

function resolveDark(value: Appearance) {
  return value === "dark" || (value === "system" && colorQuery.matches);
}

function apply(value: Appearance) {
  mode = value;
  dark = resolveDark(value);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
  subscribers.forEach((notify) => notify());
}

function setNative(value: Appearance) {
  if ("__TAURI_INTERNALS__" in window) {
    void getCurrentWindow().setTheme(value === "system" ? null : value).catch(console.error);
  }
}

export function initializeAppearance() {
  colorQuery = matchMedia("(prefers-color-scheme: dark)");
  function restore() {
    revision++;
    transition?.skipTransition();
    const saved = readPreference();
    setNative(saved);
    apply(saved);
  }
  restore();
  function systemChanged() { if (mode === "system") apply(mode); }
  function storageChanged(event: StorageEvent) {
    if (event.key === key || event.key === null) restore();
  }
  colorQuery.addEventListener("change", systemChanged);
  window.addEventListener("storage", storageChanged);
  return () => {
    colorQuery.removeEventListener("change", systemChanged);
    window.removeEventListener("storage", storageChanged);
  };
}

export function selectAppearance(next: Appearance, x: number, y: number) {
  const request = ++revision;
  transition?.skipTransition();
  transition = undefined;
  const change = () => {
    if (request !== revision) return;
    apply(next);
    try {
      window.localStorage.setItem(key, next);
    } catch {
      // The appearance still works for this session when storage is unavailable.
    }
    setNative(next);
  };
  if (resolveDark(next) === dark || !document.startViewTransition ||
      matchMedia("(prefers-reduced-motion: reduce)").matches) {
    change();
    return;
  }
  const root = document.documentElement;
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  root.style.setProperty("--reveal-x", x + "px");
  root.style.setProperty("--reveal-y", y + "px");
  root.style.setProperty("--reveal-radius", radius + "px");
  const current = document.startViewTransition(change);
  transition = current;
  void current.ready.catch(() => {}); // Superseded transitions reject ready.
  void current.finished.finally(() => {
    if (transition === current) transition = undefined;
  });
}

function subscribe(notify: () => void) {
  subscribers.add(notify);
  return () => { subscribers.delete(notify); };
}

export const useAppearance = () => useSyncExternalStore(subscribe, () => mode);
export const useDarkAppearance = () => useSyncExternalStore(subscribe, () => dark);
