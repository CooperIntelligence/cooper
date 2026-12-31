import { modelTierNames, type ModelTier, type ProviderCost, type RunMetricsSummary, type SessionSummary } from "@cooper/core";
import type { ModeResolution } from "./args.js";
import type { ApprovalMode, Config, ConfigSource } from "@cooper/host";
import { describeModel, describeAuxiliaryTarget, resolveAuxiliaryTarget } from "@cooper/host";
import type { McpReport } from "@cooper/host";
import stringWidth from "string-width";
import { createTranslator, t, type I18nKey, type Language } from "@cooper/host/i18n";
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
  locale: Language = "en",
): string {
  if (sessions.length === 0) return t(locale, "sessions.empty");
  const lines = [t(locale, "sessions.header", { count: sessions.length })];
  for (const entry of sessions) {
    const when = new Date(entry.updatedAt).toLocaleString(locale === "zh" ? "zh-CN" : "en-US");
    lines.push(`  ${entry.id}  ${when}  ${entry.model}  ${entry.title}`);
  }
  lines.push(t(locale, "sessions.resumeHint"));
  return lines.join("\n");
}

export function formatMcp(mcp: McpReport, locale: Language = "en"): string {
  const lines: string[] = [];
  if (mcp.sources.length > 0) {
    lines.push(t(locale, "mcp.sources", { sources: mcp.sources.join(", ") }));
  }
  if (mcp.statuses.length === 0) {
    lines.push(t(locale, mcp.warnings.length > 0 ? "mcp.noServersLoaded" : "mcp.noServersConfigured"));
  }
  for (const status of mcp.statuses) {
    lines.push(
      status.ok
        ? t(locale, "mcp.okRow", { name: status.name, count: status.toolCount })
        : t(locale, "mcp.failedRow", { name: status.name, error: status.error ?? t(locale, "mcp.unknownError") }),
    );
  }
  for (const warning of mcp.warnings) {
    lines.push(t(locale, "mcp.warningRow", { warning }));
  }
  return lines.join("\n");
}

function padDisplay(value: string, width: number): string {
  return value + " ".repeat(Math.max(0, width - stringWidth(value)));
}

export function formatStatus(options: {
  config: Config;
  mode: ApprovalMode;
  modeSource: ModeResolution["source"] | "command";
  contextTokens: number;
  locale?: Language;
}): string {
  const { config, mode, modeSource, contextTokens, locale = "en" } = options;
  const window = config.context.window;
  const contextPercent = ((contextTokens / window) * 100).toFixed(1);

  const configSourceLabel = (source: ConfigSource | undefined): string => {
    switch (source) {
      case "flag":
        return t(locale, "status.source.flag");
      case "config":
        return t(locale, "status.source.config");
      default:
        return t(locale, "status.source.default");
    }
  };
  const modeSourceKeys: Record<string, I18nKey> = {
    flag: "status.source.flag",
    session: "status.source.session",
    config: "status.source.config",
    default: "status.source.default",
    command: "status.source.command",
  };
  const modeSourceKey = modeSourceKeys[modeSource];
  const modeSourceText = modeSourceKey ? t(locale, modeSourceKey) : modeSource;

  const onOff = (value: boolean | undefined): string => t(locale, value ? "status.value.on" : "status.value.off");
  const entries: [name: string, value: string, source: string][] = [
    ["protocol", config.protocol, configSourceLabel(config.sources.protocol)],
    ["model", config.model, configSourceLabel(config.sources.model)],
    ["shell", `${config.shell.kind} (${config.shell.executable})`, configSourceLabel(config.sources.shell)],
    [
      "baseURL",
      config.baseURL,
      configSourceLabel(config.sources.baseURL),
    ],
    ["apiKey", t(locale, "status.value.set"), configSourceLabel(config.sources.apiKey)],
    [
      "maxOutputTokens",
      config.modelSelection?.tier && config.modelSelection.maxOutputTokens === undefined ||
      config.protocol === "openai-responses" && config.sources.maxOutputTokens !== "config"
        ? t(locale, "status.value.providerDefault")
        : String(config.maxOutputTokens),
      configSourceLabel(config.sources.maxOutputTokens),
    ],
    [
      "showReasoning",
      onOff(config.showReasoning),
      configSourceLabel(config.sources.showReasoning),
    ],
    ["language", config.language, configSourceLabel(config.sources.language)],
    [
      "context.window",
      `${config.context.window}${config.contextWindowAssumed ? t(locale, "status.value.assumedSuffix") : ""}`,
      configSourceLabel(config.sources["context.window"]),
    ],
    [
      "context.reserveOutputTokens",
      String(config.context.reserveOutputTokens),
      configSourceLabel(config.sources["context.reserveOutputTokens"]),
    ],
    [
      "context.compact",
      onOff(config.context.enabled),
      configSourceLabel(config.sources["context.compact"]),
    ],
    ...(["title", "summary", "review"] as const).map((task): [string, string, string] => {
      try {
        const target = resolveAuxiliaryTarget(config, task);
        const source = target.source === "config" ? t(locale, "status.source.config") : t(locale, "status.source.default");
        return [`auxiliary.${task}`, describeAuxiliaryTarget(target), source];
      } catch {
        return [`auxiliary.${task}`, t(locale, "status.value.targetUnavailable"), t(locale, "status.source.config")];
      }
    }),
  ];
  if (config.modelSelection?.tier) {
    const activeLabel = t(locale, "status.source.active");
    entries.splice(2, 0,
      ["tier", describeModel(config), activeLabel],
      ["reasoningEffort", config.modelSelection.reasoningEffort ?? t(locale, "status.value.providerDefault"), activeLabel],
      ["context.inputLimit", String(config.modelSelection.inputLimit), activeLabel]);
  }

  const nameWidth = Math.max(...entries.map(([name]) => stringWidth(name)));
  const valueWidth = Math.max(...entries.map(([, value]) => stringWidth(value)));

  const lines = [
    t(locale, "status.modeLine", { mode, source: modeSourceText }),
    t(locale, "status.contextUsage", { used: contextTokens, window, percent: contextPercent }),
  ];
  for (const [name, value, source] of entries) {
    lines.push(`  ${padDisplay(name, nameWidth)}  ${padDisplay(value, valueWidth)}  ${source}`);
  }
  lines.push(t(locale, "status.auxReviewHint"));

  lines.push(t(locale, "status.settingsFile", { file: config.settingsFile ?? t(locale, "status.noSettingsFile") }));
  for (const warning of config.settingsWarnings) {
    lines.push(t(locale, "status.warningLine", { warning }));
  }
  return lines.join("\n");
}

