import { setTimeout as wait } from "node:timers/promises";
import type { Message, ProviderData, ToolCall } from "./types.js";
import type { Provider, ProviderCost, TokenUsage } from "./provider/types.js";
import { inputTokenCount } from "./provider/types.js";
import type { Continuation } from "./provider/continuation.js";
import { providerRetryDelay } from "./provider/retry.js";
import path from "node:path";
import { resolveInRoot } from "./tools/paths.js";
import {
  DEFAULT_CONTEXT_CONFIG,
  estimateContextTokens,
  prepareContext,
  resolveContextConfig,
  type ContextAction,
  type ContextSettings,
  type SummaryTarget,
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
import { resolveAction, type Action } from "./permission/action.js";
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
  /** Live display reasoning delta. Completed turns also carry `assistant-done.displayReasoning`. */
  | { type: "reasoning-delta"; delta: string }
  | {
      type: "assistant-done";
      content: string;
      toolCalls: ToolCall[];
      /** Display reasoning accumulated for the completed attempt only; reset on retry. */
      displayReasoning?: string;
      usage?: TokenUsage;
      /** Cost exactly as the provider reported it, when the body carried one. */
      cost?: ProviderCost;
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
      /** The run stopped before the tool produced a result of its own. */
      recovery?: "not-started";
    }
  | {
      type: "context-compacted";
      /** Representative kind for this pass ("summarize" if a summary ran, otherwise the last step). */
      action: ContextAction["action"];
      /** Estimated tokens before this prepareContext pass and after its last committed action. */
      before: number;
      after: number;
      /** Every action committed by this prepareContext pass; `runAgent` always sets it. */
      actions?: ContextAction[];
      /** Model that produced the summary, when one ran. */
      model?: string;
      /** Provider usage for a summarizer request, when one ran. */
      usage?: TokenUsage;
      /** Summarizer cost, only when a single call reported one. */
      cost?: ProviderCost;
    }
  | { type: "max-turns"; turns: number };

/**
 * Aggregates one committed `prepareContext` result into a single event so hosts
 * write one checkpoint per compaction pass, while keeping the action list and
 * summary usage/cost intact. The top-level `action` prefers `"summarize"` when a
 * summary ran (matching the carried summary `model`/`usage`/`cost` and callers
 * that count summarizer calls by `action === "summarize"`), otherwise the last
 * committed step's kind.
 */
export function contextCompactedEvent(
  actions: readonly ContextAction[],
): Extract<AgentEvent, { type: "context-compacted" }> {
  const first = actions[0];
  const last = actions.at(-1);
  if (first === undefined || last === undefined) {
    throw new Error("contextCompactedEvent requires at least one committed action.");
  }
  const summary = actions.find((action) => action.action === "summarize");
  return {
    type: "context-compacted",
    action: summary?.action ?? last.action,
    before: first.before,
    after: last.after,
    actions: [...actions],
    ...(summary?.model === undefined ? {} : { model: summary.model }),
    ...(summary?.usage === undefined ? {} : { usage: summary.usage }),
    ...(summary?.cost === undefined ? {} : { cost: summary.cost }),
  };
}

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
  rules?: readonly Rule[];
  /** Memory-only approvals for this conversation; never persisted. */
  grants?: SessionGrants;
  /** Answers `ask` on the user's behalf; installed by the Auto mode. */
  resolveAsk?: AskResolver;
  maxTurns?: number;
  signal?: AbortSignal;
  /**
   * Context budgeting for the conversation. Defaults to a 200k window; pass
   * `false` to send history untouched when a host applies its own policy.
   */
  contextBudget?: ContextSettings | false;
  /** Resolved summary target for compaction calls during this run (never stored in history). */
  summarizer?: SummaryTarget | null;
  /** Defaults to provider.estimateInputTokens when available; pass false for core heuristic. */
  useProviderEstimate?: boolean;
  /**
   * Optional holder shared by successive runs of one session so token-ratio
   * calibration survives Continue / follow-up runs. Resets automatically when
   * `model` differs from the stored model.
   */
  calibrationState?: { model?: string; current: Calibration };
  preserveFittingInitialHistory?: boolean;
  retryModelRequests?: boolean;
  /**
   * Retry transport/service failures after display reasoning but before answer
   * text. Defaults to true; surfaces that render live reasoning into an
   * append-only card without a segment reset can opt out.
   */
  retryAfterReasoning?: boolean;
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

/** Result recorded for a call the run was stopped before it could answer. */
const INTERRUPTED_TOOL_MESSAGE =
  "Tool was not executed because the run was interrupted. Check the user's intent before proposing it again.";

/** Result recorded for a call the run failed before it could answer. */
const FAILED_TOOL_MESSAGE =
  "Tool was not executed because the run failed before it started. Check the user's intent before proposing it again.";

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

const CONTEXT_RATE_LIMIT_PATTERN =
  /rate[ _-]?limit|too many tokens\s+(per|in)\s|tokens?\s+per\s+(min(ute)?|day|hour|sec(ond)?)\b|requests?\s+per\s+(min(ute)?|day|sec(ond)?)\b|\b(TPM|RPM)\b|insufficient_quota|daily\s+(token\s+)?limit/i;

const CONTEXT_ERROR_PATTERN =
  /context[_ -]?length[_ -]?exceeded|context\s+(length|window)\s+(limit\s+)?(exceeded|reached)|context\s+(token\s+)?limit\s+(exceeded|reached)|model_context_window_exceeded|maximum\s+context\s+(length|window|tokens?)|prompt\s+is\s+too\s+long|input\s+(is\s+)?too\s+(long|large)|input\s+(length|tokens?)\s+(exceeds|exceeded|over)|exceeded\s+(the\s+)?(model\s+)?token\s+limit|model\s+token\s+limit\s+(exceeded|reached)|exceed(s|ed)?\s+(the\s+)?maximum\s+(context|number\s+of\s+tokens|input\s+tokens)|payload\s+too\s+large|request\s+entity\s+too\s+large|reduce\s+the\s+(length|context|number\s+of\s+tokens)|too\s+many\s+tokens/i;

function isContextLengthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const status = (error as { status?: unknown; statusCode?: unknown } | null)?.status ??
    (error as { statusCode?: unknown } | null)?.statusCode;
  const code = (error as { code?: unknown } | null)?.code ??
    ((error as { error?: unknown } | null)?.error as { code?: unknown } | undefined)?.code;
  if (
    status === 429 ||
    code === "rate_limit_exceeded" ||
    code === "insufficient_quota" ||
    code === "too_many_requests" ||
    CONTEXT_RATE_LIMIT_PATTERN.test(message)
  ) {
    return false;
  }
  if (status === 413 || code === "context_length_exceeded") return true;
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

function indexTools(tools: readonly Tool[]): Map<string, Tool> {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const tool of tools) {
    for (const alias of tool.aliases ?? []) {
      if (!byName.has(alias)) byName.set(alias, tool);
    }
  }
  return byName;
}

