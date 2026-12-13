import { setTimeout as wait } from "node:timers/promises";
import type { Message, ProviderData, ToolCall } from "./types.js";
import type { Provider, TokenUsage } from "./provider/types.js";
import { inputTokenCount } from "./provider/types.js";
import type { Continuation } from "./provider/continuation.js";
import { providerRetryDelay } from "./provider/retry.js";
import path from "node:path";
import { resolveInRoot, resolveSandboxProjectRoot } from "./tools/paths.js";
import {
  DEFAULT_CONTEXT_CONFIG,
  estimateContextTokens,
  prepareContext,
  resolveContextConfig,
  type ContextAction,
  type ContextSettings,
} from "./context/budget.js";
import {
  INITIAL_CALIBRATION,
  applyCalibration,
  updateCalibration,
  type Calibration,
} from "./context/estimator.js";
import {
  toolHasEffects,
  toToolSpec,
  type Tool,
  type ToolCapability,
  type ToolContext,
  type ToolPreview,
  type ToolResult,
} from "./tools/tool.js";
import type { ApprovalOutcome, AskResolver, AskReview } from "./permission/ask.js";
import type {
  NetworkAccessDecision,
  NetworkAccessRequest,
  ShellSandboxPlatform,
} from "./tools/shell-sandbox.js";
import {
  isReadOnlyAction,
  netAction,
  requiresHumanApproval,
  resolveAction,
  type Action,
  type NetAction,
} from "./permission/action.js";
import { makeRoots, type CanonicalRoots } from "./permission/contain.js";
import { decide, type Decision } from "./permission/decide.js";
import { MODES, type ModeName } from "./permission/mode.js";
import type { SessionGrants } from "./permission/grants.js";
import { PRESETS, type Preset } from "./permission/preset.js";
import type { Rule } from "./permission/rules.js";

export type ApprovalRequest = {
  call: ToolCall;
  toolName: string;
  /** Human-readable description produced by the tool's summarize(). */
  summary: string;
  /** Parsed and schema-validated tool input. */
  input: unknown;
  /** What the tool is allowed to do (read / write / execute / network). */
  capabilities: readonly ToolCapability[];
  /**
   * Side-effect-free preview of the effect, or a reason it is unavailable.
   * Undefined when the tool did not supply a preview.
   */
  preview?: ToolPreview;
  /** A new request for the same call after its file preview changed. */
  previewChanged?: boolean;
  /** The surface can keep an approval for this conversation, in memory only. */
  allowSessionGrant?: boolean;
  reviewReason?: string;
};

export type AgentEvent =
  | { type: "turn-start"; turn: number }
  | { type: "model-attempt"; turn: number; attempt: number; estimatedInputTokens: number }
  | { type: "retry-wait"; attempt: number; maxAttempts: number; delayMs: number }
  | { type: "text-delta"; delta: string }
  /** Ephemeral reasoning summary. Never added to `messages`. */
  | { type: "reasoning-delta"; delta: string }
  | {
      type: "assistant-done";
      content: string;
      toolCalls: ToolCall[];
      usage?: TokenUsage;
      /** Provider finish reason, when the adapter reported one. */
      finishReason?: string | null;
      /** Wall time from request start to the completed response. */
      durationMs?: number;
      /** Time from request start to the first text/reasoning delta. */
      ttftMs?: number;
      /** 1-based attempt that produced this response. */
      attempt?: number;
      /** Protocol state that must be replayed to the same provider. */
      continuation?: Continuation;
      /** Legacy continuation data from older adapters/sessions. */
      providerData?: ProviderData;
    }
  | { type: "tool-start"; call: ToolCall; summary: string; actionKind?: Action["kind"]; mutable?: boolean }
  | { type: "tool-approval"; call: ToolCall; summary: string; outcome: ApprovalOutcome; review?: AskReview }
  /** One resolver call that actually ran; emitted for every reviewer attempt. */
  | { type: "review-completed"; call: ToolCall; toolName: string; review: AskReview }
  | {
      type: "tool-end";
      call: ToolCall;
      summary: string;
      result: ToolResult;
      isError: boolean;
      denied: boolean;
      durationMs: number;
      /** Permission action the tool declared, when it has one. */
      actionKind?: Action["kind"];
      /** Whether the tool is capable of changing state. */
      mutable?: boolean;
      /** Time spent waiting for a human or reviewer decision. */
      approvalWaitMs?: number;
      approval?: "user-denied" | "process-grant";
      requiresReview?: boolean;
    }
  | {
      type: "context-compacted";
      action: ContextAction["action"];
      /** Estimated tokens in the conversation before and after compaction. */
      before: number;
      after: number;
      /** Provider usage for a summarizer request, when one ran. */
      usage?: TokenUsage;
    }
  | { type: "max-turns"; turns: number };

