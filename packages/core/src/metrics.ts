import type { AgentEvent } from "./agent.js";
import type { ApprovalOutcome, AskVerdict } from "./permission/ask.js";
import type { ActionKind } from "./permission/action.js";
import {
  inputTokenCount,
  totalTokenCount,
  type ProviderCost,
  type TokenUsage,
} from "./provider/types.js";
/** Version of the machine-readable run ledger and summary. */
export const RUN_METRICS_SCHEMA_VERSION = 1 as const;

export type RunMetricsStatus = "completed" | "failed" | "stopped" | "limit-reached";
export type RunMetricsToolStatus = "ok" | "error" | "denied";
export type RunMetricsApproval =
  | "not-required"
  | "allow"
  | "allow-session"
  | "deny"
  | "grant";

export type RunMetricsTokens = {
  /** Uncached prompt input. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** Already included in `outputTokens`; never add this again. */
  reasoningTokens: number;
  /** input + cacheRead + cacheWrite. */
  promptTokens: number;
  /** promptTokens + outputTokens. */
  totalTokens: number;
};

export type RunMetricsRequest = {
  at: string;
  turn: number;
  attempt: number;
  finishReason: string | null;
  durationMs: number;
  ttftMs: number | null;
  usage: TokenUsage;
  tokens: RunMetricsTokens;
  /** Provider-reported cost, absent when the body did not carry one. */
  cost?: ProviderCost;
};

export type RunMetricsTool = {
  at: string;
  callId: string;
  name: string;
  actionKind: ActionKind | null;
  mutable: boolean;
  durationMs: number;
  approvalWaitMs: number;
  status: RunMetricsToolStatus;
  approval: RunMetricsApproval;
  outputChars: number;
};

export type RunMetricsCompaction = {
  at: string;
  action: "prune" | "summarize" | "truncate";
  /** Ordered step kinds committed by this compaction pass, when reported by the run. */
  actions?: ("prune" | "summarize" | "truncate")[];
  before: number;
  after: number;
  saved: number;
  /** Summarizer model ID when a summarizer call ran. */
  model?: string;
  /** Summarizer usage, when the compaction ran one. */
  usage?: TokenUsage;
  tokens?: RunMetricsTokens;
  /** Summarizer cost, only when a single call reported one. */
  cost?: ProviderCost;
};

/** One Auto-mode reviewer call. `decision` is the raw verdict, before `ask`→deny. */
export type RunMetricsReview = {
  at: string;
  callId: string;
  name: string;
  model: string;
  decision: AskVerdict;
  durationMs: number;
  usage?: TokenUsage;
  tokens?: RunMetricsTokens;
  /** Provider-reported cost, absent when the body did not carry one. */
  cost?: ProviderCost;
};

export type RunMetricsReviewer = {
  calls: number;
  allow: number;
  deny: number;
  ask: number;
  /** Calls whose provider reported usage; `tokens` only sums those. */
  usageCalls: number;
  durationMs: number;
  tokens: RunMetricsTokens;
};

export type RunMetricsToolBreakdown = {
  name: string;
  calls: number;
  errors: number;
  denied: number;
  durationMs: number;
};

export type RunMetricsTiming = {
  /** Sum of measured first-token latencies. */
  ttftMs: number;
  /** Number of requests that reported a first token. */
  ttftSamples: number;
  /** Main-request wall times plus reviewer call wall times. */
  modelMs: number;
  /** Sum of executed tool wall times; denied calls are excluded. */
  toolMs: number;
  /** Sum of time spent waiting for a human or reviewer decision. */
  approvalWaitMs: number;
  /** Subset of `modelMs` and `approvalWaitMs` spent inside reviewer calls. */
  reviewerMs: number;
  /** Run wall clock; includes scheduler, approval, and retry waits. */
  wallMs: number;
  /** outputTokens / modelMs. Null when no model time was measured. */
  outputTokensPerSecond: number | null;
};

export type RunMetricsSummary = {
  schemaVersion: typeof RUN_METRICS_SCHEMA_VERSION;
  type: "run.finished";
  runId: string;
  sessionId: string | null;
  at: string;
  startedAt: string;
  status: RunMetricsStatus;
  reason: string | null;
  exitCode: number;
  model: string;
  protocol: string | null;
  mode: string;
  cooperVersion: string | null;
  workspace: string | null;
  contextWindow: number | null;
  resumed: boolean;
  turns: number;
  modelAttempts: number;
  requests: number;
  retries: number;
  toolCalls: number;
  toolErrors: number;
  toolDenied: number;
  approvals: number;
  compactions: number;
  reviewer: RunMetricsReviewer;
  tokens: RunMetricsTokens;
  cacheHitRate: number | null;
  timing: RunMetricsTiming;
  toolBreakdown: RunMetricsToolBreakdown[];
  requestDetails: RunMetricsRequest[];
  toolDetails: RunMetricsTool[];
  compactionDetails: RunMetricsCompaction[];
  reviewDetails: RunMetricsReview[];
};

