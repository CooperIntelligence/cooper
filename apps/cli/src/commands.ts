import { modelTierNames, type ModelTier, type ProviderCost, type RunMetricsSummary, type SessionSummary } from "@cooper/core";
import type { ModeResolution } from "./args.js";
import type { ApprovalMode, Config, ConfigSource } from "@cooper/host";
import { describeModel } from "@cooper/host";
import type { McpReport } from "@cooper/host";
import { createTranslator, t, type Language } from "@cooper/host/i18n";
import {
  BUILTIN_COMMANDS, commandDescription, filterCommands as filterRegisteredCommands, parseCommand as parseRegisteredCommand,
  type BuiltinCommandName, type CommandSpec as RegisteredCommandSpec, type ParsedCommand as RegisteredCommand,
} from "@cooper/host/commands";

export { commandArgsOf, commandDescription, completeCommand } from "@cooper/host/commands";

export type CommandName = BuiltinCommandName | ModelTier;
export type CommandSpec = RegisteredCommandSpec<CommandName>;
export type ParsedCommand = RegisteredCommand<CommandName>;

export const COMMANDS: readonly CommandSpec[] = [
  ...BUILTIN_COMMANDS,
  ...(Object.entries(modelTierNames) as [ModelTier, string][]).map(([name, title]) => ({
    name, aliases: [], usage: `/${name}`, description: `switch to ${title}`,
    descriptionKey: "cmd.switchToTier" as const, descriptionParams: { title },
  })),
];

export function parseCommand(input: string): ParsedCommand {
  return parseRegisteredCommand(input, COMMANDS);
}

export function filterCommands(input: string): CommandSpec[] {
  return filterRegisteredCommands(input, COMMANDS);
}

export type ModeCommandName = "plan" | "ask" | "accept-edits" | "auto";

export function isModeCommand(name: CommandName): name is ModeCommandName {
  return name === "plan" || name === "ask" || name === "accept-edits" || name === "auto";
}

/** Slash commands use kebab-case; mode names use camelCase. */
export function modeForCommand(name: ModeCommandName): ApprovalMode {
  return name === "accept-edits" ? "acceptEdits" : name;
}

export function modeDescription(mode: ApprovalMode, locale: Language = "en"): string {
  if (mode === "plan") return t(locale, "mode.plan");
  if (mode === "acceptEdits") return t(locale, "mode.acceptEdits");
  if (mode === "auto") return t(locale, "mode.auto");
  return t(locale, "mode.ask");
}

/** Who answers approval prompts in this mode. */
export function describeApprover(mode: ApprovalMode, locale: Language = "en"): string {
  if (mode === "plan") return t(locale, "approver.plan");
  if (mode === "auto") return t(locale, "approver.auto");
  return t(locale, "approver.human");
}

export function commandHelp(mode: ApprovalMode, locale: Language = "en"): string {
  const width = Math.max(...COMMANDS.map((spec) => spec.usage.length));
  const translate = createTranslator(locale);
  const lines = [t(locale, "tui.helpHeader", { mode: modeDescription(mode, locale) })];
  for (const spec of COMMANDS) {
    lines.push(`${spec.usage.padEnd(width)}  ${commandDescription(spec, translate)}`);
  }
  return lines.join("\n");
}

export function formatSessions(
  sessions: readonly SessionSummary[],
): string {
  if (sessions.length === 0) return "No saved sessions for this workspace.";
  const lines = [`${sessions.length} session(s), newest first:`];
  for (const entry of sessions) {
    const when = new Date(entry.updatedAt).toLocaleString();
    lines.push(`  ${entry.id}  ${when}  ${entry.model}  ${entry.preview}`);
  }
  lines.push("Resume with: cooper --resume <id>");
  return lines.join("\n");
}

export function formatMcp(mcp: McpReport): string {
  const lines: string[] = [];
  if (mcp.sources.length > 0) {
    lines.push(`Sources: ${mcp.sources.join(", ")}`);
  }
  if (mcp.statuses.length === 0) {
    lines.push(mcp.warnings.length > 0 ? "No servers loaded." : "No MCP servers configured.");
  }
  for (const status of mcp.statuses) {
    lines.push(
      status.ok
        ? `  ${status.name}  ok · ${status.toolCount} tool(s)`
        : `  ${status.name}  failed · ${status.error ?? "unknown error"}`,
    );
  }
  for (const warning of mcp.warnings) {
    lines.push(`  warning: ${warning}`);
  }
  return lines.join("\n");
}

