import { describe, expect, it } from "vitest";
import type { SkillCatalog } from "../src/skills.js";
import { createSkillTool } from "../src/tools/skill.js";
import { createWebFetchTool } from "../src/tools/web-fetch.js";
import { createWebSearchTool } from "../src/tools/web-search.js";

function skill(name: string, scope: "project" | "user") {
  return {
    name,
    description: `${name} skill`,
    scope,
    source: "cooper" as const,
    anchor: "",
    relativeDirectory: "",
    directory: "",
  };
}

function catalog(...skills: ReturnType<typeof skill>[]): SkillCatalog {
  return {
    skills: new Map(skills.map((entry) => [`${entry.scope}:${entry.name}`, entry])),
    warnings: [],
  };
}

const unique = catalog(skill("review", "project"));

const shared = catalog(skill("review", "project"), skill("review", "user"));

describe("load_skill actionOf", () => {
  it("browses the catalog as a ref-less skill read", () => {
    const tool = createSkillTool(unique);
    expect(tool.actionOf?.({})).toEqual({ kind: "skill.read" });
  });

  it("resolves a unique bare name to the canonical ref", () => {
    const tool = createSkillTool(unique);
    expect(tool.actionOf?.({ name: "review" })).toEqual({ kind: "skill.read", ref: "review" });
  });

  it("qualifies a name that exists in both scopes", () => {
    const tool = createSkillTool(shared);
    expect(tool.actionOf?.({ name: "project:review" })).toEqual({
      kind: "skill.read",
      ref: "project:review",
    });
  });

  it("keeps the bundled file as metadata", () => {
    const tool = createSkillTool(unique);
    expect(tool.actionOf?.({ name: "review", file: "notes.md" })).toEqual({
      kind: "skill.read",
      ref: "review",
      file: "notes.md",
    });
  });

  it("throws for an unknown skill instead of inventing a ref", () => {
    const tool = createSkillTool(unique);
    expect(() => tool.actionOf?.({ name: "missing" })).toThrow(/Unknown skill/);
  });
});

describe("web actionOf", () => {
  it("maps web_fetch to a net action with the parsed url", () => {
    const tool = createWebFetchTool();
    expect(tool.actionOf?.({ url: "https://DOCS.Example.com/a?b=1" })).toEqual({
      kind: "net",
      url: "https://docs.example.com/a?b=1",
    });
  });

  it("throws for a web_fetch url that cannot be authorized", () => {
    const tool = createWebFetchTool();
    expect(() => tool.actionOf?.({ url: "not a url" })).toThrow();
  });

  it("maps web_search to its fixed endpoint", () => {
    const tool = createWebSearchTool();
    expect(tool.actionOf?.({ query: "cooper", limit: 5 })).toEqual({
      kind: "net",
      url: "https://api.tavily.com/search",
    });
  });
});
