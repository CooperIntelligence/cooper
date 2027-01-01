import { describe, expect, it } from "vitest";
import stringWidth from "string-width";
import { RunMetricsCollector } from "@cooper/core";
import { parseSettings, resolveConfig, type Config } from "@cooper/host";
import {
  COMMANDS,
  commandArgsOf,
  commandHelp,
  completeCommand,
  filterCommands,
  formatMcp,
  formatRunMetrics,
  formatSessions,
  formatStatus,
  formatTools,
  isModeCommand,
  modeDescription,
  parseCommand,
} from "../src/commands.js";

describe("parseCommand", () => {
  it("leaves ordinary prompts untouched", () => {
    expect(parseCommand("inspect the repo")).toEqual({
      kind: "prompt",
      text: "inspect the repo",
    });
    expect(parseCommand("what is /plan?")).toEqual({
      kind: "prompt",
      text: "what is /plan?",
    });
  });

  it("parses mode and help commands case-insensitively", () => {
    expect(parseCommand("/plan")).toEqual({
      kind: "command",
      name: "plan",
      args: "",
    });
    expect(parseCommand("  /PLAN  ")).toEqual({
      kind: "command",
      name: "plan",
      args: "",
    });
    expect(parseCommand("/auto please")).toEqual({
      kind: "command",
      name: "auto",
      args: "please",
    });
    expect(parseCommand("/help")).toEqual({
      kind: "command",
      name: "help",
      args: "",
    });
  });

  it("resolves aliases to the canonical command", () => {
    expect(parseCommand("/new")).toEqual({
      kind: "command",
      name: "clear",
      args: "",
    });
    expect(parseCommand("/reset extra")).toEqual({
      kind: "command",
      name: "clear",
      args: "extra",
    });
    expect(parseCommand("/CLEAR")).toEqual({
      kind: "command",
      name: "clear",
      args: "",
    });
  });

  it("parses the first batch of operational commands", () => {
    for (const name of ["clear", "compact", "sessions", "resume", "mcp", "tools", "skills", "skill", "config", "reload", "exit"] as const) {
      expect(parseCommand(`/${name}`)).toEqual({
        kind: "command",
        name,
        args: "",
      });
    }
  });

  it("reports unknown slash commands instead of sending them to the model", () => {
    expect(parseCommand("/unknown thing")).toEqual({
      kind: "unknown",
      name: "unknown",
    });
    expect(parseCommand("/")).toEqual({ kind: "unknown", name: "" });
  });
});

describe("command registry", () => {
  it("has unique names and aliases", () => {
    const seen = new Set<string>();
    for (const spec of COMMANDS) {
      expect(seen.has(spec.name)).toBe(false);
      seen.add(spec.name);
      for (const alias of spec.aliases) {
        expect(seen.has(alias)).toBe(false);
        seen.add(alias);
      }
    }
  });

  it("identifies mode commands", () => {
    expect(isModeCommand("plan")).toBe(true);
    expect(isModeCommand("ask")).toBe(true);
    expect(isModeCommand("auto")).toBe(true);
    expect(isModeCommand("help")).toBe(false);
    expect(isModeCommand("clear")).toBe(false);
  });

  it("describes modes and renders help for every registered command", () => {
    expect(modeDescription("plan")).toBe("plan (read-only)");
    expect(modeDescription("auto")).toBe("auto (commands, web requests, and MCP calls are reviewed by an independent model)");
    expect(modeDescription("acceptEdits")).toBe("accept edits (commands, web requests, and MCP calls still need approval)");
    expect(modeDescription("ask")).toBe("ask (writes, commands, web requests, and MCP calls need approval)");

    const help = commandHelp("plan");
    expect(help).toContain("current mode: plan (read-only)");
    for (const spec of COMMANDS) {
      expect(help).toContain(spec.usage);
    }
    expect(help).toContain("/clear");
    expect(help).toContain("aliases /new /reset");
    expect(help).toContain("/resume <id>");
  });
});

