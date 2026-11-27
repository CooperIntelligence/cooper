import {
  createBuiltinTools,
  createAutoReviewer,
  loadPermissionRules,
  MODES,
  PermissionPolicy,
  permissionModeNotice,
  runAgent,
  type LoadedInstructions,
  type LoadedSession,
  type Message,
  type Provider,
  type Rule,
  type SessionWriter,
  type ShellSandbox,
  type SkillCatalog,
  type Tool,
} from "@cooper/core";
import { linuxWorkspaceNetwork, describeModel, modelRequestError, modelSelectionChanged, type ApprovalMode, type Config } from "@cooper/host";
import { modelBudget, needsResumeBudgetCheck, transitionMessage } from "@cooper/host";
import type { McpReport } from "@cooper/host";
import { resolveSkillPrompt, skillTools } from "./skills.js";
import { visiblePreviewText } from "./preview.js";
import { CliSessionRun, persistRunRecord } from "./session-run.js";
import { webFetchOutput } from "./web-fetch-view.js";
import { buildSystemPrompt, describeInstructions } from "@cooper/host";

/** Minimal sink so tests can capture output without real streams. */
export type Writer = { write(chunk: string): unknown };

export type HeadlessOptions = {
  config: Config;
  root: string;
  mode: ApprovalMode;
  shellSandbox?: ShellSandbox;
  sandboxPlatform?: PermissionPolicy["sandboxPlatform"];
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
  /** Persists the conversation. Omitted by tests and `--no-session` runs. */
  session?: SessionWriter | null;
  /** Extra fs.write allow rules from the command line, source "prompt". */
  allow?: readonly string[];
  /** Extra exec allow rules from the command line, source "prompt". */
  allowExec?: readonly string[];
  /** Conversation to continue, when `--resume` was used. */
  resumed?: LoadedSession | null;
  /** Built-in plus MCP tools; defaults to the built-ins for tests. */
  tools?: Tool[];
  /** MCP startup status and warnings for stderr. */
  mcp?: McpReport;
  /** Restored/refused mode information for stderr. */
  modeNotice?: string;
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
  let resolved: Awaited<ReturnType<typeof resolveSkillPrompt>>;
  try {
    resolved = await resolveSkillPrompt(prompt, skills);
  } catch (error) {
    err.write("skill: " + visiblePreviewText(error instanceof Error ? error.message : String(error)) + "\n");
    return 1;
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
    err.write("plan mode: writes, commands, and web requests will be denied.\n");
  }

  // Nobody can answer an approval prompt here. The non-interactive policy
  // turns ask into a denial instead of relying on a dummy approve callback.
  const permissions = new PermissionPolicy({
    sandboxPlatform: options.sandboxPlatform,
    preset: mode,
    interactive: false,
  });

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
    return 1;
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
    if (resumed.repaired > 0) {
      err.write(`repaired ${resumed.repaired} invalid session row(s)\n`);
    }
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
  const modeMessage = permissionModeNotice(mode, permissions.sandboxPlatform);

  const messages: Message[] = [
    {
      role: "system",
      content: buildSystemPrompt({
        root,
        permissions,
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
      return 1;
    }
  }
  const durable = session?.header.version === 2;
  if (session) {
    const persist = durable ? persistRunRecord : warnSession;
    if (config.modelSelection) persist(session.appendModelSelection(config.modelSelection));
    persist(session.appendPolicy(mode));
    persist(session.appendMessage(modeMessage));
    if (!durable) for (const message of userMessages) warnSession(session.appendMessage(message));
  }

  let atLineStart = true;
  let wroteText = false;
  let sawDelta = false;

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
    out.write(delta);
    wroteText = true;
    atLineStart = delta.endsWith("\n");
  };

  // Progress goes to stderr, but it must not visually collide with answer
  // text already in flight on stdout.
  const endTextLine = () => {
    if (!atLineStart) {
      out.write("\n");
      atLineStart = true;
    }
  };

  let sawToolStart = false;
  let denied = false;
  let run: CliSessionRun | undefined;
  const onStop = () => warnSession(run?.requestStop() ?? null);
  try {
    if (durable) {
      run = new CliSessionRun(session!, userMessages);
      signal?.addEventListener("abort", onStop, { once: true });
      if (signal?.aborted) onStop();
    }
    for await (const event of runAgent({
      provider,
      model: config.model,
      tools,
      messages,
      context: { root, shellSandbox: options.shellSandbox, shellNetwork: linuxWorkspaceNetwork(root, config.linuxNetworkWorkspaces) },
      permissions,
      rules,
      resolveAsk: mode === "auto"
        ? createAutoReviewer(provider, config.reviewModel ?? config.model, {
          workspace: root,
          network: linuxWorkspaceNetwork(root, config.linuxNetworkWorkspaces),
          isolation: options.shellSandbox ? "the platform shell sandbox" : "none",
        })
        : undefined,
      contextBudget: config.context,
      useProviderEstimate: Boolean(config.modelSelection?.tier),
      preserveFittingInitialHistory: resumed !== null && resumed !== undefined && needsResumeBudgetCheck(config, resumed.modelSelection),
      signal,
      beforeTool: run?.beforeTool,
      requireCompleteResponse: durable,
    })) {
      if (run) run.record(event, messages);
      switch (event.type) {
        case "turn-start": {
          sawDelta = false;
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
          return 1;
        }
      }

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
      err.write("Interrupted.\n");
      return 130;
    }
    err.write(
      `Error: ${visiblePreviewText(modelRequestError(config, error))}\n`,
    );
    return 1;
  } finally {
    signal?.removeEventListener("abort", onStop);
  }

  if (wroteText && !atLineStart) out.write("\n");
  // 2 tells scripts "a tool was denied", distinct from 1 (the run failed).
  return denied ? 2 : 0;
}
