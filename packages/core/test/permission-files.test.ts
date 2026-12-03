import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RuleConfigError } from "../src/permission/config.js";
import { loadPermissionRules } from "../src/permission/files.js";

let base = "";

beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "cooper-permission-files-"));
});

afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true }).catch(() => undefined);
});

async function workspace(name: string): Promise<string> {
  const root = path.join(base, name);
  await fs.mkdir(path.join(root, ".cooper"), { recursive: true });
  return root;
}

const write = (root: string, file: string, value: unknown) =>
  fs.writeFile(path.join(root, ".cooper", file), JSON.stringify(value));

describe("loadPermissionRules", () => {
  it("merges user, local and project rules in that order", async () => {
    const root = await workspace("merge");
    await write(root, "permissions.local.json", {
      permissions: [{ action: "exec", resource: "npm publish *", effect: "ask" }],
    });
    await write(root, "permissions.json", {
      permissions: [{ action: "exec", resource: "rm *", effect: "deny" }],
    });

    const loaded = await loadPermissionRules({
      workspace: root,
      user: {
        file: "config.json",
        value: [{ action: "exec", resource: "*", effect: "allow" }],
      },
    });

    expect(loaded.warnings).toEqual([]);
    expect(loaded.rules.map((rule) => [rule.source, rule.resource, rule.effect])).toEqual([
      ["user", "*", "allow"],
      ["local", "npm publish *", "ask"],
      ["project", "rm *", "deny"],
    ]);
  });

  it("works with only user rules and no files", async () => {
    const root = path.join(base, "empty");
    await fs.mkdir(root, { recursive: true });
    const loaded = await loadPermissionRules({
      workspace: root,
      user: { file: "config.json", value: [{ action: "fs.write", resource: "src/**", effect: "allow" }] },
    });
    expect(loaded.rules).toHaveLength(1);
    expect(loaded.rules[0]).toMatchObject({ source: "user", action: "fs.write" });
  });

  it("drops project allow rules with a warning", async () => {
    const root = await workspace("project-allow");
    await write(root, "permissions.json", {
      permissions: [{ action: "exec", resource: "git push *", effect: "allow" }],
    });
    const loaded = await loadPermissionRules({ workspace: root });
    expect(loaded.rules).toEqual([]);
    expect(loaded.warnings).toHaveLength(1);
    expect(loaded.warnings[0]).toContain("permissions.json");
  });

  it("drops local allow rules and keeps local ask/deny rules", async () => {
    const root = await workspace("local-allow");
    await write(root, "permissions.local.json", {
      permissions: [
        { action: "exec", resource: "*", effect: "allow" },
        { action: "exec", resource: "npm publish *", effect: "ask" },
        { action: "fs.write", resource: "src/**", effect: "deny" },
      ],
    });
    const loaded = await loadPermissionRules({ workspace: root });
    expect(loaded.rules.map((rule) => [rule.source, rule.resource, rule.effect])).toEqual([
      ["local", "npm publish *", "ask"],
      ["local", "src/**", "deny"],
    ]);
    expect(loaded.warnings).toHaveLength(1);
    expect(loaded.warnings[0]).toContain("permissions.local.json");
    expect(loaded.warnings[0]).toMatch(/allow/i);
  });

  it("rejects an invalid file and names it", async () => {
    const root = await workspace("invalid");
    await fs.writeFile(path.join(root, ".cooper", "permissions.json"), "{");
    await expect(loadPermissionRules({ workspace: root })).rejects.toThrow(RuleConfigError);
    await expect(loadPermissionRules({ workspace: root })).rejects.toThrow(/permissions\.json/);
  });

  it("rejects an invalid user rule list", async () => {
    const root = await workspace("invalid-user");
    await expect(loadPermissionRules({
      workspace: root,
      user: { file: "config.json", value: [{ action: "shell", resource: "*", effect: "allow" }] },
    })).rejects.toThrow(RuleConfigError);
  });
});