describe("filterCommands", () => {
  it("returns nothing for non-slash input", () => {
    expect(filterCommands("")).toEqual([]);
    expect(filterCommands("hello")).toEqual([]);
    expect(filterCommands("a /help")).toEqual([]);
  });

  it("lists every command for a bare slash", () => {
    expect(filterCommands("/")).toEqual([...COMMANDS]);
    expect(filterCommands("/ ")).toEqual([...COMMANDS]);
  });

  it("matches name and alias prefixes case-insensitively", () => {
    // `/re` matches `resume`, `reload`, `rename`, and the `reset` alias for `clear`.
    expect(filterCommands("/re").map((spec) => spec.name)).toEqual([
      "clear",
      "resume",
      "reload",
      "rename",
    ]);
    expect(filterCommands("/resu").map((spec) => spec.name)).toEqual([
      "resume",
    ]);
    expect(filterCommands("/RESU").map((spec) => spec.name)).toEqual([
      "resume",
    ]);
    expect(filterCommands("/ne").map((spec) => spec.name)).toEqual(["clear"]);
    expect(filterCommands("/reset").map((spec) => spec.name)).toEqual([
      "clear",
    ]);
  });

  it("matches multiple commands on a shared prefix", () => {
    expect(filterCommands("/c").map((spec) => spec.name)).toEqual([
      "clear",
      "compact",
      "config",
    ]);
    expect(filterCommands("/s").map((spec) => spec.name)).toEqual([
      "sessions",
      "skill",
      "skills",
      "status",
    ]);
    expect(filterCommands("/f").map((spec) => spec.name)).toEqual(["fast"]);
    expect(filterCommands("/p").map((spec) => spec.name)).toEqual(["plan", "pro"]);
    expect(filterCommands("/sera")).toEqual([]);
    expect(filterCommands("/cher")).toEqual([]);
    expect(filterCommands("/thr")).toEqual([]);
  });

  it("ignores args after the command token when filtering", () => {
    expect(filterCommands("/resume 2026-11-09").map((s) => s.name)).toEqual([
      "resume",
    ]);
    expect(filterCommands("/mcp extra").map((s) => s.name)).toEqual(["mcp"]);
  });

  it("returns nothing when the prefix matches no command", () => {
    expect(filterCommands("/zzz")).toEqual([]);
  });
});

describe("commandArgsOf / completeCommand", () => {
  it("extracts args after the slash token", () => {
    expect(commandArgsOf("/resume")).toBe("");
    expect(commandArgsOf("/resume ")).toBe("");
    expect(commandArgsOf("/resume abc def")).toBe("abc def");
    expect(commandArgsOf("not-a-command")).toBe("");
  });

  it("completes to the canonical name and keeps typed args", () => {
    const resume = COMMANDS.find((spec) => spec.name === "resume");
    const help = COMMANDS.find((spec) => spec.name === "help");
    const clear = COMMANDS.find((spec) => spec.name === "clear");
    if (!resume || !help || !clear) throw new Error("missing specs");

    // Placeholder usage gets a trailing space for the argument.
    expect(completeCommand("/re", resume)).toBe("/resume ");
    // No placeholder: bare name.
    expect(completeCommand("/he", help)).toBe("/help");
    // Typed args survive completion (alias rewritten to canonical).
    expect(completeCommand("/ne keep", clear)).toBe("/clear keep");
    // Args already present are not doubled with a placeholder space.
    expect(completeCommand("/resume abc", resume)).toBe("/resume abc");
  });
});

describe("command formatters", () => {
  it("formats an empty session list", () => {
    expect(formatSessions([])).toContain("No saved sessions");
  });

  it("formats session rows newest first as given", () => {
    const text = formatSessions([
      {
        id: "20261109-120000-abc",
        file: "/tmp/20261109-120000-abc.jsonl",
        cwd: "/work",
        model: "gpt-4o-mini",
        createdAt: "2026-11-09T12:00:00.000Z",
        updatedAt: "2026-11-09T12:00:00.000Z",
        preview: "fix the tests",
        title: "fix the tests",
      },
    ]);
    expect(text).toContain("20261109-120000-abc");
    expect(text).toContain("fix the tests");
    expect(text).toContain("cooper --resume <id>");
  });

  it("formats MCP status with failures and warnings", () => {
    const text = formatMcp({
      sources: ["~/.cooper/mcp.json"],
      statuses: [
        { name: "fs", ok: true, toolCount: 12 },
        { name: "bad", ok: false, toolCount: 0, error: "spawn failed" },
      ],
      warnings: ["duplicate tool name ignored"],
    });
    expect(text).toContain("~/.cooper/mcp.json");
    expect(text).toContain("fs  ok · 12 tool(s)");
    expect(text).toContain("bad  failed · spawn failed");
    expect(text).toContain("duplicate tool name ignored");
  });

  it("formats tools with capability labels", () => {
    const text = formatTools([
      { name: "read_file", capabilities: ["read"] },
      { name: "write_file", capabilities: ["write"] },
      { name: "mcp__fs__ls", capabilities: ["execute"] },
    ]);
    expect(text).toContain("3 tool(s)");
    expect(text).toContain("read_file");
    expect(text).toContain("read");
    expect(text).toContain("mcp__fs__ls");
    expect(text).toContain("execute");
  });
});

