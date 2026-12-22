import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { prepareTools } from "@cooper/host";

const fixture = fileURLToPath(
  new URL(
    "../../../packages/core/test/fixtures/mcp-stdio-server.mjs",
    import.meta.url,
  ),
);

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeConfig(file: string, servers: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mcpServers: servers }), "utf8");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("prepareTools", () => {
  it("returns only built-in tools when no config exists", async () => {
    const home = tempDir("cooper-cli-home-");
    const root = tempDir("cooper-cli-root-");

    const prepared = await prepareTools({
      root,
      home,
      explicit: [],
      loadProject: false,
    });
    try {
      expect(prepared.tools.map((tool) => tool.name)).toEqual([
        "list_dir", "read", "grep", "write", "edit", "view_image", "git", "shell",
        "job_list", "job_output", "job_kill", "web_fetch", "web_search",
      ]);
      expect(prepared.mcp.statuses).toEqual([]);
      expect(prepared.mcp.warnings).toEqual([]);
    } finally {
      await prepared.close();
    }
  });

  it("does not load a project config without --mcp-project", async () => {
    const home = tempDir("cooper-cli-home-");
    const root = tempDir("cooper-cli-root-");
    writeConfig(path.join(root, ".cooper", "mcp.json"), {
      project: { command: "should-not-run" },
    });

    const prepared = await prepareTools({
      root,
      home,
      explicit: [],
      loadProject: false,
    });
    try {
      expect(prepared.mcp.warnings.join("\n")).toContain("--mcp-project");
      expect(prepared.mcp.statuses).toEqual([]);
      expect(prepared.tools.some((tool) => tool.name === "read")).toBe(
        true,
      );
    } finally {
      await prepared.close();
    }
  });

  it("assembles server tools and shared resource tools from an explicit config", async () => {
    const home = tempDir("cooper-cli-home-");
    const root = tempDir("cooper-cli-root-");
    const configFile = path.join(root, "mcp.json");
    writeConfig(configFile, {
      fixture: { command: process.execPath, args: [fixture] },
    });

    const prepared = await prepareTools({
      root,
      home,
      explicit: [configFile],
      loadProject: false,
    });
    try {
      expect(prepared.mcp.statuses).toEqual([
        { name: "fixture", ok: true, toolCount: 1 },
      ]);
      const names = prepared.tools.map((tool) => tool.name);
      expect(names).toContain("mcp__fixture__echo");
      expect(names).toContain("mcp_list_resources");
      expect(names).toContain("mcp_list_resource_templates");
      expect(names).toContain("mcp_read_resource");
    } finally {
      await prepared.close();
    }
  }, 20_000);

  it("fails on a missing explicit config", async () => {
    const home = tempDir("cooper-cli-home-");
    const root = tempDir("cooper-cli-root-");

    await expect(
      prepareTools({
        root,
        home,
        explicit: [path.join(root, "missing.json")],
        loadProject: false,
      }),
    ).rejects.toThrow(/MCP config not found/);
  });
});