/**
 * Closes a tool-call group the run never finished answering. A tool round
 * pushes the assistant message and then one result per call, so any exit in
 * between — a stop, a failed dispatch, a consumer that stops reading — leaves
 * a history the chat protocol rejects on every later request of this process.
 * The caller owns `messages` across turns, so the missing results are recorded
 * as not executed instead of dropping the visible assistant turn.
 *
 * Only an interrupted run reports events for the abandoned calls. A failed run
 * writes no journal rows: the session layer owns that recovery decision, and a
 * dispatch barrier that failed must stay unconfirmed.
 */
function closeToolCallGroup(options: RunAgentOptions, interrupted: boolean): AgentEvent[] {
  const { messages } = options;
  const lastAssistant = messages.findLastIndex((message) => message.role === "assistant");
  if (lastAssistant < 0) return [];
  const assistant = messages[lastAssistant];
  if (assistant?.role !== "assistant" || (assistant.toolCalls?.length ?? 0) === 0) return [];
  const answered = new Set<string>();
  for (let index = lastAssistant + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.role !== "tool") return [];
    answered.add(message.toolCallId);
  }
  const events: AgentEvent[] = [];
  const toolsByName = indexTools(options.tools);
  for (const call of assistant.toolCalls ?? []) {
    if (answered.has(call.id)) continue;
    const result: ToolResult = {
      content: interrupted ? INTERRUPTED_TOOL_MESSAGE : FAILED_TOOL_MESSAGE,
      isError: true,
    };
    messages.push({
      role: "tool",
      toolCallId: call.id,
      content: result.content,
      isError: true,
    });
    if (!interrupted) continue;
    events.push({
      type: "tool-end",
      call,
      summary: `${call.name}: not-started`,
      result,
      isError: true,
      denied: false,
      durationMs: 0,
      mutable: toolHasEffects(toolsByName.get(call.name)?.capabilities),
      recovery: "not-started",
    });
  }
  return events;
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
  const interrupted = () => options.signal?.aborted === true;
  try {
    yield* runAgentLoop(options);
  } catch (error) {
    for (const event of closeToolCallGroup(options, interrupted())) yield event;
    throw error;
  } finally {
    // A consumer that stops reading mid-round closes this generator with a
    // return rather than an error; the group still has to be replayable.
    closeToolCallGroup(options, interrupted());
  }
}