type RunMetricsBase = {
  schemaVersion: typeof RUN_METRICS_SCHEMA_VERSION;
  runId: string;
  at: string;
};

export type RunStartedRecord = RunMetricsBase & {
  type: "run.started";
  sessionId: string | null;
  model: string;
  protocol: string | null;
  mode: string;
  cooperVersion: string | null;
  workspace: string | null;
  contextWindow: number | null;
  resumed: boolean;
};

export type TurnStartedRecord = RunMetricsBase & {
  type: "turn.started";
  turn: number;
};

export type RequestStartedRecord = RunMetricsBase & {
  type: "request.started";
  turn: number;
  attempt: number;
  estimatedInputTokens: number;
};

export type RequestRetryRecord = RunMetricsBase & {
  type: "request.retry";
  attempt: number;
  maxAttempts: number;
  delayMs: number;
};

export type RequestCompletedRecord = RunMetricsBase & {
  type: "request.completed";
  turn: number;
  attempt: number;
  finishReason: string | null;
  durationMs: number;
  ttftMs: number | null;
  usage: TokenUsage;
  tokens: RunMetricsTokens;
  cost?: ProviderCost;
};

export type ToolStartedRecord = RunMetricsBase & {
  type: "tool.started";
  callId: string;
  name: string;
  actionKind: ActionKind | null;
  mutable: boolean;
};

export type ApprovalCompletedRecord = RunMetricsBase & {
  type: "approval.completed";
  callId: string;
  name: string;
  outcome: ApprovalOutcome;
  reviewReason: string | null;
};

export type ReviewerCompletedRecord = RunMetricsBase & {
  type: "reviewer.completed";
  callId: string;
  name: string;
  model: string;
  decision: AskVerdict;
  durationMs: number;
  usage?: TokenUsage;
  tokens?: RunMetricsTokens;
  cost?: ProviderCost;
};

export type ToolCompletedRecord = RunMetricsBase & {
  type: "tool.completed";
  callId: string;
  name: string;
  actionKind: ActionKind | null;
  mutable: boolean;
  durationMs: number;
  approvalWaitMs: number;
  status: RunMetricsToolStatus;
  approval: RunMetricsApproval;
  outputChars: number;
};

export type ContextCompactedRecord = RunMetricsBase & {
  type: "context.compacted";
  action: "prune" | "summarize" | "truncate";
  actions?: ("prune" | "summarize" | "truncate")[];
  before: number;
  after: number;
  saved: number;
  model?: string;
  usage?: TokenUsage;
  tokens?: RunMetricsTokens;
  cost?: ProviderCost;
};

export type RunMetricsRecord =
  | RunStartedRecord
  | TurnStartedRecord
  | RequestStartedRecord
  | RequestRetryRecord
  | RequestCompletedRecord
  | ToolStartedRecord
  | ApprovalCompletedRecord
  | ReviewerCompletedRecord
  | ToolCompletedRecord
  | ContextCompactedRecord
  | RunMetricsSummary;

export type RunMetricsCollectorOptions = {
  runId: string;
  sessionId?: string | null;
  model: string;
  protocol?: string | null;
  mode: string;
  cooperVersion?: string | null;
  workspace?: string | null;
  contextWindow?: number | null;
  resumed?: boolean;
  startedAt?: Date;
  /** Injectable clock, in milliseconds. */
  now?: () => number;
};

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function zeroTokens(): RunMetricsTokens {
  return {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    promptTokens: 0,
    totalTokens: 0,
  };
}

function tokenCounts(usage: TokenUsage | undefined): RunMetricsTokens {
  return {
    inputTokens: finite(usage?.inputTokens),
    cacheReadTokens: finite(usage?.cacheReadTokens),
    cacheWriteTokens: finite(usage?.cacheWriteTokens),
    outputTokens: finite(usage?.outputTokens),
    reasoningTokens: finite(usage?.reasoningTokens),
    promptTokens: inputTokenCount(usage),
    totalTokens: totalTokenCount(usage),
  };
}

