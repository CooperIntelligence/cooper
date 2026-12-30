import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { DESKTOP_CHROME_COLORS } from "../src/theme.js";

const srcDir = path.resolve(import.meta.dirname, "../src");
const css = readFileSync(path.join(srcDir, "styles.css"), "utf8");

it("keeps hex colors inside semantic custom properties", () => {
  const offenders = css.split("\n").filter((line) => /#[0-9a-fA-F]{3,8}\b/.test(line) && !line.includes("--"));
  expect(offenders).toEqual([]);
});

it("defines a dark color scheme and keeps window chrome colors in sync", () => {
  const darkBlock = css.match(/@media \(prefers-color-scheme: dark\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
  expect(darkBlock).toContain("color-scheme: dark");
  const lightSidebar = css.match(/--sidebar:\s*(#[0-9a-fA-F]{6})/)?.[1];
  const darkSidebar = darkBlock.match(/--sidebar:\s*(#[0-9a-fA-F]{6})/)?.[1];
  expect(lightSidebar).toBe(DESKTOP_CHROME_COLORS.light.background);
  expect(darkSidebar).toBe(DESKTOP_CHROME_COLORS.dark.background);
});