describe("formatStatus", () => {
  const baseConfig: Config = {
    protocol: "anthropic-messages",
    apiKey: "secret-key",
    baseURL: "https://gateway.example/v1",
    model: "claude-sonnet-5-5",
    maxOutputTokens: 64_000,
    context: { window: 200_000, reserveOutputTokens: 16_384, enabled: true },
    contextWindowAssumed: false,
    showReasoning: false,
    autoTitle: true,
    language: "auto",
    defaultMode: undefined,
    shell: { kind: "sh", executable: "/bin/sh" },
    permissions: [],
    webSearch: {},
    sources: {
      protocol: "config",
      model: "config",
      baseURL: "config",
      apiKey: "config",
      maxOutputTokens: "default",
      showReasoning: "flag",
      "context.window": "config",
    },
    settingsWarnings: [],
    settingsFile: "/home/u/.cooper/config.json",
  };

  it("shows the effective mode, values, and each value's source", () => {
    const text = formatStatus({
      config: baseConfig,
      mode: "plan",
      modeSource: "config",
      contextTokens: 25_000,
    });
    expect(text).toContain("Mode: plan (config file)");
    expect(text).toContain("Context usage (estimated): 25000 / 200000 tokens (12.5%)");
    expect(text).toContain("sh (/bin/sh)");
    expect(text).toContain("anthropic-messages");
    expect(text).toContain("claude-sonnet-5-5");
    expect(text).toContain("flag");
    expect(text).toMatch(/apiKey\s+set\s+config file/);
    // The key value itself must never appear.
    expect(text).not.toContain("secret-key");
    expect(text).toContain("config file");
    expect(text).toContain("Settings file: /home/u/.cooper/config.json");
  });

  it("marks an assumed context window and a missing settings file", () => {
    const text = formatStatus({
      config: {
        ...baseConfig,
        contextWindowAssumed: true,
        settingsFile: null,
        settingsWarnings: ["oops"],
      },
      mode: "ask",
      modeSource: "default",
      contextTokens: 0,
    });
    expect(text).toContain("200000 (assumed)");
    expect(text).toContain("Settings file: none (built-in defaults)");
    expect(text).toContain("Warning: oops");
  });
});