function addTokens(target: RunMetricsTokens, add: RunMetricsTokens): void {
  target.inputTokens += add.inputTokens;
  target.cacheReadTokens += add.cacheReadTokens;
  target.cacheWriteTokens += add.cacheWriteTokens;
  target.outputTokens += add.outputTokens;
  target.reasoningTokens += add.reasoningTokens;
  target.promptTokens += add.promptTokens;
  target.totalTokens += add.totalTokens;
}

function approvalOf(
  event: Extract<AgentEvent, { type: "tool-end" }>,
  outcomes: Map<string, ApprovalOutcome>,
): RunMetricsApproval {
  if (event.approval === "process-grant") return "grant";
  if (event.approval === "user-denied") return "deny";
  const outcome = outcomes.get(event.call.id);
  if (outcome !== undefined) return outcome;
  return event.denied ? "deny" : "not-required";
}

/**
 * Folds one agent run into an append-only ledger and a final summary.
 * It is pure: callers own timestamps, files, stdout, and stderr.
 */
export class RunMetricsCollector {
  private readonly startedAtMs: number;
  private readonly now: () => number;
  private readonly options: RunMetricsCollectorOptions;
  private readonly tokens = zeroTokens();
  private readonly requests: RunMetricsRequest[] = [];
  private readonly tools: RunMetricsTool[] = [];
  private readonly compactions: RunMetricsCompaction[] = [];
  private readonly reviews: RunMetricsReview[] = [];
  private readonly approvalOutcomes = new Map<string, ApprovalOutcome>();
  private readonly toolAggregates = new Map<string, RunMetricsToolBreakdown>();
  private readonly reviewerTokens = zeroTokens();
  private turns = 0;
  private modelAttempts = 0;
  private requestCount = 0;
  private toolCallCount = 0;
  private toolErrors = 0;
  private toolDenied = 0;
  private approvalCount = 0;
  private compactionCount = 0;
  private reviewerCalls = 0;
  private reviewerAllow = 0;
  private reviewerDeny = 0;
  private reviewerAsk = 0;
  private reviewerUsageCalls = 0;
  private ttftMs = 0;
  private ttftSamples = 0;
  private modelMs = 0;
  private toolMs = 0;
  private approvalWaitMs = 0;
  private reviewerMs = 0;
  private endedAtMs: number | null = null;
  private status: RunMetricsStatus = "completed";
  private reason: string | null = null;
  private exitCode = 0;

  readonly started: RunStartedRecord;
  readonly startedAt: string;

  constructor(options: RunMetricsCollectorOptions) {
    this.now = options.now ?? Date.now;
    this.startedAtMs = options.startedAt?.getTime() ?? this.now();
    this.options = {
      ...options,
      runId: options.runId,
      model: options.model,
      mode: options.mode,
    };
    this.startedAt = new Date(this.startedAtMs).toISOString();
    this.started = {
      schemaVersion: RUN_METRICS_SCHEMA_VERSION,
      type: "run.started",
      runId: options.runId,
      at: this.startedAt,
      sessionId: options.sessionId ?? null,
      model: options.model,
      protocol: options.protocol ?? null,
      mode: options.mode,
      cooperVersion: options.cooperVersion ?? null,
      workspace: options.workspace ?? null,
      contextWindow: options.contextWindow ?? null,
      resumed: options.resumed ?? false,
    };
  }

  private at(): string {
    return new Date(this.now()).toISOString();
  }

  private base() {
    return {
      schemaVersion: RUN_METRICS_SCHEMA_VERSION,
      runId: this.options.runId,
      at: this.at(),
    };
  }

