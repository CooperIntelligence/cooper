import {
  createBuiltinTools,
  JobService,
  isDurableSessionVersion,
  jobScope,
  loadPermissionRules,
  MODES,
  permissionModeNotice,
  runAgent,
  RunMetricsCollector,
  sessionMetricsFile,
  type LoadedInstructions,
  type LoadedSession,
  type Message,
  type Provider,
  type Rule,
  type RunMetricsRecord,
  type RunMetricsStatus,
  type SessionWriter,
  type SkillCatalog,
  type Tool,
} from "@cooper/core";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { describeModel, modelRequestError, modelSelectionChanged, createAuxiliaryReviewer, resolveSummaryTarget, type ApprovalMode, type Config } from "@cooper/host";
import { modelBudget, needsResumeBudgetCheck, transitionMessage } from "@cooper/host";
import type { McpReport } from "@cooper/host";
import { resolveSkillPrompt, skillTools } from "./skills.js";
import { visiblePreviewText } from "./preview.js";
import { CliSessionRun, persistRunRecord, prepareCliSession } from "./session-run.js";
import { webFetchOutput } from "./web-fetch-view.js";
import { buildSystemPrompt, describeInstructions } from "@cooper/host";
import type { OutputFormat } from "./args.js";
import { MetricsLedger } from "./metrics-ledger.js";

/** Minimal sink so callers can capture output without a real stream. */
export type Writer = { write(chunk: string): unknown };

export type HeadlessOptions = {
  config: Config;
  root: string;
  mode: ApprovalMode;
  prompt: string;
  provider: Provider;
  instructions: LoadedInstructions;
  skills?: SkillCatalog;
  /** Write the reasoning summary to stderr (stdout stays answer-only). */
  showReasoning: boolean;
  /** Assistant text. Kept clean so it can be piped or redirected. */
  out: Writer;
  /** Tool activity, warnings, and errors. */
  err: Writer;
  signal?: AbortSignal;
  /** Persists the conversation. Omitted for `--no-session` runs. */
  session?: SessionWriter | null;
  /** Extra fs.write allow rules from the command line, source "prompt". */
  allow?: readonly string[];
  /** Extra exec allow rules from the command line, source "prompt". */
  allowExec?: readonly string[];
  /** Conversation to continue, when `--resume` was used. */
  resumed?: LoadedSession | null;
  /** Built-in plus MCP tools; defaults to the built-ins when omitted. */
  tools?: Tool[];
  /** MCP startup status and warnings for stderr. */
  mcp?: McpReport;
  /** Restored/refused mode information for stderr. */
  modeNotice?: string;
  /** stdout contract; text is the default answer-only mode. */
  outputFormat?: OutputFormat;
  /** Write the append-only JSONL run ledger to this path. */
  metricsOut?: string | null;
  /** Version shown in the ledger. */
  cooperVersion?: string | null;
};

const ICONS = { ok: "✓", error: "✗", denied: "⊘" } as const;

