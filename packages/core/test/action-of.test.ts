import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveAction } from "../src/permission/action.js";
import { makeRoots, type CanonicalRoots } from "../src/permission/contain.js";
import { editFileTool, grepTool, listDirTool, readFileTool, writeFileTool } from "../src/tools/fs.js";

let base = "";
let workspace = "";
let roots: CanonicalRoots;

beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "cooper-action-of-"));
  workspace = path.join(base, "ws");
  await fs.mkdir(path.join(workspace, "src"), { recursive: true });
  await fs.writeFile(path.join(workspace, "src", "app.ts"), "x");
  await fs.writeFile(path.join(base, "outside.txt"), "x");
  roots = await makeRoots({ workspace });
});

afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true }).catch(() => undefined);
});

describe("tool actionOf", () => {
  it("maps read to a read action", () => {
    expect(readFileTool.actionOf).toBeDefined();
    expect(readFileTool.actionOf?.({ path: "src/app.ts" })).toEqual({
      kind: "fs.read",
      path: "src/app.ts",
    });
  });

  it("maps list_dir to a read action on its target or the workspace root", () => {
    expect(listDirTool.actionOf?.({ path: "src" })).toEqual({ kind: "fs.read", path: "src" });
    expect(listDirTool.actionOf?.({})).toEqual({ kind: "fs.read", path: "." });
  });

  it("maps grep to a read action on its target or the workspace root", () => {
    expect(grepTool.actionOf?.({ pattern: "x", path: "src/app.ts" }))
      .toEqual({ kind: "fs.read", path: "src/app.ts" });
    expect(grepTool.actionOf?.({ pattern: "x" })).toEqual({ kind: "fs.read", path: "." });
  });

  it("maps write to a write action", () => {
    expect(writeFileTool.actionOf).toBeDefined();
    expect(writeFileTool.actionOf?.({ path: "src/new.ts", content: "" })).toEqual({
      kind: "fs.write",
      path: "src/new.ts",
    });
  });

  it("maps edit to a write action", () => {
    expect(editFileTool.actionOf).toBeDefined();
    expect(editFileTool.actionOf?.({
      path: "src/app.ts",
      old_string: "x",
      new_string: "y",
    })).toEqual({ kind: "fs.write", path: "src/app.ts" });
  });
});

describe("resolveAction", () => {
  it("resolves an in-workspace write", async () => {
    const action = await resolveAction({ kind: "fs.write", path: "src/new.ts" }, roots);
    expect(action).toEqual({
      kind: "fs.write",
      path: "src/new.ts",
      containment: {
        verdict: "inside",
        canonical: path.join(roots.workspace, "src", "new.ts"),
        root: roots.workspace,
      },
    });
  });

  it("resolves an out-of-workspace read with an empty path", async () => {
    const action = await resolveAction({ kind: "fs.read", path: path.join("..", "outside.txt") }, roots);
    expect(action.kind).toBe("fs.read");
    if (action.kind === "fs.read") {
      expect(action.path).toBe("");
      expect(action.containment.verdict).toBe("outside");
    }
  });

  it("resolves an exec action with no segments yet", async () => {
    expect(await resolveAction({ kind: "exec", command: "git status" }, roots)).toEqual({
      kind: "exec",
      command: "git status",
      cwd: roots.workspace,
      analyzable: false,
      segments: [],
    });
  });

  it("resolves a net action through the URL parser", async () => {
    expect(await resolveAction({ kind: "net", url: "https://Docs.Example.com/x" }, roots)).toEqual({
      kind: "net",
      url: "https://Docs.Example.com/x",
      host: "docs.example.com",
    });
  });

  it("resolves an mcp action", async () => {
    expect(await resolveAction({ kind: "mcp", server: "github", tool: "create_issue" }, roots)).toEqual({
      kind: "mcp",
      server: "github",
      tool: "create_issue",
    });
  });

  it("passes a skill read through without containment", async () => {
    expect(await resolveAction({ kind: "skill.read", ref: "project:review", file: "notes.md" }, roots))
      .toEqual({ kind: "skill.read", ref: "project:review", file: "notes.md" });
  });

  it("passes a catalog browse through without a ref", async () => {
    expect(await resolveAction({ kind: "skill.read" }, roots)).toEqual({ kind: "skill.read" });
  });

  it("passes an mcp resource read through", async () => {
    expect(await resolveAction({ kind: "mcp.read", server: "docs", uri: "file:///guide.md" }, roots))
      .toEqual({ kind: "mcp.read", server: "docs", uri: "file:///guide.md" });
    expect(await resolveAction({ kind: "mcp.read", server: "docs" }, roots))
      .toEqual({ kind: "mcp.read", server: "docs" });
  });
});