export type RunAgentOptions = {
  provider: Provider;
  model: string;
  tools: Tool[];
  /** Conversation history, appended to in place. The caller owns it across turns. */
  messages: Message[];
  context: ToolContext;
  /**
   * Required: every surface must state its policy explicitly. The policy is
   * fail-closed, so forgetting an approver denies gated tools instead of
   * running them unattended.
   */
  /**
   * The user-facing mode. It bundles the preset ceiling with whoever answers
   * `ask`; the agent takes it as given and never falls back to another mode.
   */
  mode: ModeName;
  sandboxPlatform?: ShellSandboxPlatform;
  rules?: readonly Rule[];
  /** Memory-only approvals for this conversation; never persisted. */
  grants?: SessionGrants;
  /**
   * User-level, workspace-scoped network rules. They are checked after
   * `decide()` and cannot widen a deny. The host owns persistence and lets the
   * user revoke entries; the agent loop only reads and appends.
   */
  networkGrants?: {
    allows(action: NetAction): boolean;
    grant(action: NetAction): void;
  };
  /** Answers `ask` on the user's behalf; installed by the Auto mode. */
  resolveAsk?: AskResolver;
  maxTurns?: number;
  signal?: AbortSignal;
  /**
   * Context budgeting for the conversation. Defaults to a 200k window; pass
   * `false` to send history untouched (tests, or a host with its own policy).
   */
  contextBudget?: ContextSettings | false;
  useProviderEstimate?: boolean;
  preserveFittingInitialHistory?: boolean;
  retryModelRequests?: boolean;
  recoveryReadOnly?: boolean;
  requireCompleteResponse?: boolean;
  beforeTool?: (call: ToolCall, mutable: boolean) => void;
  /**
   * Called only when the permission policy returns "prompt". Returning
   * "deny" feeds a denial result back to the model instead of running the
   * tool; "allow-session" grants the tool for the rest of this process.
   * When omitted, prompted tools are denied (fail closed).
   */
  approve?: (
    request: ApprovalRequest,
  ) => Promise<ApprovalOutcome> | ApprovalOutcome;
};

const NO_RETRY =
  "Do not retry the same call; explain what you wanted to do and ask how to proceed.";

const USER_DENIED_MESSAGE =
  `Permission denied by the user. The tool was not executed. ${NO_RETRY}`;

const NO_APPROVER_MESSAGE =
  `Permission denied: this run has no interactive approver, so the tool was not executed. ${NO_RETRY}`;

/** Map a user-facing mode to the preset that carries its ceiling and defaults. */
function actionPreset(mode: ModeName): Preset {
  switch (mode) {
    case "plan": return PRESETS.plan;
    case "ask": return PRESETS.manual;
    case "acceptEdits":
    case "auto": return PRESETS.acceptEdits;
  }
}

function actionDeniedMessage(verdict: Decision): string {
  if (verdict.by === "ceiling") {
    return `Permission denied: the path is outside the workspace, or this preset does not allow the action. ${NO_RETRY}`;
  }
  if (verdict.by === "floor") {
    return `Permission denied by a protected-path rule. ${NO_RETRY}`;
  }
  return `Permission denied. ${NO_RETRY}`;
}

/**
 * Build the per-command egress approver. The host proxy calls this for every
 * destination the configured rules and grants have not already decided, so it
 * runs `decide()` and the mode's resolver exactly like an ordinary action.
 */
