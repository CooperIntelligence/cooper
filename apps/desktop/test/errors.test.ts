import { describe, expect, it } from "vitest";
import { formatErrorMessage } from "../src/errors.js";

describe("formatErrorMessage", () => {
  it("strips Electron IPC wrapper prefixes", () => {
    expect(formatErrorMessage(new Error("Error invoking remote method 'cooper:submit': Error: Model timed out")))
      .toBe("Model timed out");
    expect(formatErrorMessage(new Error("Error invoking remote method 'cooper:open': custom failure")))
      .toBe("custom failure");
  });

  it("leaves plain errors and non-error values readable", () => {
    expect(formatErrorMessage(new Error("Open a workspace first."))).toBe("Open a workspace first.");
    expect(formatErrorMessage("plain string failure")).toBe("plain string failure");
    expect(formatErrorMessage(42)).toBe("42");
  });
});
