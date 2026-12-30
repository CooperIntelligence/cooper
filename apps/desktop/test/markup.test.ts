import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const srcDir = path.resolve(import.meta.dirname, "../src");
const html = readFileSync(path.join(srcDir, "index.html"), "utf8");
const renderer = readFileSync(path.join(srcDir, "renderer.ts"), "utf8");
const setupCode = readFileSync(path.join(srcDir, "model-setup.ts"), "utf8");

function sectionBody(id: string): string {
  const start = html.indexOf(`id="${id}"`);
  expect(start, `missing #${id}`).toBeGreaterThanOrEqual(0);
  const openTagEnd = html.indexOf(">", start);
  const tag = html.slice(html.lastIndexOf("<", start) + 1, start).trim();
  const closeTag = `</${tag}>`;
  return html.slice(openTagEnd, html.indexOf(closeTag, openTagEnd));
}

function sectionIds(id: string): Set<string> {
  return new Set(Array.from(sectionBody(id).matchAll(/id="([^"]+)"/g), (match) => match[1]!));
}

it("disables native image dragging on static brand images", () => {
  const css = readFileSync(path.join(srcDir, "styles.css"), "utf8");
  const tags = Array.from(html.matchAll(/<img\b[^>]*>/g), (match) => match[0]);
  expect(tags.length).toBeGreaterThanOrEqual(3);
  for (const tag of tags) expect(tag, tag).toContain('draggable="false"');
  expect(css).toContain("-webkit-user-drag: none");
});

it("renders static chrome icons as inline SVG without native selects or data-URI CSP exceptions", () => {
  expect(html).not.toContain("⌨");
  expect(html).not.toContain("sidebar-icon");
  expect(html).not.toContain("<select");
  expect(html).toContain("img-src 'self';");
});

it("keeps every element() lookup backed by an element in index.html", () => {
  const ids = new Set(Array.from(html.matchAll(/id="([^"]+)"/g), (match) => match[1]!));
  const lookedUp = Array.from(renderer.matchAll(/\belement(?:<[^>]+>)?\("([^"]+)"\)/g), (match) => match[1]!);
  expect(lookedUp.length).toBeGreaterThan(30);
  for (const id of lookedUp) expect(ids.has(id), `renderer.ts looks up #${id}`).toBe(true);
});

it("queries form- and section-scoped controls from inside their containers", () => {
  const formIds = sectionIds("setup-form");
  const invalidIds = sectionIds("setup-invalid");
  for (const match of setupCode.matchAll(/\bform\.querySelector(?:<[^>]+>)?\("#([^"]+)"\)/g)) {
    expect(formIds.has(match[1]!), `form.querySelector #${match[1]}`).toBe(true);
  }
  for (const match of setupCode.matchAll(/\binvalid\.querySelector(?:<[^>]+>)?\("#([^"]+)"\)/g)) {
    expect(invalidIds.has(match[1]!), `invalid.querySelector #${match[1]}`).toBe(true);
  }
});
