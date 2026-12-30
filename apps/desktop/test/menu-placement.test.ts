import { describe, expect, it } from "vitest";
import { computeMenuPosition } from "../src/menu-placement.js";

describe("computeMenuPosition", () => {
  it("opens above a bottom composer anchor without crossing the right viewport edge", () => {
    const pos = computeMenuPosition({
      anchor: { left: 960, top: 690, right: 1140, bottom: 722, width: 180, height: 32 },
      menuWidth: 320,
      menuHeight: 210,
      viewportWidth: 1150,
      viewportHeight: 790,
    });
    expect(pos.top + 210).toBeLessThanOrEqual(690 - 6);
    expect(pos.left + pos.width).toBeLessThanOrEqual(1150 - 8);
    expect(pos.left).toBeGreaterThanOrEqual(8);
  });

  it("clamps tall menus inside the viewport even when neither side has full space", () => {
    const pos = computeMenuPosition({
      anchor: { left: 100, top: 300, right: 300, bottom: 340, width: 200, height: 40 },
      menuWidth: 200,
      menuHeight: 900,
      viewportWidth: 800,
      viewportHeight: 600,
      preferAbove: false,
    });
    expect(pos.top).toBeGreaterThanOrEqual(8);
    expect(pos.top + 584).toBeLessThanOrEqual(600 - 8);
  });

  it("opens below a form field near the middle of the screen when space allows", () => {
    const pos = computeMenuPosition({
      anchor: { left: 400, top: 300, right: 820, bottom: 338, width: 420, height: 38 },
      menuWidth: 420,
      menuHeight: 140,
      viewportWidth: 1200,
      viewportHeight: 800,
      preferAbove: false,
    });
    expect(pos.top).toBe(344);
    expect(pos.width).toBe(420);
  });
});