function oneLine(text: string, max = 140): string {
  const flat = visiblePreviewText(text.replace(/\s+/g, " ").trim());
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

/**
 * Runs one prompt without the TUI and returns a process exit code.
 *
 * There is no one to answer an approval prompt here, so fail closed: only
 * `auto` applies the platform policy; `ask` and `plan` deny gated tools.
 */
export async function runHeadless(options: HeadlessOptions): Promise<number> {
  const {
    config,
    root,
    mode,
    prompt,
    provider,
    instructions,
    skills,
    showReasoning,
    out,
    err,
    signal,
    session,
    resumed,
    mcp,
    modeNotice,
  } = options;
  const tools = [...(options.tools ?? createBuiltinTools(config.shell)), ...skillTools(skills)];
  // One job scope for this run; the run's owner id keeps the jobs isolated,
  // and the process cleans them up when the run ends.
  const jobs = new JobService();
  const jobOwner = randomUUID();
  const durable = session != null && isDurableSessionVersion(session.header.version);
  const outputFormat = options.outputFormat ?? "text";
  const runId = randomUUID();
  const metrics = new RunMetricsCollector({
    runId,
    sessionId: session?.id ?? null,
    model: config.model,
    protocol: config.protocol,
    mode,
    cooperVersion: options.cooperVersion ?? null,
    workspace: root,
    contextWindow: config.context.window,
    resumed: resumed !== null && resumed !== undefined,
  });
  const explicitPath =
    options.metricsOut !== null && options.metricsOut !== undefined
      ? path.resolve(root, options.metricsOut)
      : null;
  // The per-session ledger joins only durable (v2) sessions; --no-session
  // and legacy sessions have nowhere to attach one.
  const defaultPath =
    durable && session !== null && session !== undefined
      ? sessionMetricsFile(session.file)
      : null;
  let ledger: MetricsLedger | null = null;
  let sessionLedger: MetricsLedger | null = null;
  const dropSessionLedger = (error: unknown): void => {
    if (sessionLedger === null) return;
    err.write(`session metrics not saved: ${error instanceof Error ? error.message : String(error)}\n`);
    try { sessionLedger.close(); } catch { /* The ledger is already unusable. */ }
    sessionLedger = null;
  };
  const emit = (record: RunMetricsRecord): void => {
    if (sessionLedger !== null) {
      try {
        sessionLedger.write(record);
      } catch (error) {
        dropSessionLedger(error);
      }
    }
    if (ledger !== null) {
      try {
        ledger.write(record);
      } catch (error) {
        err.write(`metrics not saved: ${error instanceof Error ? error.message : String(error)}\n`);
        try { ledger.close(); } catch { /* The ledger is already unusable. */ }
        ledger = null;
      }
    }
    if (outputFormat === "stream-json") out.write(`${JSON.stringify(record)}\n`);
  };
  const finalizeRun = (outcome: RunMetricsStatus, outcomeReason: string | null, exitCode: number, answer: string): number => {
    const summary = metrics.finish(outcome, outcomeReason, exitCode);
    if (sessionLedger !== null) {
      try {
        sessionLedger.write(summary);
      } catch (error) {
        dropSessionLedger(error);
      }
    }
    if (ledger !== null) {
      try {
        ledger.write(summary);
      } catch (error) {
        err.write(`metrics not saved: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    try {
      if (outputFormat === "json" || outputFormat === "stream-json") {
        out.write(`${JSON.stringify({ ...summary, answer })}\n`);
      }
    } finally {
      try { ledger?.close(); } catch { /* Best effort after a failed write. */ }
      try { sessionLedger?.close(); } catch { /* Best effort after a failed write. */ }
    }
    return exitCode;
  };
  const finishEarly = async (reason: string): Promise<number> => {
    await jobs.shutdown(jobOwner);
    return finalizeRun("failed", reason, 1, "");
  };

  if (explicitPath !== null) {
    try {
      ledger = new MetricsLedger(explicitPath);
    } catch (error) {
      err.write(`metrics not saved: ${error instanceof Error ? error.message : String(error)}\n`);
      return await finishEarly("metrics-out");
    }
  }
  // Pointing --metrics-out at the default sink must not open the same file
  // twice (the explicit truncate would eat the append handle); one sink,
  // explicit semantics win.
  if (defaultPath !== null && defaultPath !== explicitPath) {
    try {
      sessionLedger = new MetricsLedger(defaultPath, { append: true });
    } catch (error) {
      err.write(`session metrics not saved: ${error instanceof Error ? error.message : String(error)}\n`);
      sessionLedger = null;
    }
  }
  emit(metrics.started);

  let resolved: Awaited<ReturnType<typeof resolveSkillPrompt>>;
  try {
    resolved = await resolveSkillPrompt(prompt, skills);
  } catch (error) {
    err.write("skill: " + visiblePreviewText(error instanceof Error ? error.message : String(error)) + "\n");
    return await finishEarly("skill-error");
  }
  for (const warning of skills?.warnings ?? []) {
    err.write("skill: " + visiblePreviewText(warning) + "\n");
  }

  if (modeNotice !== undefined) {
    err.write(`mode: ${modeNotice}\n`);
  }

  if (instructions.sources.length > 0) {
    err.write(
      `instructions: ${describeInstructions(instructions.sources, root)}\n`,
    );
  }

  if (mcp !== undefined) {
    for (const warning of mcp.warnings) {
      err.write(`mcp: ${warning}\n`);
    }
    for (const status of mcp.statuses) {
      if (status.ok) {
        err.write(
          `mcp: ${status.name} connected (${status.toolCount} tool(s))\n`,
        );
      } else {
        err.write(
          `mcp: ${status.name} failed: ${status.error ?? "unknown error"}\n`,
        );
      }
    }
  }

  if (mode === "ask") {
    err.write(
      "ask mode has no interactive approver in --print: anything not allowed by a rule is denied.\n" +
        "Add rules under \"permissions\" in config.json to allow specific actions.\n",
    );
  } else if (mode === "plan") {
    err.write("plan mode: writes, commands, web requests, and MCP calls will be denied.\n");
  }

  let rules: readonly Rule[];
  try {
    const loaded = await loadPermissionRules({
      workspace: root,
      user: { file: config.settingsFile ?? "config.json", value: config.permissions ?? [] },
    });
    const flagRules: Rule[] = [
      ...(options.allow ?? []).map((resource) => ({
        action: "fs.write" as const, resource, effect: "allow" as const, source: "prompt" as const,
      })),
      ...(options.allowExec ?? []).map((resource) => ({
        action: "exec" as const, resource, effect: "allow" as const, source: "prompt" as const,
      })),
    ];
    rules = [...loaded.rules, ...flagRules];
    for (const warning of loaded.warnings) err.write(`permission rule: ${warning}\n`);
    // Only explain the policy when there is something to explain: rules or an
    // active reviewer. A plain read-only run stays quiet on stderr.
    // A headless run has no human, so a "human" resolver is effectively none.
    const resolver = MODES[mode].resolver === "human" ? "none" : MODES[mode].resolver;
    if (rules.length > 0 || resolver === "reviewer") {
      err.write(`permission: mode=${mode} resolver=${resolver} rules=${rules.length}\n`);
      for (const rule of rules) {
        err.write(`  ${rule.effect} ${rule.action} ${rule.resource}\n`);
      }
    }
  } catch (error) {
    err.write(`permission rules: ${error instanceof Error ? error.message : String(error)}\n`);
    return await finishEarly("permission-rules");
  }

  let sessionWarned = false;
  const warnSession = (error: Error | null) => {
    if (error === null || sessionWarned) return;
    sessionWarned = true;
    err.write(`session not saved: ${error.message}\n`);
  };

  if (resumed) {
    err.write(
      `resumed session ${resumed.header.id} (${resumed.messages.length} message(s))\n`,
    );
  } else if (session) {
    err.write(
      `session ${session.id} · resume with: cooper --resume ${session.id}\n`,
    );
  }

  // The system prompt is regenerated, never restored: cwd and project
  // instructions may have changed since the session was saved. The mode is
  // carried by a runtime notice appended after the resumed history so the
  // provider's cached prefix stays intact.
  const userMessages = resolved.activation ? [resolved.activation, resolved.user] : [resolved.user];
  const modeMessage = permissionModeNotice(mode);

  const messages: Message[] = [
    {
      role: "system",
      content: buildSystemPrompt({
        root,
        interactive: false,
        instructions: instructions.text,
        skills,
      }),
    },
    ...(resumed?.messages ?? []),
    modeMessage,
    ...userMessages,
  ];
  const changed = modelSelectionChanged(resumed?.modelSelection, config);
  if (config.modelSelection?.tier || resumed?.modelSelection?.tier || changed) {
    err.write(`model: ${visiblePreviewText(describeModel(config))}\n`);
    if (changed) err.write("Saved model settings differ from the effective settings.\n");
  }
  if (needsResumeBudgetCheck(config, resumed?.modelSelection)) {
    const budget = modelBudget(config, messages, tools, provider);
    if (budget.estimated > budget.limit) {
      err.write(`${visiblePreviewText(transitionMessage(config, budget))} Choose a larger tier or resume in the TUI to approve compaction.\n`);
      return await finishEarly("resume-budget");
    }
  }
  if (session) {
    const persist = durable ? persistRunRecord : warnSession;
    if (config.modelSelection) persist(session.appendModelSelection(config.modelSelection));
    persist(session.appendMessage(modeMessage));
    if (!durable) for (const message of userMessages) warnSession(session.appendMessage(message));
  }

  let atLineStart = true;
  let wroteText = false;
  let sawDelta = false;
  let lastAnswer = "";
  const answerParts: string[] = [];

  // Reasoning is display-only and never enters the conversation history.
  // It streams to stderr in real time: buffering to completed lines would
  // reorder short, newline-free reasoning until after the answer.
  let reasoningOpen = false;
  let reasoningLineStart = true;

  const writeReasoning = (delta: string) => {
    if (!reasoningOpen) {
      endTextLine();
      reasoningOpen = true;
      reasoningLineStart = true;
    }
    const parts = delta.split("\n");
    for (let index = 0; index < parts.length; index += 1) {
      if (reasoningLineStart) {
        err.write("⋯ ");
        reasoningLineStart = false;
      }
      err.write(parts[index] ?? "");
      if (index < parts.length - 1) {
        err.write("\n");
        reasoningLineStart = true;
      }
    }
  };

  const closeReasoning = () => {
    if (!reasoningOpen) return;
    if (!reasoningLineStart) err.write("\n");
    reasoningOpen = false;
  };

  const writeText = (delta: string) => {
    if (delta.length === 0) return;
    answerParts.push(delta);
    if (outputFormat === "text") out.write(delta);
    wroteText = true;
    atLineStart = delta.endsWith("\n");
  };

  // Progress goes to stderr, but it must not visually collide with answer
  // text already in flight on stdout.
  const endTextLine = () => {
    if (outputFormat !== "text") return;
    if (!atLineStart) {
      out.write("\n");
      atLineStart = true;
    }
  };

  let sawToolStart = false;
  let denied = false;
  let run: CliSessionRun | undefined;
  let outcome: RunMetricsStatus = "completed";
  let outcomeReason: string | null = null;
  let exitCode = 0;
  let stop = false;
  const onStop = () => warnSession(run?.requestStop() ?? null);
  try {
    if (durable) {
      if (session) prepareCliSession(session);
      run = new CliSessionRun(session!, userMessages, runId);
      signal?.addEventListener("abort", onStop, { once: true });
      if (signal?.aborted) onStop();
    }
    for await (const event of runAgent({
      provider,
      model: config.model,
      tools,
      messages,
      context: {
        root,
        jobs: jobScope(jobs, jobOwner),
        imageInput: config.modelSelection?.imageInput === true,
      },
      mode,
      rules,
      resolveAsk: mode === "auto"
        ? createAuxiliaryReviewer(config, {
          workspace: root,
          network: true,
          isolation: "none",
        }, { model: config.model, contextWindow: config.context.window, provider })
        : undefined,
      contextBudget: config.context,
      summarizer: resolveSummaryTarget(config, { model: config.model, contextWindow: config.context.window, provider }),
      useProviderEstimate: Boolean(config.modelSelection?.tier),
      preserveFittingInitialHistory: resumed !== null && resumed !== undefined && needsResumeBudgetCheck(config, resumed.modelSelection),
      signal,
      beforeTool: run?.beforeTool,
      requireCompleteResponse: durable,
    })) {
      const metric = metrics.record(event);
      if (metric !== null) emit(metric);
      if (run) run.record(event, messages);
      switch (event.type) {
        case "turn-start": {
          sawDelta = false;
          break;
        }

        case "model-attempt": {
          break;
        }

        case "retry-wait": {
          closeReasoning();
          break;
        }

        case "text-delta": {
          // Reasoning for this turn is over once the answer starts.
          closeReasoning();
          sawDelta = true;
          writeText(event.delta);
          break;
        }

        case "reasoning-delta": {
          if (showReasoning) writeReasoning(event.delta);
          break;
        }

        case "assistant-done": {
          lastAnswer = event.content;
          closeReasoning();
          // Some providers report text only in the completion, with no deltas.
          if (!sawDelta) writeText(event.content);
          break;
        }

        case "tool-start": {
          endTextLine();
          err.write(`→ ${event.call.name} ${oneLine(event.summary)}\n`);
          sawToolStart = true;
          break;
        }

        case "tool-end": {
          endTextLine();
          if (event.denied) denied = true;
          if (!sawToolStart) err.write(`→ ${event.call.name} ${oneLine(event.summary)}\n`);
          sawToolStart = false;
          const icon = event.denied
            ? ICONS.denied
            : event.isError
              ? ICONS.error
              : ICONS.ok;
          const detail = event.call.name === "web_fetch" && !event.denied
            ? webFetchOutput(event.call.name, event.result.content).split("\n", 1)[0] : undefined;
          err.write(`  ${icon} ${event.durationMs}ms${detail ? ` · ${oneLine(detail, 200)}` : ""}\n`);
          break;
        }

        case "context-compacted": {
          endTextLine();
          err.write(
            `⤓ context ${formatTokens(event.before)} → ${formatTokens(event.after)} tokens (${event.action})\n`,
          );
          break;
        }

        case "max-turns": {
          endTextLine();
          err.write(`Stopped after ${event.turns} turns without finishing.\n`);
          outcome = "limit-reached";
          outcomeReason = "limit-reached";
          exitCode = 1;
          stop = true;
          break;
        }
      }

      if (stop) break;

      // Reasoning and text deltas are display-only; the durable assistant
      // message and tool results arrive as whole events.
      if (!run && (
        event.type === "assistant-done" ||
        event.type === "tool-end" ||
        event.type === "context-compacted"
      )) {
        warnSession(session?.recordEvent(event, messages) ?? null);
      }
    }
  } catch (error) {
    warnSession(run?.finish(true) ?? null);
    closeReasoning();
    endTextLine();
    if (signal?.aborted) {
      outcome = "stopped";
      outcomeReason = "user-stop";
      exitCode = 130;
      err.write("Interrupted.\n");
    } else {
      outcome = "failed";
      outcomeReason = run?.failureReason() ?? "provider-error";
      exitCode = 1;
      err.write(
        `Error: ${visiblePreviewText(modelRequestError(config, error))}\n`,
      );
    }
  } finally {
    signal?.removeEventListener("abort", onStop);
    // The run is over: a headless process does not leave jobs behind. The
    // model is expected to job_output(..., wait: true) before finishing if
    // it needs a result in the final answer.
    await jobs.shutdown(jobOwner);
  }

  if (outcome === "completed") {
    // 2 tells scripts "a tool was denied", distinct from 1 (the run failed).
    exitCode = denied ? 2 : 0;
  }
  if (wroteText && !atLineStart && outputFormat === "text") out.write("\n");

  const answer = lastAnswer.length > 0 ? lastAnswer : answerParts.join("");
  return finalizeRun(outcome, outcomeReason, exitCode, answer);
}
