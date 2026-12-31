import { describe, expect, it } from "vitest";
import { formatDuration, formatProcessSummary, formatRelativeTime, groupSessionsByDate, presentToolRow, reasoningPreview, toolIconKind } from "../src/tool-presentation.js";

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

  it("formats process group summaries with stable counts and suppressed sub-second durations", () => {
    expect(formatProcessSummary(1, 0)).toBe("1 tool");
    expect(formatProcessSummary(4, 1, 18_420)).toBe("4 tools · 1 failed · 18s");
    expect(formatProcessSummary(0, 0)).toBe("");
    expect(formatProcessSummary(0, 0, 5_000)).toBe("5s");
    expect(formatProcessSummary(2, 0, 400)).toBe("2 tools");
  });

  it("localizes tool status badges, fallback label, and process counts in zh while keeping summary labels raw", () => {
    const base = { toolName: "read", summary: "Read package.json" };
    expect(presentToolRow({ ...base, running: true }, "zh")).toMatchObject({ label: "Read package.json", statusText: "运行中", tone: "running" });
    expect(presentToolRow({ ...base, status: "denied" }, "zh").statusText).toBe("已拒绝");
    expect(presentToolRow({ ...base, status: "stopped" }, "zh").statusText).toBe("已停止");
    expect(presentToolRow({ ...base, status: "interrupted" }, "zh").statusText).toBe("结果未知");
    expect(presentToolRow({ ...base, status: "not-started" }, "zh").statusText).toBe("未执行");
    expect(presentToolRow({ ...base, isError: true }, "zh").statusText).toBe("失败");
    expect(presentToolRow({ summary: "" }, "zh").label).toBe("工具");
    expect(presentToolRow({ summary: "", toolName: "custom_tool" }, "zh").label).toBe("custom_tool");
    expect(formatProcessSummary(1, 0, undefined, "zh")).toBe("1 个工具");
    expect(formatProcessSummary(4, 1, 18_420, "zh")).toBe("4 个工具 · 1 个失败 · 18s");
    expect(formatProcessSummary(4, 1, 18_420)).toBe("4 tools · 1 failed · 18s");
  });

  it("formats durations for seconds, minutes, and hours", () => {
    expect(formatDuration(999)).toBe("0s");
    expect(formatDuration(12_400)).toBe("12s");
    expect(formatDuration(65_000)).toBe("1m 5s");
    expect(formatDuration(3_720_000)).toBe("1h 2m");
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

  it("groups sessions into local-day buckets sorted newest first and drops empty groups", () => {
    const now = new Date("2026-12-30T18:00:00").getTime();
    const groups = groupSessionsByDate([
      { id: "old", updatedAt: "2026-12-10T09:00:00" },
      { id: "bad", updatedAt: "not-a-date" },
      { id: "today-early", updatedAt: "2026-12-30T00:05:00" },
      { id: "yesterday", updatedAt: "2026-12-29T23:50:00" },
      { id: "today-late", updatedAt: "2026-12-30T16:30:00" },
    ], now);
    expect(groups.map(({ label, items }) => [label, items.map(({ id }) => id)])).toEqual([
      ["Today", ["today-late", "today-early"]],
      ["Yesterday", ["yesterday"]],
      ["Earlier", ["old", "bad"]],
    ]);
    expect(groupSessionsByDate([], now)).toEqual([]);
  });
});
