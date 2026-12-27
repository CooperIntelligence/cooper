import { describe, expect, it } from "vitest";
import { formatRelativeTime, presentToolRow, reasoningPreview, toolIconKind } from "../src/tool-presentation.js";

describe("tool row presentation", () => {
  it("collapses shell summaries into a clean one-line description and keeps command + output in detail", () => {
    const row = presentToolRow({
      toolName: "shell",
      summary: "List build scripts to find the entry point · [git-bash · cwd: .]\n$ ls -la /d/projects/cooper/scripts",
      text: "build.mjs\nbuild-internal.ps1\n",
      durationMs: 850,
    });
    expect(row).toMatchObject({
      icon: "terminal",
      label: "List build scripts to find the entry point",
      statusText: "",
      tone: "ok",
    });
    expect(row.detail).toContain("$ ls -la /d/projects/cooper/scripts");
    expect(row.detail).toContain("build-internal.ps1");
  });

  it("hides the noisy Completed label on success but surfaces error, denied, and running tones", () => {
    const ok = presentToolRow({ toolName: "read", summary: "Read package.json", text: "{}" });
    expect(ok).toMatchObject({ icon: "read", label: "Read package.json", statusText: "", tone: "ok" });

    expect(presentToolRow({ toolName: "read", summary: "Read package.json", text: "boom", isError: true }))
      .toMatchObject({ statusText: "Failed", tone: "error", detail: "boom" });
    expect(presentToolRow({ toolName: "edit", summary: "Edit a.ts", text: "denied", status: "denied", isError: true }))
      .toMatchObject({ statusText: "Denied", tone: "denied" });
    expect(presentToolRow({ toolName: "shell", summary: "Build", text: "", running: true }))
      .toMatchObject({ statusText: "Running", tone: "running" });
  });

  it("keeps multiline write/edit preview lines in expandable detail rather than the collapsed row", () => {
    const row = presentToolRow({
      toolName: "edit",
      summary: "Edit src/a.ts\n- old line\n+ new line",
      text: "Replaced 1 occurrence(s) in src/a.ts",
    });
    expect(row.label).toBe("Edit src/a.ts");
    expect(row.detail).toBe("- old line\n+ new line\n\nReplaced 1 occurrence(s) in src/a.ts");
  });

  it("maps known and MCP-like names to icons", () => {
    expect(toolIconKind("grep")).toBe("search");
    expect(toolIconKind("list_dir")).toBe("list");
    expect(toolIconKind("web_fetch")).toBe("globe");
    expect(toolIconKind("job_output")).toBe("job");
    expect(toolIconKind("mcp__fs__read_file")).toBe("read");
    expect(toolIconKind(undefined, "Unknown custom call")).toBe("tool");
  });

  it("formats reasoning previews and relative timestamps compactly", () => {
    expect(reasoningPreview("  First line\n  second   line  ")).toBe("First line second line");
    expect(reasoningPreview("x".repeat(200), 20)).toHaveLength(20);
    expect(reasoningPreview("x".repeat(200), 20).endsWith("…")).toBe(true);

    const now = Date.parse("2026-12-28T12:00:00.000Z");
    expect(formatRelativeTime("2026-12-28T11:59:40.000Z", now)).toBe("now");
    expect(formatRelativeTime("2026-12-28T11:50:00.000Z", now)).toBe("10m");
    expect(formatRelativeTime("2026-12-28T09:00:00.000Z", now)).toBe("3h");
    expect(formatRelativeTime("2026-12-25T12:00:00.000Z", now)).toBe("3d");
    expect(formatRelativeTime("2026-12-13T12:00:00.000Z", now)).toBe("15d");
    expect(formatRelativeTime("not-a-date", now)).toBe("");
  });
});