function createNetworkApprover(
  options: RunAgentOptions,
  call: ToolCall,
  command: string,
  messages: readonly Message[],
  context: ToolContext,
): (request: NetworkAccessRequest) => Promise<NetworkAccessDecision> {
  return async ({ host, port }) => {
    if (context.signal?.aborted) return "deny";
    let action: NetAction;
    try {
      action = netAction(`http://${host.includes(":") ? `[${host}]` : host}:${port}/`);
    } catch {
      return "deny";
    }
    const verdict = decide(action, actionPreset(options.mode), options.rules ?? []);
    if (verdict.effect === "deny") return "deny";
    if (verdict.effect === "allow") return "allow";
    if (options.grants?.allows(action) || options.networkGrants?.allows(action)) return "allow";

    const summary = `Network access to ${host}:${port}`;
    const preview: ToolPreview = {
      kind: "text",
      title: "Network access",
      text: `The command wants to reach ${host}:${port}.\n\n$ ${command}`,
    };
    const resolver = MODES[options.mode].resolver;
    if (resolver === "none") return "deny";
    if (resolver === "reviewer") {
      if (!options.resolveAsk) return "deny";
      try {
        const review = await options.resolveAsk({
          callId: `${call.id}:net:${host}:${port}`,
          toolName: "shell",
          summary,
          input: { host, port },
          action,
          preview,
          messages,
          context,
        });
        if (context.signal?.aborted) return "deny";
        return review.decision === "allow" ? "allow" : "deny";
      } catch {
        return "deny";
      }
    }
    if (!options.approve) return "deny";
    try {
      const outcome = await options.approve({
        call: { id: `${call.id}:net:${host}:${port}`, name: "network", arguments: JSON.stringify({ host, port }) },
        toolName: "network",
        summary,
        input: { host, port },
        capabilities: ["network"],
        preview,
        allowSessionGrant: true,
      });
      if (context.signal?.aborted) return "deny";
      if (outcome === "deny") return "deny";
      if (outcome === "allow-session") {
        options.grants?.grant(action);
        options.networkGrants?.grant(action);
      }
      return "allow";
    } catch {
      return "deny";
    }
  };
}

const CONTEXT_ERROR_PATTERN =
  /context.{0,24}(length|window)|maximum context|prompt is too long|reduce the length|too many tokens|exceeds the maximum/i;

function isContextLengthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return CONTEXT_ERROR_PATTERN.test(message);
}

function summarize(tool: Tool, input: unknown, call: ToolCall): string {
  try {
    return tool.summarize?.(input) ?? call.arguments;
  } catch {
    return call.arguments;
  }
}

async function executeTool(
  tool: Tool,
  input: unknown,
  context: ToolContext,
  approvedPreview?: ToolPreview,
): Promise<ToolResult> {
  try {
    return await tool.execute(input, context, approvedPreview);
  } catch (error) {
    return {
      content: `Error: ${error instanceof Error ? error.message : String(error)}`,
      isError: true,
    };
  }
}

async function requestToolApproval(
  approve: NonNullable<RunAgentOptions["approve"]>,
  tool: Tool,
  request: ApprovalRequest,
  context: ToolContext,
  resolve?: (request: ApprovalRequest) => Promise<AskReview>,
): Promise<
  | { outcome: ApprovalOutcome; preview?: ToolPreview; review?: AskReview; reviews?: AskReview[] }
  | { error: string; denied?: boolean; reviews?: AskReview[] }
