import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gitTool } from "../src/tools/git.js";
import type { ToolContext } from "../src/tools/tool.js";

let base = "";
let root = "";
let ctx: ToolContext;

beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "cooper-git-tool-test-"));
  root = path.join(base, "repo");
  await fs.mkdir(root, { recursive: true });
  ctx = { root };
});

afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true }).catch(() => undefined);
});

async function git(input: Parameters<typeof gitTool.execute>[0]) {
  return gitTool.execute(input, ctx);
}

describe("git tool", () => {
  it("maps operations to git actions", () => {
    expect(gitTool.actionOf?.({ operation: "status" })).toEqual({
      kind: "git.read",
      operation: "status",
    });
    expect(gitTool.actionOf?.({ operation: "commit", message: "x" })).toEqual({
      kind: "git.write",
      operation: "commit",
    });
    expect(gitTool.actionOf?.({ operation: "hook_install" })).toEqual({
      kind: "git.hooks",
      operation: "hook_install",
    });
  });

  it("initializes, stages, commits and logs", async () => {
    const init = await git({ operation: "init" });
    expect(init.isError).toBe(false);

    execFileSync("git", ["config", "user.name", "Cooper"], { cwd: root });
    execFileSync("git", ["config", "user.email", "cooper@example.com"], { cwd: root });

    const status = await git({ operation: "status" });
    expect(status.isError).toBe(false);
    expect(status.content).toContain("No commits yet");

    await fs.writeFile(path.join(root, "a.txt"), "hello\n");
    const add = await git({ operation: "add", paths: ["a.txt"] });
    expect(add.isError).toBe(false);

    const commit = await git({ operation: "commit", message: "init" });
    expect(commit.isError).toBe(false);

    const log = await git({ operation: "log" });
    expect(log.isError).toBe(false);
    expect(log.content).toContain("init");
  });

  it("installs a repository-tracked hook via core.hooksPath", async () => {
    await fs.mkdir(path.join(root, ".githooks"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".githooks", "pre-commit"),
      "#!/bin/sh\necho HOOK_RAN\n",
      { mode: 0o755 },
    );

    const installed = await git({ operation: "hook_install" });
    expect(installed.isError).toBeUndefined();
    expect(installed.content).toContain("core.hooksPath");

    const hooksPath = execFileSync("git", ["config", "--get", "core.hooksPath"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    expect(hooksPath).toBe(".githooks");

    await fs.writeFile(path.join(root, "b.txt"), "world\n");
    await git({ operation: "add", paths: ["b.txt"] });
    const commit = await git({ operation: "commit", message: "second" });
    expect(commit.isError).toBe(false);
    expect(commit.content).toContain("HOOK_RAN");
  });

  it("rejects paths outside the workspace", async () => {
    await expect(git({ operation: "add", paths: ["../outside.txt"] }))
      .rejects.toThrow(/outside/i);
  });

  it("rejects hooks outside the repository", async () => {
    await fs.writeFile(path.join(base, "outside-hook"), "#!/bin/sh\n");
    await expect(git({ operation: "hook_install", path: "../outside-hook" }))
      .rejects.toThrow(/outside|must live/i);
  });

  it("requires an identity before committing", async () => {
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    try {
      const separate = path.join(base, "no-identity");
      await fs.mkdir(separate);
      const separateCtx: ToolContext = { root: separate };
      await gitTool.execute({ operation: "init" }, separateCtx);
      await fs.writeFile(path.join(separate, "x.txt"), "x\n");
      await gitTool.execute({ operation: "add", paths: ["x.txt"] }, separateCtx);
      await expect(gitTool.execute({ operation: "commit", message: "x" }, separateCtx))
        .rejects.toThrow(/user\.name/);
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
    }
  });
});