  /** Records one agent event and returns the ledger record it produced. */
  record(event: AgentEvent): RunMetricsRecord | null {
    switch (event.type) {
      case "turn-start":
        this.turns = event.turn;
        return { ...this.base(), type: "turn.started", turn: event.turn };

      case "model-attempt":
        this.modelAttempts += 1;
        return {
          ...this.base(),
          type: "request.started",
          turn: event.turn,
          attempt: event.attempt,
          estimatedInputTokens: event.estimatedInputTokens,
        };

      case "retry-wait":
        return {
          ...this.base(),
          type: "request.retry",
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          delayMs: event.delayMs,
        };

      case "assistant-done": {
        this.requestCount += 1;
        const tokens = tokenCounts(event.usage);
        addTokens(this.tokens, tokens);
        const ttft = typeof event.ttftMs === "number" && Number.isFinite(event.ttftMs)
          ? Math.max(0, event.ttftMs)
          : null;
        if (ttft !== null) {
          this.ttftMs += ttft;
          this.ttftSamples += 1;
        }
        const durationMs = typeof event.durationMs === "number" && Number.isFinite(event.durationMs)
          ? Math.max(0, event.durationMs)
          : 0;
        this.modelMs += durationMs;
        const request: RunMetricsRequest = {
          at: this.at(),
          turn: this.turns,
          attempt: event.attempt ?? 1,
          finishReason: event.finishReason ?? null,
          durationMs,
          ttftMs: ttft,
          usage: {
            ...(event.usage?.inputTokens === undefined ? {} : { inputTokens: event.usage.inputTokens }),
            ...(event.usage?.cacheReadTokens === undefined ? {} : { cacheReadTokens: event.usage.cacheReadTokens }),
            ...(event.usage?.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: event.usage.cacheWriteTokens }),
            ...(event.usage?.outputTokens === undefined ? {} : { outputTokens: event.usage.outputTokens }),
            ...(event.usage?.reasoningTokens === undefined ? {} : { reasoningTokens: event.usage.reasoningTokens }),
            ...(event.usage?.totalTokens === undefined ? {} : { totalTokens: event.usage.totalTokens }),
          },
          tokens,
          ...(event.cost === undefined ? {} : { cost: event.cost }),
        };
        this.requests.push(request);
        return {
          ...this.base(),
          type: "request.completed",
          turn: request.turn,
          attempt: request.attempt,
          finishReason: request.finishReason,
          durationMs: request.durationMs,
          ttftMs: request.ttftMs,
          usage: request.usage,
          tokens: request.tokens,
          ...(event.cost === undefined ? {} : { cost: event.cost }),
        };
      }

      case "tool-start":
        return {
          ...this.base(),
          type: "tool.started",
          callId: event.call.id,
          name: event.call.name,
          actionKind: event.actionKind ?? null,
          mutable: event.mutable ?? false,
        };

      case "tool-approval":
        this.approvalCount += 1;
        this.approvalOutcomes.set(event.call.id, event.outcome);
        return {
          ...this.base(),
          type: "approval.completed",
          callId: event.call.id,
          name: event.call.name,
          outcome: event.outcome,
          reviewReason: event.review?.reason ?? null,
        };

      case "review-completed": {
        const call = event.review.call;
        if (call === undefined) return null;
        this.reviewerCalls += 1;
        if (event.review.decision === "allow") this.reviewerAllow += 1;
        else if (event.review.decision === "deny") this.reviewerDeny += 1;
        else this.reviewerAsk += 1;
        const durationMs = Number.isFinite(call.durationMs) ? Math.max(0, call.durationMs) : 0;
        this.reviewerMs += durationMs;
        // Reviewer calls are model calls too: they belong in the model-time
        // denominator even though they are not main-loop `requests`.
        this.modelMs += durationMs;
        const tokens = call.usage === undefined ? undefined : tokenCounts(call.usage);
        if (tokens !== undefined) {
          this.reviewerUsageCalls += 1;
          addTokens(this.reviewerTokens, tokens);
          addTokens(this.tokens, tokens);
        }
        const review: RunMetricsReview = {
          at: this.at(),
          callId: event.call.id,
          name: event.toolName,
          model: call.model,
          decision: event.review.decision,
          durationMs,
          ...(call.usage === undefined ? {} : { usage: call.usage }),
          ...(tokens === undefined ? {} : { tokens }),
          ...(call.cost === undefined ? {} : { cost: call.cost }),
        };
        this.reviews.push(review);
        return { ...this.base(), type: "reviewer.completed", ...review };
      }

      case "tool-end": {
        this.toolCallCount += 1;
        const status: RunMetricsToolStatus = event.denied
          ? "denied"
          : event.isError ? "error" : "ok";
        if (event.isError && !event.denied) this.toolErrors += 1;
        if (event.denied) this.toolDenied += 1;
        const approval = approvalOf(event, this.approvalOutcomes);
        const wait = typeof event.approvalWaitMs === "number" && Number.isFinite(event.approvalWaitMs)
          ? Math.max(0, event.approvalWaitMs)
          : 0;
        this.approvalWaitMs += wait;
        if (!event.denied) {
          const duration = Number.isFinite(event.durationMs) ? Math.max(0, event.durationMs) : 0;
          this.toolMs += duration;
        }
        const tool: RunMetricsTool = {
          at: this.at(),
          callId: event.call.id,
          name: event.call.name,
          actionKind: event.actionKind ?? null,
          mutable: event.mutable ?? false,
          durationMs: Number.isFinite(event.durationMs) ? Math.max(0, event.durationMs) : 0,
          approvalWaitMs: wait,
          status,
          approval,
          outputChars: event.result.content.length,
        };
        this.tools.push(tool);
        const aggregate = this.toolAggregates.get(tool.name) ?? {
          name: tool.name,
          calls: 0,
          errors: 0,
          denied: 0,
          durationMs: 0,
        };
        aggregate.calls += 1;
        if (tool.status === "error") aggregate.errors += 1;
        if (tool.status === "denied") aggregate.denied += 1;
        aggregate.durationMs += tool.durationMs;
        this.toolAggregates.set(tool.name, aggregate);
        return {
          ...this.base(),
          type: "tool.completed",
          callId: tool.callId,
          name: tool.name,
          actionKind: tool.actionKind,
          mutable: tool.mutable,
          durationMs: tool.durationMs,
          approvalWaitMs: tool.approvalWaitMs,
          status: tool.status,
          approval: tool.approval,
          outputChars: tool.outputChars,
        };
      }