> {
  let previewChanged = false;
  let reviewerPreviewRejections = 0;
  const reviews: AskReview[] = [];
  for (;;) {
    let preview: ToolPreview | undefined;
    try {
      preview = await tool.preview?.(request.input, context);
    } catch {
      // The surface can still show the action summary if no preview is available.
    }
    context.signal?.throwIfAborted();
    if (preview?.kind === "invalid") return { error: preview.reason };

    if (resolve) {
      let review: AskReview;
      try {
        review = await resolve({ ...request, preview, previewChanged });
      } catch {
        context.signal?.throwIfAborted();
        review = { decision: "deny", reason: "The automatic reviewer failed." };
      }
      reviews.push(review);
      context.signal?.throwIfAborted();
      if (review.decision === "allow") {
        // The reviewer approved the preview it was shown. If the file or
        // working directory changed since then, review the new preview
        // instead of executing an effect nobody approved.
        if (
          (preview?.kind !== "diff" && preview?.kind !== "command") ||
          !preview.revalidate || await preview.revalidate()
        ) {
          context.signal?.throwIfAborted();
          return { outcome: "allow", preview, review, reviews };
        }
        context.signal?.throwIfAborted();
        reviewerPreviewRejections += 1;
        if (reviewerPreviewRejections >= 3) {
          return {
            outcome: "deny",
            review: { decision: "deny", reason: "The preview kept changing during review." },
            reviews,
          };
        }
        previewChanged = true;
        continue;
      }
      // The reviewer is the decision maker in Auto: uncertainty is a denial,
      // never another prompt to the user.
      const denial: AskReview = review.decision === "deny"
        ? review
        : { decision: "deny", reason: review.reason };
      return { outcome: "deny", review: denial, reviews };
    }

    let outcome: ApprovalOutcome;
    try {
      outcome = await approve({ ...request, preview, previewChanged });
    } catch {
      return { error: "The approval request could not be completed.", denied: true };
    }
    if (outcome !== "allow" && outcome !== "allow-session") return { outcome: "deny" };
    if (outcome === "allow-session" && request.allowSessionGrant !== true) {
      return { outcome: "deny" };
    }
    context.signal?.throwIfAborted();
    if (
      (preview?.kind !== "diff" && preview?.kind !== "command") ||
      !preview.revalidate || await preview.revalidate()
    ) {
      context.signal?.throwIfAborted();
      return { outcome, ...(preview === undefined ? {} : { preview }) };
    }
    context.signal?.throwIfAborted();
    previewChanged = true;
  }
}

/**
 * The UI-independent agent loop: stream a model response, execute any tool
 * calls, feed results back, repeat until the model answers without tools.
 *
 * Emits events instead of writing to stdout so every surface (TUI, desktop,
 * server) can render it independently.
 */
