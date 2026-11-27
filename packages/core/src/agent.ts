import { setTimeout as wait } from "node:timers/promises";
import type { Message, ProviderData, ToolCall } from "./types.js";
import type { Provider, TokenUsage } from "./provider/types.js";
import type { Continuation } from "./provider/continuation.js";
import { providerRetryDelay } from "./provider/retry.js";
import path from "node:path";
import { reviewShellCommand } from "./shell-review.js";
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
  toToolSpec,
  type Tool,
  type ToolContext,
  type ToolPreview,
  type ToolResult,
} from "./tools/tool.js";
import {
  needsApproval,
  supportsProcessGrant,
  type ApprovalOutcome,
  type PermissionPolicy,
  type PermissionPreset,
  type ToolCapability,
} from "./permissions.js";
import { isReadOnlyAction, resolveAction, type Action } from "./permission/action.js";
import { makeRoots, type CanonicalRoots } from "./permission/contain.js";
import { decide, type Decision } from "./permission/decide.js";
import { PRESETS, type Preset } from "./permission/preset.js";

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
  allowProcessGrant?: boolean;
  reviewReason?: string;
};

export type AgentEvent =
  | { type: "turn-start"; turn: number }
  | { type: "retry-wait"; attempt: number; maxAttempts: number; delayMs: number }
  | { type: "text-delta"; delta: string }
  /** Ephemeral reasoning summary. Never added to `messages`. */
  | { type: "reasoning-delta"; delta: string }
  | {
      type: "assistant-done";
      content: string;
      toolCalls: ToolCall[];
      usage?: TokenUsage;
      /** Protocol state that must be replayed to the same provider. */
      continuation?: Continuation;
      /** Legacy continuation data from older adapters/sessions. */
      providerData?: ProviderData;
    }
  | { type: "tool-start"; call: ToolCall; summary: string }
  | { type: "tool-approval"; call: ToolCall; summary: string; outcome: ApprovalOutcome }
  | {
      type: "tool-end";
      call: ToolCall;
      summary: string;
      result: ToolResult;
      isError: boolean;
      denied: boolean;
      durationMs: number;
      approval?: "user-denied" | "process-grant";
      requiresReview?: boolean;
    }
  | {
      type: "context-compacted";
      action: ContextAction["action"];
      /** Estimated tokens in the conversation before and after compaction. */
      before: number;
      after: number;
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
  permissions: PermissionPolicy;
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

function policyDeniedMessage(policy: PermissionPolicy): string {
  if (policy.preset === "plan") {
    return (
      "Permission denied: plan mode is read-only, so tools that change the " +
      `workspace, execute commands, or make web requests are not allowed. ${NO_RETRY}`
    );
  }
  return NO_APPROVER_MESSAGE;
}

/** Temporary bridge from the old preset enum to the new preset table. */
function actionPreset(preset: PermissionPreset): Preset {
  if (preset === "plan") return PRESETS.plan;
  if (preset === "auto") return PRESETS.acceptEdits;
  return PRESETS.manual;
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
): Promise<{ outcome: ApprovalOutcome; preview?: ToolPreview } | { error: string; denied?: boolean }> {
  let previewChanged = false;
  for (;;) {
    let preview: ToolPreview | undefined;
    try {
      preview = await tool.preview?.(request.input, context);
    } catch {
      // The surface can still show the action summary if no preview is available.
    }
    context.signal?.throwIfAborted();
    if (preview?.kind === "invalid") return { error: preview.reason };

    let outcome: ApprovalOutcome;
    try {
      outcome = await approve({ ...request, preview, previewChanged });
    } catch {
      return { error: "The approval request could not be completed.", denied: true };
    }
    if (outcome !== "allow" && outcome !== "allow-session") return { outcome: "deny" };
    if (outcome === "allow-session" &&
        (request.allowProcessGrant === false || !supportsProcessGrant(tool.capabilities))) {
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

async function ordinaryWorkspaceEdit(request: ApprovalRequest, root: string): Promise<boolean> {
  if (request.preview?.kind !== "diff") return false;
  const protectedPath = (file: string) => /(?:^|[/\\])(?:\.git|\.cooper|\.ssh|\.env(?:\.[^/\\]*)?|agents\.md|cooper\.md)(?:$|[/\\])/i.test(file);
  const realRoot = await resolveSandboxProjectRoot(root);
  const absolute = await resolveInRoot(realRoot, request.preview.path);
  return !protectedPath(request.preview.path) && !protectedPath(path.relative(realRoot, absolute));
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
    requireShellSandbox: Boolean(options.permissions.sandboxPlatform) || options.permissions.preset === "auto",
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

    for (;;) {
      options.signal?.throwIfAborted();
      attempt += 1;
      content = "";
      toolCalls = [];
      usage = undefined;
      continuation = undefined;
      providerData = undefined;
      emittedText = false;

      const wireEstimate = options.useProviderEstimate
        ? provider.estimateInputTokens?.({ model, messages, tools: specs }) : undefined;
      const estimated = wireEstimate === undefined
        ? estimateContextTokens(messages, specs, calibration) : applyCalibration(wireEstimate, calibration);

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
            content += event.delta;
            yield { type: "text-delta", delta: event.delta };
          } else if (event.type === "reasoning") {
            emittedText = true;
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
            continuation = event.message.continuation;
            providerData = event.message.providerData;
            if (event.usage?.inputTokens) {
              calibration = updateCalibration(
                calibration,
                event.usage.inputTokens,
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
    yield {
      type: "assistant-done",
      content,
      toolCalls,
      usage,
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

      if (!tool || invalid) {
        result = {
          content: `Error: ${invalid?.message ?? "Unknown tool"}`,
          isError: true,
        };
      } else {
        let action: Action | undefined;
        if (tool.actionOf && roots) {
          try {
            action = await resolveAction(tool.actionOf(input), roots);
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
          const verdict = decide(action, actionPreset(options.permissions.preset), []);
          if (options.recoveryReadOnly && !isReadOnlyAction(action.kind)) {
            denied = true;
            result = { content: "This continuation is a read-only recovery check. Report what you can verify and ask the user how to proceed.", isError: true };
          } else if (verdict.effect === "deny") {
            denied = true;
            result = { content: actionDeniedMessage(verdict), isError: true };
          } else if (verdict.effect === "ask") {
            const approver = options.approve;
            if (approver) {
              const response = await requestToolApproval(
                (request) => approver(request),
                tool,
                {
                  call, toolName: tool.name, summary, input, capabilities: tool.capabilities,
                  allowProcessGrant: false,
                },
                toolContext,
              );
              if (options.beforeTool) toolContext.signal?.throwIfAborted();
              if ("error" in response) {
                denied = response.denied === true;
                result = { content: `Error: ${response.error}`, isError: true };
              } else {
                approvedPreview = response.preview;
                if (response.outcome !== "allow") {
                  denied = true;
                  approval = "user-denied";
                  result = { content: USER_DENIED_MESSAGE, isError: true };
                }
                yield { type: "tool-approval", call, summary, outcome: response.outcome };
              }
            } else {
              denied = true;
              result = { content: NO_APPROVER_MESSAGE, isError: true };
            }
          }
        } else if (result === undefined) {
          // Legacy path until every tool describes its action (T5).
          const decision = options.permissions.decide(tool);
          const needsDecision = decision === "prompt" || decision === "review-shell" || decision === "check-edit";

          if (options.recoveryReadOnly && needsApproval(tool.capabilities)) {
            denied = true;
            result = { content: "This continuation is a read-only recovery check. Report what you can verify and ask the user how to proceed.", isError: true };
          } else if (decision === "deny") {
            denied = true;
            result = {
              content: policyDeniedMessage(options.permissions),
              isError: true,
            };
          } else if (tool.name === "shell" && toolContext.requireShellSandbox && !toolContext.shellSandbox) {
            denied = true;
            result = { content: "The shell sandbox is unavailable. No command was started.", isError: true };
          } else if (needsDecision && (decision !== "prompt" || options.approve)) {
            let denialReason: string | undefined;
            const decideCall = async (request: ApprovalRequest): Promise<ApprovalOutcome> => {
              const platform = options.permissions.sandboxPlatform;
              if (decision === "check-edit" && platform && await ordinaryWorkspaceEdit(request, toolContext.root)) return "allow";
              if (decision === "review-shell" && platform) {
                const verdict = await reviewShellCommand(provider, model, request, messages, {
                  workspace: toolContext.root,
                  network: toolContext.shellNetwork === true,
                }, toolContext.signal);
                if (verdict.decision === "allow") return "allow";
                denialReason = verdict.reason;
                if (verdict.decision === "deny") return "deny";
                request = { ...request, reviewReason: verdict.reason };
              }
              if (options.approve) {
                denialReason = undefined;
                return options.approve(request);
              }
              denialReason ??= "This action requires interactive approval.";
              return "deny";
            };
            const response = await requestToolApproval(decideCall, tool, {
              call, toolName: tool.name, summary, input, capabilities: tool.capabilities,
              allowProcessGrant: options.permissions.preset === "ask",
            }, toolContext);
            if (options.beforeTool) toolContext.signal?.throwIfAborted();
            if ("error" in response) {
              denied = response.denied === true;
              result = { content: `Error: ${response.error}`, isError: true };
            } else {
              const { outcome } = response;
              approvedPreview = response.preview;
              if (outcome === "deny") {
                denied = true;
                approval = denialReason === undefined ? "user-denied" : undefined;
                result = { content: denialReason === undefined ? USER_DENIED_MESSAGE :
                  `Permission denied. ${denialReason} ${NO_RETRY}`, isError: true };
              } else if (outcome === "allow-session") {
                options.permissions.grantSession(tool.name);
              }
              yield { type: "tool-approval", call, summary, outcome };
            }
          } else if (decision === "prompt") {
            denied = true;
            result = { content: NO_APPROVER_MESSAGE, isError: true };
          } else if (
            options.permissions.preset === "ask" && needsApproval(tool.capabilities) &&
            options.permissions.isSessionAllowed(tool.name)
          ) {
            approval = "process-grant";
          }
        }

        if (result === undefined) {
          const sandboxWrite = options.permissions.sandboxPlatform !== undefined &&
            (action ? action.kind === "fs.write" : tool.name === "write" || tool.name === "edit");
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
          yield { type: "tool-start", call, summary };
          toolContext.signal?.throwIfAborted();
          options.beforeTool?.(call, needsApproval(tool.capabilities));
          startedAt = Date.now();
          executedWithEffects = needsApproval(tool.capabilities);
          result = await executeTool(tool, input, toolContext, approvedPreview);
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
        ...(executedWithEffects && toolContext.signal?.aborted && result.isError ? { requiresReview: true } : {}),
        ...(approval === undefined ? {} : { approval }),
      };
    }
  }

  options.signal?.throwIfAborted();
  yield { type: "max-turns", turns: maxTurns };
}