describe("formatRunMetrics", () => {
  it("renders the token, cache, time, and tool totals from one run", () => {
    const collector = new RunMetricsCollector({
      runId: "run-metrics",
      model: "test-model",
      mode: "ask",
      startedAt: new Date(0),
      now: () => 1_000,
    });
    collector.record({ type: "turn-start", turn: 1 });
    collector.record({
      type: "assistant-done",
      content: "ok",
      toolCalls: [],
      finishReason: "stop",
      durationMs: 800,
      ttftMs: 120,
      usage: {
        inputTokens: 10,
        cacheReadTokens: 30,
        cacheWriteTokens: 20,
        outputTokens: 5,
      },
    });
    const text = formatRunMetrics(collector.finish("completed", null, 0, 1_000));
    expect(text).toContain("Run run-metrics · completed");
    expect(text).toContain("Cache hit: 50.0%");
    expect(text).toContain("TTFT 120ms avg");
    expect(text).toContain("Tools 0 calls");
  });

  it("shows Auto reviewer calls separately", () => {
    const collector = new RunMetricsCollector({
      runId: "run-reviewer",
      model: "test-model",
      mode: "auto",
      startedAt: new Date(0),
      now: () => 1_000,
    });
    collector.record({
      type: "review-completed",
      call: { id: "call-1", name: "shell", arguments: "{}" },
      toolName: "shell",
      review: {
        decision: "ask",
        reason: "uncertain",
        call: {
          model: "review-model",
          durationMs: 350,
          usage: { inputTokens: 90, outputTokens: 10, totalTokens: 100 },
        },
      },
    });
    const text = formatRunMetrics(collector.finish("completed", null, 0, 1_000));
    expect(text).toContain("Reviewer: 1 calls");
    expect(text).toContain("1 ask");
    expect(text).toContain("100 tokens");
  });

  it("has an explicit empty state", () => {
    expect(formatRunMetrics(null)).toBe("No run metrics in this process yet.");
  });

  it("totals provider-reported cost only when every model call reports one unit", () => {
    const collector = new RunMetricsCollector({
      runId: "run-cost",
      model: "test-model",
      mode: "ask",
      startedAt: new Date(0),
      now: () => 1_000,
    });
    collector.record({ type: "turn-start", turn: 1 });
    collector.record({
      type: "assistant-done",
      content: "ok",
      toolCalls: [],
      finishReason: "stop",
      durationMs: 100,
      attempt: 1,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      cost: { amount: 0.25, unit: "credits", source: "usage.cost" },
    });
    const text = formatRunMetrics(collector.finish("completed", null, 0, 1_000));
    expect(text).toContain("Cost: 0.25 credits (provider-reported)");
  });

  it("shows coverage instead of a total when cost is only partial", () => {
    const collector = new RunMetricsCollector({
      runId: "run-partial-cost",
      model: "test-model",
      mode: "ask",
      startedAt: new Date(0),
      now: () => 1_000,
    });
    collector.record({ type: "turn-start", turn: 1 });
    collector.record({
      type: "assistant-done",
      content: "one",
      toolCalls: [],
      finishReason: "stop",
      durationMs: 50,
      attempt: 1,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      cost: { amount: 0.25, unit: "credits", source: "usage.cost" },
    });
    collector.record({
      type: "assistant-done",
      content: "two",
      toolCalls: [],
      finishReason: "stop",
      durationMs: 50,
      attempt: 1,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
    const text = formatRunMetrics(collector.finish("completed", null, 0, 1_000));
    expect(text).toContain("Cost: reported by provider for 1/2 calls (unit: credits)");
    expect(text).not.toContain("Cost: 0.25");
  });

  it("omits the cost line when no provider reported a cost", () => {
    const collector = new RunMetricsCollector({
      runId: "run-no-cost",
      model: "test-model",
      mode: "ask",
      startedAt: new Date(0),
      now: () => 1_000,
    });
    collector.record({ type: "turn-start", turn: 1 });
    collector.record({
      type: "assistant-done",
      content: "ok",
      toolCalls: [],
      finishReason: "stop",
      durationMs: 100,
      attempt: 1,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
    const text = formatRunMetrics(collector.finish("completed", null, 0, 1_000));
    expect(text).not.toContain("Cost:");
  });
});

describe("zh formatter localization", () => {
  it("localizes formatStatus, drops context.summaryModel, and aligns CJK columns", () => {
    const resolved = resolveConfig(parseSettings({
      protocol: "openai-chat",
      model: "base-model",
      baseURL: "https://primary.example/v1",
      apiKey: "sk-test",
      mode: "acceptEdits",
      context: { window: 128_000 },
      auxiliary: { tasks: { summary: { model: { model: "summary-aux-model" } } } },
    }, "config.json"));
    const config: Config = { ...resolved, context: { ...resolved.context, summaryModel: "legacy-summary" } };
    const text = formatStatus({
      config,
      mode: "acceptEdits",
      modeSource: "config",
      contextTokens: 12_345,
      locale: "zh",
    });

    expect(text).toContain("模式：acceptEdits（配置文件）");
    expect(text).toContain("上下文占用（估算）：12345 / 128000 tokens");
    expect(text).toContain("审批目标负责在 auto 模式下");
    expect(text).not.toContain("context.summaryModel");
    expect(text).not.toContain("legacy-summary");

    const rows = text.split("\n").filter((line) => line.startsWith("  "));
    const summaryRow = rows.find((line) => line.trimStart().startsWith("auxiliary.summary"));
    const titleRow = rows.find((line) => line.trimStart().startsWith("auxiliary.title"));
    expect(summaryRow).toContain("summary-aux-model");
    expect(summaryRow?.trimEnd().endsWith("配置文件")).toBe(true);
    expect(titleRow?.trimEnd().endsWith("默认值")).toBe(true);

    const apiKeyRow = rows.find((line) => line.trimStart().startsWith("apiKey"))!;
    expect(apiKeyRow).toContain("已设置");

    const sourceLabels = ["启动参数", "配置文件", "默认值", "当前生效"];
    const sourceColumns = rows.map((line) => {
      const label = sourceLabels.find((candidate) => line.trimEnd().endsWith(candidate));
      expect(label, line).toBeDefined();
      return stringWidth(line.slice(0, line.length - label!.length));
    });
    expect(new Set(sourceColumns).size).toBe(1);
  });

  it("localizes formatRunMetrics tools and empty lines in zh", () => {
    expect(formatRunMetrics(null, "zh")).toBe("当前进程还没有运行指标。");
    const collector = new RunMetricsCollector({
      runId: "zh-run",
      model: "test-model",
      mode: "ask",
      startedAt: new Date(0),
      now: () => 500,
    });
    collector.record({ type: "turn-start", turn: 1 });
    const text = formatRunMetrics(collector.finish("completed", null, 0, 500), "zh");
    expect(text).toContain("运行 zh-run");
    expect(text).toContain("工具：0 次调用 · 0 个错误 · 0 次拒绝 · 0 次审批 · 0 次压缩");
    expect(text).toContain("缓存命中率：");
  });

  it("localizes formatSessions header and resume hint in zh", () => {
    expect(formatSessions([], "zh")).toBe("当前工作区没有已保存的会话。");
    const text = formatSessions([
      {
        id: "s-1",
        file: "/tmp/s-1.jsonl",
        cwd: "/work",
        model: "m",
        createdAt: "2026-11-09T12:00:00.000Z",
        updatedAt: "2026-11-09T12:00:00.000Z",
        preview: "hi",
        title: "hi",
      },
    ], "zh");
    expect(text).toContain("共 1 个会话，按最近更新排序：");
    expect(text).toContain("恢复会话：cooper --resume <id>");
  });
});
