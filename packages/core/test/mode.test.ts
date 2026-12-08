import { describe, expect, it } from "vitest";
import { isModeName, MODE_NAMES, MODES } from "../src/permission/mode.js";

describe("modes", () => {
  it("defines exactly the four user-facing modes", () => {
    expect(MODE_NAMES).toEqual(["plan", "ask", "acceptEdits", "auto"]);
    for (const name of MODE_NAMES) expect(MODES[name].name).toBe(name);
  });

  it("bundles a preset and a resolver for every mode", () => {
    expect(MODES.plan).toMatchObject({ preset: "plan", resolver: "none" });
    expect(MODES.ask).toMatchObject({ preset: "manual", resolver: "human" });
    expect(MODES.acceptEdits).toMatchObject({ preset: "acceptEdits", resolver: "human" });
    expect(MODES.auto).toMatchObject({ preset: "acceptEdits", resolver: "reviewer" });
  });

  it("recognizes only known mode names", () => {
    expect(isModeName("acceptEdits")).toBe(true);
    expect(isModeName("auto")).toBe(true);
    expect(isModeName("bypassPermissions")).toBe(false);
    expect(isModeName(undefined)).toBe(false);
  });
});