export async function* runAgent(
  options: RunAgentOptions,
): AsyncGenerator<AgentEvent, void, void> {
  const { provider, model, tools, messages, context } = options;
  // Tools that can block (MCP, long commands) need the same abort signal as
  // the provider stream so Ctrl+C cancels them too.
  const toolContext: ToolContext = {
    ...context,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    requireShellSandbox: Boolean(options.sandboxPlatform),
  };
  const maxTurns = options.maxTurns ?? 25;
  const specs = tools.map(toToolSpec);
  const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const tool of tools) {
    for (const alias of tool.aliases ?? []) {
      if (!toolsByName.has(alias)) toolsByName.set(alias, tool);
    }
  }

  // Containment needs canonical roots once per run. If they cannot be
  // resolved, tools that describe an action fall back to the legacy policy.
  let roots: CanonicalRoots | undefined;
  try {
    roots = await makeRoots({ workspace: context.root });
  } catch {
    roots = undefined;
  }
  toolContext.readDecision = async (relativePath) => {
    if (!roots) return "deny";
    try {
      const action = await resolveAction({ kind: "fs.read", path: relativePath }, roots);
      const { effect } = decide(action, actionPreset(options.mode), options.rules ?? []);
      if (effect === "ask" && options.grants?.allows(action)) return "allow";
      return effect;
    } catch {
      return "deny";
    }
  };

  const contextConfig =
    options.contextBudget === false
      ? null
      : resolveContextConfig(
          options.contextBudget ?? { window: DEFAULT_CONTEXT_CONFIG.window },
        );
  let calibration: Calibration = INITIAL_CALIBRATION;

  const compact = (force: boolean, budgetOverride?: number, onlyIfOverLimit?: boolean) =>
    prepareContext({
      messages,
      tools: specs,
      provider,
      model,
      config: contextConfig ?? DEFAULT_CONTEXT_CONFIG,
      calibration,
      signal: options.signal,
      force,
      budgetOverride,
      useProviderEstimate: options.useProviderEstimate,
      onlyIfOverLimit,
    });

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    options.signal?.throwIfAborted();
    yield { type: "turn-start", turn };

    if (contextConfig) {
      const actions = await compact(false, undefined, turn === 1 && options.preserveFittingInitialHistory);
      for (const action of actions) {
        yield { type: "context-compacted", ...action };
      }
    }

    let content = "";
    let toolCalls: ToolCall[] = [];
    let usage: TokenUsage | undefined;
    let continuation: Continuation | undefined;
    let providerData: ProviderData | undefined;
    let emittedText = false;
    let retried = false;
    let attempt = 0;
    let waitedMs = 0;
    let finishReason: string | null = null;
    let requestStartedAt = 0;
    let firstTokenAt: number | undefined;

    for (;;) {
      options.signal?.throwIfAborted();
      attempt += 1;
      content = "";
      toolCalls = [];
      usage = undefined;
      continuation = undefined;
      providerData = undefined;
      emittedText = false;
      finishReason = null;
      firstTokenAt = undefined;

      const wireEstimate = options.useProviderEstimate
        ? provider.estimateInputTokens?.({ model, messages, tools: specs }) : undefined;
      const estimated = wireEstimate === undefined
        ? estimateContextTokens(messages, specs, calibration) : applyCalibration(wireEstimate, calibration);

      yield {
        type: "model-attempt",
        turn,
        attempt,
        estimatedInputTokens: estimated,
      };
      requestStartedAt = Date.now();

      try {
        let completed = false;
        for await (const event of provider.stream({
          model,
          messages,
          tools: specs,
          signal: options.signal,
        })) {
          options.signal?.throwIfAborted();
          if (event.type === "text") {
            emittedText = true;
            firstTokenAt ??= Date.now();
            content += event.delta;
            yield { type: "text-delta", delta: event.delta };
          } else if (event.type === "reasoning") {
            emittedText = true;
            firstTokenAt ??= Date.now();
            yield { type: "reasoning-delta", delta: event.delta };
          } else if (event.type === "done") {
            if ((options.requireCompleteResponse || event.message.toolCalls.length) &&
                ["length", "max_tokens", "model_context_window_exceeded", "content_filter"].includes(event.finishReason ?? "")) {
              throw new Error(`Model response stopped before completion (${event.finishReason}).`);
            }
            completed = true;
            content = event.message.content;
            toolCalls = event.message.toolCalls;
            usage = event.usage;
            finishReason = event.finishReason;
            continuation = event.message.continuation;
            providerData = event.message.providerData;
            const observedInput = inputTokenCount(event.usage);
            if (observedInput > 0) {
              calibration = updateCalibration(
                calibration,
                observedInput,
                estimated,
              );
            }
          }
        }
        options.signal?.throwIfAborted();
        if (!completed) throw new Error("Provider stream ended before completion.");
        break;
      } catch (error) {
        options.signal?.throwIfAborted();
        // The window we assumed may be larger than the real one. Compact hard
        // and retry once; only safe before any text reached the user.
        if (
          !retried &&
          attempt < 3 &&
          !emittedText &&
          contextConfig &&
          isContextLengthError(error)
        ) {
          retried = true;
          // The rejected request was `estimated` tokens, so the real window is
          // smaller than that. Compact to half of it and try again.
          const actions = await compact(
            true,
            Math.floor(estimated / 2),
          );
          if (actions.length === 0) throw error;
          for (const action of actions) {
            yield { type: "context-compacted", ...action };
          }
          continue;
        }
        if (options.retryModelRequests !== false && !emittedText && !isContextLengthError(error) && attempt < 3) {
          const delayMs = providerRetryDelay(error, attempt, 15_000 - waitedMs);
          if (delayMs !== undefined) {
            waitedMs += delayMs;
            yield { type: "retry-wait", attempt: attempt + 1, maxAttempts: 3, delayMs };
            await wait(delayMs, undefined, { signal: options.signal });
            continue;
          }
        }
        throw error;
      }
    }

    messages.push(
      toolCalls.length > 0
        ? {
            role: "assistant",
            content,
            toolCalls,
            ...(continuation !== undefined
              ? { continuation }
              : providerData !== undefined
                ? { providerData }
                : {}),
          }
        : {
            role: "assistant",
            content,
            ...(continuation !== undefined
              ? { continuation }
              : providerData !== undefined
                ? { providerData }
                : {}),
          },
    );
    const durationMs = Date.now() - requestStartedAt;
    const ttftMs = firstTokenAt === undefined ? undefined : firstTokenAt - requestStartedAt;
    yield {
      type: "assistant-done",
      content,
      toolCalls,
      usage,
      finishReason,
      durationMs,
      ...(ttftMs === undefined ? {} : { ttftMs }),
      attempt,
      ...(continuation !== undefined ? { continuation } : {}),
      ...(providerData !== undefined ? { providerData } : {}),
    };

    if (toolCalls.length === 0) return;

    for (const originalCall of toolCalls) {
      toolContext.signal?.throwIfAborted();
      const tool = toolsByName.get(originalCall.name);
      // Keep the provider's call in history and use the canonical name for execution events.
      const call = tool && tool.name !== originalCall.name
        ? { ...originalCall, name: tool.name }
        : originalCall;

      let input: unknown;
      let invalid: Error | null = null;

      if (!tool) {
        invalid = new Error(`Unknown tool: ${call.name}`);
      } else {
        try {
          const rawInput = call.arguments.trim()
            ? JSON.parse(call.arguments)
            : {};
          input = tool.inputSchema.parse(rawInput);
        } catch (error) {
          invalid = error instanceof Error ? error : new Error(String(error));
        }
      }

      const summary =
        tool && !invalid ? summarize(tool, input, call) : call.arguments;
      let startedAt = Date.now();
      let executedWithEffects = false;
      let result: ToolResult | undefined;
      let denied = false;
      let approval: "user-denied" | "process-grant" | undefined;
      let approvedPreview: ToolPreview | undefined;
      let actionKind: Action["kind"] | undefined;
      let mutable = false;
      let approvalWaitMs: number | undefined;

      if (!tool || invalid) {
        result = {
          content: `Error: ${invalid?.message ?? "Unknown tool"}`,
          isError: true,
        };
      } else {
        mutable = toolHasEffects(tool.capabilities);
        let action: Action | undefined;
        if (tool.actionOf && roots) {
          try {
            action = await resolveAction(tool.actionOf(input), roots);
            actionKind = action.kind;
          } catch (error) {
            result = {
              content: `Error: ${error instanceof Error ? error.message : String(error)}`,
              isError: true,
            };
          }
        }

        if (action && tool.name === "shell" && toolContext.requireShellSandbox && !toolContext.shellSandbox) {
          // A sandboxed shell that cannot start must not fall back to the host,
          // and there is no point asking for approval before saying so.
          denied = true;
          result = { content: "The shell sandbox is unavailable. No command was started.", isError: true };
        } else if (action) {
          // New engine: tools that describe their action go through decide().
          const verdict = decide(action, actionPreset(options.mode), options.rules ?? []);
          if (options.recoveryReadOnly && !isReadOnlyAction(action.kind)) {
            denied = true;
            result = { content: "This continuation is a read-only recovery check. Report what you can verify and ask the user how to proceed.", isError: true };
          } else if (verdict.effect === "deny") {
            denied = true;
            result = { content: actionDeniedMessage(verdict), isError: true };
          } else if (verdict.effect === "ask" && options.grants?.allows(action)) {
            // Approved earlier in this conversation; the grant is memory only.
            approval = "process-grant";
          } else if (verdict.effect === "ask") {
            const approver = options.approve;
            // Installing a git hook changes code that runs on later commits;
            // it is never delegated to the Auto reviewer.
            const resolverKind = requiresHumanApproval(action)
              ? "human"
              : MODES[options.mode].resolver;
            const reviewer = resolverKind === "reviewer" ? options.resolveAsk : undefined;
            if (resolverKind === "none") {
              denied = true;
              result = {
                content: `Permission denied: Plan mode cannot approve this action, so the tool was not executed. ${NO_RETRY}`,
                isError: true,
              };
            } else if (resolverKind === "reviewer" && reviewer === undefined) {
              denied = true;
              result = {
                content: `Permission denied: Auto mode needs a configured reviewer, so the action was not run. ${NO_RETRY}`,
                isError: true,
              };
            } else if (reviewer || approver) {
              const approvalStartedAt = Date.now();
              const response = await requestToolApproval(
                reviewer ? (() => "deny" as const) : approver!,
                tool,
                {
                  call, toolName: tool.name, summary, input, capabilities: tool.capabilities,
                  allowSessionGrant: options.grants !== undefined,
                },
                toolContext,
                reviewer === undefined
                  ? undefined
                  : (request) => reviewer({
                    callId: call.id,
                    toolName: tool.name,
                    summary,
                    input,
                    action,
                    ...(request.preview === undefined ? {} : { preview: request.preview }),
                    messages,
                    context: toolContext,
                  }),
              );
              approvalWaitMs = Date.now() - approvalStartedAt;
              if (options.beforeTool) toolContext.signal?.throwIfAborted();
              if ("error" in response) {
                denied = response.denied === true;
                result = { content: `Error: ${response.error}`, isError: true };
              } else {
                approvedPreview = response.preview;
                for (const review of response.reviews ?? []) {
                  if (review.call !== undefined) {
                    yield { type: "review-completed", call, toolName: tool.name, review };
                  }
                }
                if (response.outcome === "allow-session") {
                  options.grants?.grant(action);
                } else if (response.outcome !== "allow") {
                  denied = true;
                  if (reviewer) {
                    result = {
                      content: `Permission denied by the automatic reviewer${
                        response.review?.reason ? `: ${response.review.reason}` : ""
                      }. ${NO_RETRY}`,
                      isError: true,
                    };
                  } else {
                    approval = "user-denied";
                    result = { content: USER_DENIED_MESSAGE, isError: true };
                  }
                }
                yield {
                  type: "tool-approval", call, summary, outcome: response.outcome,
                  ...(response.review === undefined ? {} : { review: response.review }),
                };
              }
            } else {
              denied = true;
              result = { content: NO_APPROVER_MESSAGE, isError: true };
            }
          }
        } else if (result === undefined) {
          // A tool that does not describe its action cannot be judged. Reading
          // is the only capability that needs no judgment, so anything that
          // can write, execute, or use the network is denied until it
          // implements `actionOf`.
          if (toolHasEffects(tool.capabilities)) {
            denied = true;
            result = {
              content: `Permission denied: this tool does not describe its permission action. ${NO_RETRY}`,
              isError: true,
            };
          }
        }

        if (result === undefined) {
          const sandboxWrite = options.sandboxPlatform !== undefined &&
            action?.kind === "fs.write";
          if (sandboxWrite) {
            try {
              await resolveSandboxProjectRoot(toolContext.root);
            } catch (error) {
              denied = true;
              result = { content: error instanceof Error ? error.message : String(error), isError: true };
            }
          }
        }
        if (result === undefined) {
          yield { type: "tool-start", call, summary, actionKind, mutable };
          toolContext.signal?.throwIfAborted();
          options.beforeTool?.(call, toolHasEffects(tool.capabilities));
          startedAt = Date.now();
          executedWithEffects = toolHasEffects(tool.capabilities);
          const networkCommand = typeof (input as { command?: unknown }).command === "string"
            ? (input as { command: string }).command
            : call.arguments;
          const callContext: ToolContext = tool.name === "shell"
            ? { ...toolContext, networkApprove: createNetworkApprover(options, call, networkCommand, messages, toolContext) }
            : toolContext;
          result = await executeTool(tool, input, callContext, approvedPreview);
        }
      }

      const durationMs = Date.now() - startedAt;
      messages.push({
        role: "tool",
        toolCallId: call.id,
        content: result.content,
        ...(result.isError === true ? { isError: true } : {}),
      });
      yield {
        type: "tool-end",
        call,
        summary,
        result,
        isError: result.isError === true,
        denied,
        durationMs,
        actionKind,
        mutable,
        ...(approvalWaitMs === undefined ? {} : { approvalWaitMs }),
        ...(executedWithEffects && toolContext.signal?.aborted && result.isError ? { requiresReview: true } : {}),
        ...(approval === undefined ? {} : { approval }),
      };
    }
  }

  options.signal?.throwIfAborted();
  yield { type: "max-turns", turns: maxTurns };
}
