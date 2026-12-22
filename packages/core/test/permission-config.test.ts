import { describe, expect, it } from "vitest";
import { parseRuleFile, RuleConfigError, mergeRuleFiles } from "../src/permission/config.js";

const file = (permissions: unknown) => JSON.stringify({ permissions });

describe("parseRuleFile", () => {
  it("parses ordered rules and tags their source", () => {
    const parsed = parseRuleFile(file([
      { action: "exec", resource: "git status *", effect: "allow" },
      { action: "fs.write", resource: "src/**", effect: "ask" },
    ]), "user");
    expect(parsed.warnings).toEqual([]);
    expect(parsed.rules).toEqual([
      { action: "exec", resource: "git status *", effect: "allow", source: "user" },
      { action: "fs.write", resource: "src/**", effect: "ask", source: "user" },
    ]);
  });

  it("accepts a file without permissions", () => {
    expect(parseRuleFile("{}", "user")).toEqual({ rules: [], warnings: [] });
  });

  it("parses background job action kinds", () => {
    const parsed = parseRuleFile(file([
      { action: "exec.background", resource: "npm test *", effect: "allow" },
      { action: "job.read", resource: "*", effect: "allow" },
      { action: "job.kill", resource: "job-x", effect: "deny" },
    ]), "user");
    expect(parsed.rules).toEqual([
      { action: "exec.background", resource: "npm test *", effect: "allow", source: "user" },
      { action: "job.read", resource: "*", effect: "allow", source: "user" },
      { action: "job.kill", resource: "job-x", effect: "deny", source: "user" },
    ]);
  });

  it("rejects invalid JSON", () => {
    expect(() => parseRuleFile("{", "user")).toThrow(RuleConfigError);
  });

  it.each([
    [{ action: "shell", resource: "*", effect: "allow" }],
    [{ action: "exec", resource: "*", effect: "permit" }],
    [{ action: "exec", resource: "", effect: "allow" }],
    [{ action: "exec", resource: "*", effect: "allow", extra: true }],
  ])("rejects an invalid rule %j", (rule) => {
    expect(() => parseRuleFile(file([rule]), "user")).toThrow(RuleConfigError);
  });

  it("drops project allow rules and reports them", () => {
    const parsed = parseRuleFile(file([
      { action: "exec", resource: "rm *", effect: "allow" },
      { action: "exec", resource: "rm *", effect: "deny" },
    ]), "project");
    expect(parsed.rules).toEqual([
      { action: "exec", resource: "rm *", effect: "deny", source: "project" },
    ]);
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toMatch(/project/i);
    expect(parsed.warnings[0]).toMatch(/allow/i);
  });

  it("keeps project ask and deny rules", () => {
    const parsed = parseRuleFile(file([
      { action: "fs.write", resource: "AGENTS.md", effect: "ask" },
    ]), "project");
    expect(parsed.rules).toHaveLength(1);
    expect(parsed.warnings).toEqual([]);
  });

  it("drops local allow rules and points at the user configuration", () => {
    const parsed = parseRuleFile(file([
      { action: "exec", resource: "*", effect: "allow" },
      { action: "exec", resource: "rm *", effect: "deny" },
    ]), "local");
    expect(parsed.rules).toEqual([
      { action: "exec", resource: "rm *", effect: "deny", source: "local" },
    ]);
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toMatch(/local/i);
    expect(parsed.warnings[0]).toMatch(/allow/i);
    expect(parsed.warnings[0]).toMatch(/user-level/i);
  });
});

describe("mergeRuleFiles", () => {
  it("keeps the caller order so the last match wins", () => {
    const user = parseRuleFile(file([
      { action: "exec", resource: "*", effect: "allow" },
    ]), "user");
    const local = parseRuleFile(file([
      { action: "exec", resource: "npm publish *", effect: "ask" },
    ]), "local");
    expect(mergeRuleFiles(user, local).map((rule) => rule.source)).toEqual(["user", "local"]);
    expect(mergeRuleFiles(user, local).map((rule) => rule.effect)).toEqual(["allow", "ask"]);
  });
});