async function* runAgentLoop(
  options: RunAgentOptions,
): AsyncGenerator<AgentEvent, void, void> {
  const { provider, model, tools, messages, context } = options;
  // Tools that can block (MCP, long commands) need the same abort signal as
  // the provider stream so Ctrl+C cancels them too.
  const toolContext: ToolContext = {
    ...context,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };
  const maxTurns = options.maxTurns ?? 25;
  const specs = tools.map(toToolSpec);
  const toolsByName = indexTools(tools);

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
  if (options.calibrationState !== undefined) {
    if (options.calibrationState.model !== model) {
      options.calibrationState.model = model;
      options.calibrationState.current = INITIAL_CALIBRATION;
    }
    calibration = options.calibrationState.current;
  }
  const summaryCircuit = { failures: 0, paused: false };

  const compact = (
    force: boolean,
    budgetOverride?: number,
    onlyIfOverLimit?: boolean,
    targetMessages: Message[] = messages,
  ) =>
    prepareContext({
      messages: targetMessages,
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
      summarizer: options.summarizer,
      summaryCircuit,
    });

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    options.signal?.throwIfAborted();
    yield { type: "turn-start", turn };

    if (contextConfig) {
      const actions = await compact(false, undefined, turn === 1 && options.preserveFittingInitialHistory);
      if (actions.length > 0) {
        yield contextCompactedEvent(actions);
      }
    }

    let content = "";
    let displayReasoningText = "";
    let toolCalls: ToolCall[] = [];
    let usage: TokenUsage | undefined;
    let cost: ProviderCost | undefined;
    let continuation: Continuation | undefined;
    let providerData: ProviderData | undefined;
    let emittedAnswerText = false;
    let emittedReasoning = false;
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
      displayReasoningText = "";
      toolCalls = [];
      usage = undefined;
      cost = undefined;
      continuation = undefined;
      providerData = undefined;
      emittedAnswerText = false;
      emittedReasoning = false;
      finishReason = null;
      firstTokenAt = undefined;

      const wireEstimate = options.useProviderEstimate !== false
        ? provider.estimateInputTokens?.({ model, messages, tools: specs }) : undefined;
      const baseEstimated = wireEstimate !== undefined
        ? wireEstimate : estimateContextTokens(messages, specs);
      const estimated = applyCalibration(baseEstimated, calibration);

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
            if (event.delta.length > 0) emittedAnswerText = true;
            firstTokenAt ??= Date.now();
            content += event.delta;
            yield { type: "text-delta", delta: event.delta };
          } else if (event.type === "reasoning") {
            // Display reasoning is attached only if this attempt completes;
            // failed attempts are discarded on the next attempt reset.
            emittedReasoning = true;
            firstTokenAt ??= Date.now();
            displayReasoningText += event.delta;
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
            cost = event.cost;
            finishReason = event.finishReason;
            continuation = event.message.continuation;
            providerData = event.message.providerData;
            const observedInput = inputTokenCount(event.usage);
            if (observedInput > 0) {
              calibration = updateCalibration(
                calibration,
                observedInput,
                baseEstimated,
              );
              if (options.calibrationState !== undefined) {
                options.calibrationState.current = calibration;
              }
            }
          }
        }
        options.signal?.throwIfAborted();
        if (!completed) throw new Error("Provider stream ended before completion.");
        break;
      } catch (error) {
        options.signal?.throwIfAborted();
        const canRetryStream = !emittedAnswerText && (options.retryAfterReasoning !== false || !emittedReasoning);
        // The window we assumed may be larger than the real one. Compact hard
        // and retry once; only safe before any text reached the user.
        if (
          !retried &&
          attempt < 3 &&
          canRetryStream &&
          contextConfig &&
          isContextLengthError(error)
        ) {
          retried = true;
          // The rejected request was `estimated` tokens, so the real window is
          // smaller than that. Compact a candidate copy to half of it and
          // commit (emitting context-compacted + checkpoint) only when we
          // actually resend: compaction that does not shrink below the rejected
          // estimate leaves the caller's history untouched.
          const candidate = messages.map((message) =>
            message.role === "assistant" && message.continuation !== undefined
              ? { ...message, continuation: { ...message.continuation } }
              : { ...message },
          );
          const actions = await compact(
            true,
            Math.floor(estimated / 2),
            undefined,
            candidate,
          );
          const afterWire = options.useProviderEstimate !== false
            ? provider.estimateInputTokens?.({ model, messages: candidate, tools: specs }) : undefined;
          const afterEstimated = applyCalibration(
            afterWire !== undefined ? afterWire : estimateContextTokens(candidate, specs),
            calibration,
          );
          if (actions.length === 0 || afterEstimated >= estimated) throw error;
          messages.splice(0, messages.length, ...candidate);
          if (actions.length > 0) {
            yield contextCompactedEvent(actions);
          }
          continue;
        }
        if (options.retryModelRequests !== false && canRetryStream && !isContextLengthError(error) && attempt < 3) {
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
            ...(displayReasoningText ? { displayReasoning: displayReasoningText } : {}),
          }
        : {
            role: "assistant",
            content,
            ...(continuation !== undefined
              ? { continuation }
              : providerData !== undefined
                ? { providerData }
                : {}),
            ...(displayReasoningText ? { displayReasoning: displayReasoningText } : {}),
          },
    );
    const durationMs = Date.now() - requestStartedAt;
    const ttftMs = firstTokenAt === undefined ? undefined : firstTokenAt - requestStartedAt;
    yield {
      type: "assistant-done",
      content,
      toolCalls,
      usage,
      ...(cost === undefined ? {} : { cost }),
      finishReason,
      durationMs,
      ...(ttftMs === undefined ? {} : { ttftMs }),
      attempt,
      ...(displayReasoningText ? { displayReasoning: displayReasoningText } : {}),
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

        if (action) {
          // New engine: tools that describe their action go through decide().
          const verdict = decide(action, actionPreset(options.mode), options.rules ?? []);
          if (verdict.effect === "deny") {
            denied = true;
            result = { content: actionDeniedMessage(verdict), isError: true };
          } else if (verdict.effect === "ask" && options.grants?.allows(action)) {
            // Approved earlier in this conversation; the grant is memory only.
            approval = "process-grant";
          } else if (verdict.effect === "ask") {
            const approver = options.approve;
            const resolverKind = MODES[options.mode].resolver;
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
          yield { type: "tool-start", call, summary, actionKind, mutable };
          toolContext.signal?.throwIfAborted();
          options.beforeTool?.(call, toolHasEffects(tool.capabilities));
          startedAt = Date.now();
          result = await executeTool(tool, input, toolContext, approvedPreview);
        }
      }

      const durationMs = Date.now() - startedAt;
      messages.push({
        role: "tool",
        toolCallId: call.id,
        content: result.content,
        ...(result.images !== undefined && result.images.length > 0 ? { images: result.images } : {}),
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
        ...(approval === undefined ? {} : { approval }),
      };
    }
  }

  options.signal?.throwIfAborted();
  yield { type: "max-turns", turns: maxTurns };
}
