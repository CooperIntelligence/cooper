import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveAction } from "../src/permission/action.js";
import { makeRoots, type CanonicalRoots } from "../src/permission/contain.js";
import { createRunCommandTool, type CommandShell } from "../src/tools/shell.js";

let base = "";
let roots: CanonicalRoots;

beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "cooper-shell-actions-"));
  roots = await makeRoots({ workspace: base });
});

afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true }).catch(() => undefined);
});

const tool = (kind: CommandShell["kind"]) =>
  createRunCommandTool({ kind, executable: kind === "cmd" ? "C:\\Windows\\System32\\cmd.exe" : "/bin/sh" });

describe("shell actionOf", () => {
  it("splits a compound command for a posix shell", () => {
    expect(tool("bash").actionOf?.({
      command: "git status && npm test",
      description: "check",
    })).toEqual({
      kind: "exec",
      command: "git status && npm test",
      analysis: { analyzable: true, segments: ["git status", "npm test"] },
    });
  });

  it("keeps a relative cwd", () => {
    expect(tool("bash").actionOf?.({
      command: "ls",
      description: "list",
      cwd: "src",
    })).toMatchObject({ kind: "exec", cwd: "src" });
  });

  it("refuses a powershell variable", () => {
    const action = tool("powershell").actionOf?.({
      command: "Write-Host $env:PATH",
      description: "read env",
    });
    expect(action).toMatchObject({ kind: "exec", analysis: { analyzable: false } });
  });

  it("refuses a cmd variable", () => {
    const action = tool("cmd").actionOf?.({ command: "echo %PATH%", description: "read env" });
    expect(action).toMatchObject({ kind: "exec", analysis: { analyzable: false } });
  });
});

describe("resolveAction with shell analysis", () => {
  it("keeps the analyzer result", async () => {
    const action = await resolveAction({
      kind: "exec",
      command: "git status",
      analysis: { analyzable: true, segments: ["git status"] },
    }, roots);
    expect(action).toEqual({
      kind: "exec",
      command: "git status",
      cwd: base,
      analyzable: true,
      segments: ["git status"],
    });
  });

  it("stays fail-closed without an analysis", async () => {
    const action = await resolveAction({ kind: "exec", command: "git status" }, roots);
    expect(action).toEqual({
      kind: "exec",
      command: "git status",
      cwd: base,
      analyzable: false,
      segments: [],
    });
  });
});