export function formatTools(
  tools: readonly { name: string; capabilities: readonly string[] }[],
  locale: Language = "en",
): string {
  if (tools.length === 0) return t(locale, "tools.empty");
  const width = Math.max(...tools.map((tool) => stringWidth(tool.name)));
  const lines = [t(locale, "tools.header", { count: tools.length })];
  for (const tool of tools) {
    lines.push(`  ${padDisplay(tool.name, width)}  ${tool.capabilities.join("/")}`);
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
export function formatRunMetrics(metrics: RunMetricsSummary | null, locale: Language = "en"): string {
  if (metrics === null) {
    return t(locale, "metrics.empty");
  }
  const tokens = metrics.tokens;
  const timing = metrics.timing;
  const averageTtft = timing.ttftSamples > 0 ? timing.ttftMs / timing.ttftSamples : null;
  const reasonSuffix = metrics.reason === null
    ? ""
    : locale === "zh" ? `（${metrics.reason}）` : ` (${metrics.reason})`;
  const protocolSuffix = metrics.protocol === null ? "" : ` · ${metrics.protocol}`;
  const lines = [
    t(locale, "metrics.runLine", {
      runId: metrics.runId, status: metrics.status, exitCode: metrics.exitCode, reason: reasonSuffix,
    }),
    t(locale, "metrics.modelLine", { model: metrics.model, mode: metrics.mode, protocol: protocolSuffix }),
    t(locale, "metrics.activityLine", {
      turns: metrics.turns, attempts: metrics.modelAttempts, requests: metrics.requests, retries: metrics.retries,
    }),
    t(locale, "metrics.tokensLine", {
      prompt: compactCount(tokens.promptTokens),
      uncached: compactCount(tokens.inputTokens),
      cacheRead: compactCount(tokens.cacheReadTokens),
      cacheWrite: compactCount(tokens.cacheWriteTokens),
      output: compactCount(tokens.outputTokens),
      reasoning: compactCount(tokens.reasoningTokens),
    }),
    t(locale, "metrics.cacheLine", {
      rate: metrics.cacheHitRate === null ? t(locale, "metrics.notReported") : `${(metrics.cacheHitRate * 100).toFixed(1)}%`,
    }),
    t(locale, "metrics.timeLine", {
      ttft: averageTtft === null ? "—" : compactMs(averageTtft),
      model: compactMs(timing.modelMs),
      tool: compactMs(timing.toolMs),
      approval: compactMs(timing.approvalWaitMs),
      wall: compactMs(timing.wallMs),
    }),
    t(locale, "metrics.toolsLine", {
      calls: metrics.toolCalls, errors: metrics.toolErrors, denied: metrics.toolDenied,
      approvals: metrics.approvals, compactions: metrics.compactions,
    }),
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
      lines.push(t(locale, "metrics.costTotalLine", { total, unit }));
    } else {
      const label = unit === undefined
        ? t(locale, "metrics.unitMixed")
        : unit ?? t(locale, "metrics.unitUndeclared");
      lines.push(t(locale, "metrics.costPartialLine", { reported: reported.length, calls: modelCalls, unit: label }));
    }
  }
  if (metrics.reviewer.calls > 0) {
    lines.push(t(locale, "metrics.reviewerLine", {
      calls: metrics.reviewer.calls,
      allow: metrics.reviewer.allow,
      deny: metrics.reviewer.deny,
      ask: metrics.reviewer.ask,
      duration: compactMs(metrics.reviewer.durationMs),
      tokens: compactCount(metrics.reviewer.tokens.totalTokens),
    }));
  }
  for (const tool of metrics.toolBreakdown.slice(0, 5)) {
    lines.push(t(locale, "metrics.toolRow", {
      name: tool.name, calls: tool.calls, errors: tool.errors, denied: tool.denied, duration: compactMs(tool.durationMs),
    }));
  }
  return lines.join("\n");
}