export function formatStatus(options: {
  config: Config;
  mode: ApprovalMode;
  modeSource: ModeResolution["source"] | "command";
  contextTokens: number;
}): string {
  const { config, mode, modeSource, contextTokens } = options;
  const window = config.context.window;
  const contextPercent = ((contextTokens / window) * 100).toFixed(1);

  const configSourceLabel = (source: ConfigSource | undefined): string => {
    switch (source) {
      case "flag":
        return "flag";
      case "config":
        return "config file";
      default:
        return "default";
    }
  };
  const modeSourceLabel: Record<string, string> = {
    flag: "flag",
    session: "session",
    config: "config file",
    default: "default",
    command: "command",
  };

  const entries: [name: string, value: string, source: string][] = [
    ["protocol", config.protocol, configSourceLabel(config.sources.protocol)],
    ["model", config.model, configSourceLabel(config.sources.model)],
    ["shell", `${config.shell.kind} (${config.shell.executable})`, configSourceLabel(config.sources.shell)],
    [
      "baseURL",
      config.baseURL,
      configSourceLabel(config.sources.baseURL),
    ],
    ["apiKey", "set", configSourceLabel(config.sources.apiKey)],
    [
      "maxOutputTokens",
      config.modelSelection?.tier && config.modelSelection.maxOutputTokens === undefined ||
      config.protocol === "openai-responses" && config.sources.maxOutputTokens !== "config"
        ? "provider default"
        : String(config.maxOutputTokens),
      configSourceLabel(config.sources.maxOutputTokens),
    ],
    [
      "showReasoning",
      config.showReasoning ? "on" : "off",
      configSourceLabel(config.sources.showReasoning),
    ],
    ["language", config.language, configSourceLabel(config.sources.language)],
    [
      "context.window",
      `${config.context.window}${config.contextWindowAssumed ? " (assumed)" : ""}`,
      configSourceLabel(config.sources["context.window"]),
    ],
    [
      "context.reserveOutputTokens",
      String(config.context.reserveOutputTokens),
      configSourceLabel(config.sources["context.reserveOutputTokens"]),
    ],
    [
      "context.compact",
      config.context.enabled ? "on" : "off",
      configSourceLabel(config.sources["context.compact"]),
    ],
    [
      "context.summaryModel",
      config.context.summaryModel ?? "(same as model)",
      configSourceLabel(config.sources["context.summaryModel"]),
    ],
  ];
  if (config.modelSelection?.tier) {
    entries.splice(2, 0,
      ["tier", describeModel(config), "active"],
      ["reasoningEffort", config.modelSelection.reasoningEffort ?? "provider default", "active"],
      ["context.inputLimit", String(config.modelSelection.inputLimit), "active"]);
  }

  const nameWidth = Math.max(...entries.map(([name]) => name.length));
  const valueWidth = Math.max(...entries.map(([, value]) => value.length));

  const lines = [
    `Mode: ${mode} (${modeSourceLabel[modeSource] ?? modeSource})`,
    `Context usage (estimated): ${contextTokens} / ${window} tokens (${contextPercent}%)`,
  ];
  for (const [name, value, source] of entries) {
    lines.push(`  ${name.padEnd(nameWidth)}  ${value.padEnd(valueWidth)}  ${source}`);
  }

  lines.push(
    `Settings file: ${config.settingsFile ?? "none (built-in defaults)"}`,
  );
  for (const warning of config.settingsWarnings) {
    lines.push(`Warning: ${warning}`);
  }
  return lines.join("\n");
}

export function formatTools(
  tools: readonly { name: string; capabilities: readonly string[] }[],
): string {
  if (tools.length === 0) return "No tools available.";
  const width = Math.max(...tools.map((tool) => tool.name.length));
  const lines = [`${tools.length} tool(s):`];
  for (const tool of tools) {
    lines.push(`  ${tool.name.padEnd(width)}  ${tool.capabilities.join("/")}`);
  }
  return lines.join("\n");
}

function compactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function compactMs(value: number): string {
  if (value >= 60_000) return `${(value / 60_000).toFixed(1)}m`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)}s`;
  return `${Math.round(value)}ms`;
}

/** Human summary of the last in-process run; headless writes the machine ledger. */
export function formatRunMetrics(metrics: RunMetricsSummary | null): string {
  if (metrics === null) {
    return "No run metrics in this process yet.";
  }
  const tokens = metrics.tokens;
  const timing = metrics.timing;
  const averageTtft = timing.ttftSamples > 0 ? timing.ttftMs / timing.ttftSamples : null;
  const lines = [
    `Run ${metrics.runId} · ${metrics.status} · exit ${metrics.exitCode}${metrics.reason === null ? "" : ` (${metrics.reason})`}`,
    `Model ${metrics.model} · ${metrics.mode}${metrics.protocol === null ? "" : ` · ${metrics.protocol}`}`,
    `Turns ${metrics.turns} · attempts ${metrics.modelAttempts} · requests ${metrics.requests} · retries ${metrics.retries}`,
    `Tokens: prompt ${compactCount(tokens.promptTokens)} ` +
      `(uncached ${compactCount(tokens.inputTokens)}, cache read ${compactCount(tokens.cacheReadTokens)}, ` +
      `cache write ${compactCount(tokens.cacheWriteTokens)}) · output ${compactCount(tokens.outputTokens)} · ` +
      `reasoning ${compactCount(tokens.reasoningTokens)}`,
    `Cache hit: ${metrics.cacheHitRate === null ? "not reported" : `${(metrics.cacheHitRate * 100).toFixed(1)}%`}`,
    `Time: TTFT ${averageTtft === null ? "—" : compactMs(averageTtft)} avg · ` +
      `model ${compactMs(timing.modelMs)} · tool ${compactMs(timing.toolMs)} · ` +
      `approval ${compactMs(timing.approvalWaitMs)} · wall ${compactMs(timing.wallMs)}`,
    `Tools ${metrics.toolCalls} calls · ${metrics.toolErrors} errors · ${metrics.toolDenied} denied · ` +
      `${metrics.approvals} approvals · ${metrics.compactions} compactions`,
  ];
  // A total is only honest when every model call reported a cost in one
  // unique, declared unit; otherwise show coverage, never a fake sum.
  const summarizerCalls = metrics.compactionDetails.filter((c) => c.action === "summarize").length;
  const modelCalls = metrics.requestDetails.length + metrics.reviewDetails.length + summarizerCalls;
  const reported: ProviderCost[] = [
    ...metrics.requestDetails.map((r) => r.cost),
    ...metrics.reviewDetails.map((r) => r.cost),
    ...metrics.compactionDetails.map((c) => c.cost),
  ].filter((cost): cost is ProviderCost => cost !== undefined);
  if (reported.length > 0) {
    const units = new Set(reported.map((cost) => cost.unit));
    const unit = units.size === 1 ? [...units][0] : undefined;
    if (reported.length === modelCalls && unit !== null && unit !== undefined) {
      const total = reported.reduce((sum, cost) => sum + cost.amount, 0);
      lines.push(`Cost: ${total} ${unit} (provider-reported)`);
    } else {
      const label = unit === undefined ? "mixed" : unit ?? "undeclared";
      lines.push(`Cost: provider reported on ${reported.length}/${modelCalls} calls (unit: ${label})`);
    }
  }
  if (metrics.reviewer.calls > 0) {
    lines.push(
      `Reviewer: ${metrics.reviewer.calls} calls · ${metrics.reviewer.allow} allow · ` +
        `${metrics.reviewer.deny} deny · ${metrics.reviewer.ask} ask · ` +
        `${compactMs(metrics.reviewer.durationMs)} · ${compactCount(metrics.reviewer.tokens.totalTokens)} tokens`,
    );
  }
  for (const tool of metrics.toolBreakdown.slice(0, 5)) {
    lines.push(
      `  ${tool.name}: ${tool.calls} calls · ${tool.errors} errors · ${tool.denied} denied · ${compactMs(tool.durationMs)}`,
    );
  }
  return lines.join("\n");
}
