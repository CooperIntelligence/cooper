import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Containment } from "../src/permission/contain.js";
import {
  execAction,
  fileAction,
  mcpAction,
  netAction,
  type Action,
} from "../src/permission/action.js";

const root = path.join(os.tmpdir(), "cooper-action-root");

const inside: Containment = {
  verdict: "inside",
  canonical: path.join(root, "src", "app.ts"),
  root,
};

describe("fileAction", () => {
  it("derives a workspace-relative posix path", () => {
    const action = fileAction("fs.write", inside);
    expect(action).toEqual({
      kind: "fs.write",
      path: "src/app.ts",
      containment: inside,
    });
  });

  it("keeps an empty path when containment is not inside", () => {
    const outside: Containment = {
      verdict: "outside",
      canonical: path.join(os.tmpdir(), "elsewhere", "x.ts"),
    };
    expect(fileAction("fs.read", outside)).toEqual({
      kind: "fs.read",
      path: "",
      containment: outside,
    });
  });

  it("keeps an empty path when containment is unknown", () => {
    const unknown: Containment = { verdict: "unknown", reason: "dangling link" };
    expect(fileAction("fs.read", unknown)).toMatchObject({
      kind: "fs.read",
      path: "",
    });
  });
});

describe("execAction", () => {
  it("copies the command, cwd and segments", () => {
    const analysis = { analyzable: true, segments: ["npm test", "git status"] };
    const action = execAction("npm test && git status", root, analysis);
    expect(action).toEqual({
      kind: "exec",
      command: "npm test && git status",
      cwd: root,
      analyzable: true,
      segments: ["npm test", "git status"],
    });
    expect(action.segments).not.toBe(analysis.segments);
  });

  it("carries an unanalyzable command with no segments", () => {
    const action = execAction('node -e "x" && rm -rf /', root, {
      analyzable: false,
      segments: [],
    });
    expect(action.analyzable).toBe(false);
    expect(action.segments).toEqual([]);
  });
});

describe("netAction", () => {
  it("extracts a lowercased host and preserves the url", () => {
    const action = netAction("https://Docs.Example.COM/a?b=1");
    expect(action).toEqual({
      kind: "net",
      url: "https://Docs.Example.COM/a?b=1",
      host: "docs.example.com",
    });
  });

  it("rejects an invalid url", () => {
    expect(() => netAction("not a url")).toThrow();
  });
});

describe("mcpAction", () => {
  it("keeps server and tool unchanged", () => {
    expect(mcpAction("github", "create_issue")).toEqual({
      kind: "mcp",
      server: "github",
      tool: "create_issue",
    });
  });
});

describe("Action union", () => {
  it("narrows on kind", () => {
    const actions: Action[] = [
      fileAction("fs.read", inside),
      execAction("ls", root, { analyzable: true, segments: ["ls"] }),
      netAction("https://example.com"),
      mcpAction("fs", "read"),
      { kind: "skill.read", ref: "project:review" },
      { kind: "mcp.read", server: "docs" },
    ];
    const kinds = actions.map((action) => action.kind);
    expect(kinds).toEqual(["fs.read", "exec", "net", "mcp", "skill.read", "mcp.read"]);
  });
});
