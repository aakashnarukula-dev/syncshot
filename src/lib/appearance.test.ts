import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initializeAppearance, selectAppearance } from "./appearance";

let os: EventTarget & { matches: boolean };
let reduced: boolean;
let dispose: () => void;
beforeEach(() => {
  os = Object.assign(new EventTarget(), { matches: false });
  reduced = false;
  vi.stubGlobal("matchMedia", (query: string) => query.includes("color-scheme") ? os : { matches: reduced });
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  dispose = initializeAppearance();
});

it("follows the system and can switch appearance when preferences cannot be saved", () => {
  dispose();
  const fail = () => { throw new DOMException("Storage is unavailable", "SecurityError"); };
  vi.stubGlobal("localStorage", { getItem: fail, setItem: fail });
  os.matches = true;
  dispose = initializeAppearance();
  expect(document.documentElement.style.colorScheme).toBe("dark");
  reduced = true;
  selectAppearance("light", 5, 6);
  expect(document.documentElement.style.colorScheme).toBe("light");
});
afterEach(() => {
  dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "startViewTransition");
});

it("follows system changes until an explicit override, including after restart", () => {
  os.matches = true;
  os.dispatchEvent(new Event("change"));
  expect(document.documentElement.style.colorScheme).toBe("dark");
  reduced = true;
  const start = vi.fn();
  Object.defineProperty(document, "startViewTransition", { configurable: true, value: start });
  selectAppearance("light", 5, 6);
  expect(start).not.toHaveBeenCalled();
  dispose();
  dispose = initializeAppearance();
  expect(document.documentElement.style.colorScheme).toBe("light");
  localStorage.setItem("syncshot.appearance", "system");
  window.dispatchEvent(new StorageEvent("storage", { key: "syncshot.appearance" }));
  expect(document.documentElement.style.colorScheme).toBe("dark");
});

it("reveals from the pressed control and ignores superseded callbacks", async () => {
  const callbacks: (() => void)[] = [];
  const skipped = vi.fn();
  Object.defineProperty(document, "startViewTransition", { configurable: true, value: (apply: () => void) => {
    callbacks.push(apply);
    return { ready: Promise.resolve(), finished: Promise.resolve(), skipTransition: skipped };
  } });
  selectAppearance("dark", 25, 50);
  expect(document.documentElement.style.getPropertyValue("--reveal-y")).toBe("50px");
  selectAppearance("light", 8, 12);
  callbacks[0]();
  expect(skipped).toHaveBeenCalled();
  expect(localStorage.getItem("syncshot.appearance")).toBe("light");
  selectAppearance("dark", 22, 22);
  callbacks[1]();
  expect(document.documentElement.classList.contains("dark")).toBe(true);
  selectAppearance("light", 55, 66);
  callbacks[2]();
  expect(document.documentElement.classList.contains("dark")).toBe(false);
  await Promise.resolve();
});
