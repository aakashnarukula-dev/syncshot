import { describe, expect, it } from "vitest";
import { withDefaultShortcuts } from "./keyboardShortcuts";

describe("default capture shortcuts", () => {
  it("enables all three capture modes on a fresh install", () => {
    expect(withDefaultShortcuts().map(({ shortcut, enabled }) => [shortcut, enabled])).toEqual([
      ["CommandOrControl+Shift+2", true],
      ["CommandOrControl+Shift+F", true],
      ["CommandOrControl+Shift+W", true],
    ]);
  });

  it("preserves saved keys and enabled settings after relaunch", () => {
    const window = { id: "window", action: "Capture Window", shortcut: "CommandOrControl+Shift+D", enabled: false };
    expect(withDefaultShortcuts([window]).find(({ id }) => id === "window")).toEqual(window);
  });
});