      case "context-compacted": {
        this.compactionCount += 1;
        const before = Number.isFinite(event.before) ? Math.max(0, event.before) : 0;
        const after = Number.isFinite(event.after) ? Math.max(0, event.after) : 0;
        const summaryTokens = event.usage === undefined ? undefined : tokenCounts(event.usage);
        if (summaryTokens !== undefined) addTokens(this.tokens, summaryTokens);
        const compacted: RunMetricsCompaction = {
          at: this.at(),
          action: event.action,
          ...(event.actions === undefined ? {} : { actions: event.actions.map((step) => step.action) }),
          before,
          after,
          saved: Math.max(0, before - after),
          ...(event.model === undefined ? {} : { model: event.model }),
          ...(event.usage === undefined ? {} : { usage: event.usage }),
          ...(summaryTokens === undefined ? {} : { tokens: summaryTokens }),
          ...(event.cost === undefined ? {} : { cost: event.cost }),
        };
        this.compactions.push(compacted);
        return { ...this.base(), type: "context.compacted", ...compacted };
      }

      default:
        return null;
    }
  }

  finish(
    status: RunMetricsStatus,
    reason: string | null = null,
    exitCode = 0,
    now: number = this.now(),
  ): RunMetricsSummary {
    this.status = status;
    this.reason = reason;
    this.exitCode = exitCode;
    this.endedAtMs ??= now;
    return this.summary();
  }

  summary(): RunMetricsSummary {
    const endedAtMs = this.endedAtMs ?? this.now();
    const prompt = this.tokens.promptTokens;
    const cacheHitRate = prompt > 0 ? Math.min(1, this.tokens.cacheReadTokens / prompt) : null;
    const wallMs = Math.max(0, endedAtMs - this.startedAtMs);
    return {
      schemaVersion: RUN_METRICS_SCHEMA_VERSION,
      type: "run.finished",
      runId: this.options.runId,
      sessionId: this.options.sessionId ?? null,
      at: new Date(endedAtMs).toISOString(),
      startedAt: this.startedAt,
      status: this.status,
      reason: this.reason,
      exitCode: this.exitCode,
      model: this.options.model,
      protocol: this.options.protocol ?? null,
      mode: this.options.mode,
      cooperVersion: this.options.cooperVersion ?? null,
      workspace: this.options.workspace ?? null,
      contextWindow: this.options.contextWindow ?? null,
      resumed: this.options.resumed ?? false,
      turns: this.turns,
      modelAttempts: this.modelAttempts,
      requests: this.requestCount,
      retries: Math.max(0, this.modelAttempts - this.requestCount),
      toolCalls: this.toolCallCount,
      toolErrors: this.toolErrors,
      toolDenied: this.toolDenied,
      approvals: this.approvalCount,
      compactions: this.compactionCount,
      reviewer: {
        calls: this.reviewerCalls,
        allow: this.reviewerAllow,
        deny: this.reviewerDeny,
        ask: this.reviewerAsk,
        usageCalls: this.reviewerUsageCalls,
        durationMs: this.reviewerMs,
        tokens: { ...this.reviewerTokens },
      },
      tokens: { ...this.tokens },
      cacheHitRate,
      timing: {
        ttftMs: this.ttftMs,
        ttftSamples: this.ttftSamples,
        modelMs: this.modelMs,
        toolMs: this.toolMs,
        approvalWaitMs: this.approvalWaitMs,
        reviewerMs: this.reviewerMs,
        wallMs,
        outputTokensPerSecond:
          this.modelMs > 0 ? this.tokens.outputTokens / (this.modelMs / 1_000) : null,
      },
      toolBreakdown: [...this.toolAggregates.values()]
        .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
      requestDetails: [...this.requests],
      toolDetails: [...this.tools],
      compactionDetails: [...this.compactions],
      reviewDetails: [...this.reviews],
    };
  }
}
