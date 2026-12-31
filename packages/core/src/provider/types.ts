import type { Message, ProviderData, ToolCall, ToolSpec } from "../types.js";
import type { Continuation } from "./continuation.js";
import type { ReasoningEffort } from "../model-selection.js";

export type ModelRequestOptions = {
  model: string;
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens?: number;
};

export type AssistantMessage = {
  content: string;
  toolCalls: ToolCall[];
  /** Protocol state that must be replayed to the same provider. */
  continuation?: Continuation;
  /** Legacy continuation data read from older sessions. */
  providerData?: ProviderData;
};

export type ChatRequestPurpose = "summary" | "review" | "title";

export type ChatRequest = {
  model: string;
  messages: Message[];
  tools: ToolSpec[];
  signal?: AbortSignal;
  /**
   * Marks a non-conversation auxiliary call. When set, adapters ignore the
   * provider's constructor `modelOptions` (and `showReasoning` summaries) and
   * use the request's explicit `reasoningEffort` and `maxOutputTokens` instead.
   * Omitted for main conversation turns so their wire requests stay unchanged.
   */
  purpose?: ChatRequestPurpose;
  /** Explicit per-request reasoning effort (used when `purpose` is set). */
  reasoningEffort?: ReasoningEffort;
  /** Explicit per-request output token budget (used when `purpose` is set). */
  maxOutputTokens?: number;
};

export function modelOptionsForRequest(request: ChatRequest, options?: ModelRequestOptions): ModelRequestOptions | undefined {
  if (request.purpose !== undefined) {
    if (request.reasoningEffort === undefined && request.maxOutputTokens === undefined) return undefined;
    return {
      model: request.model,
      ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
      ...(request.maxOutputTokens === undefined ? {} : { maxOutputTokens: request.maxOutputTokens }),
    };
  }
  return options?.model === request.model ? options : undefined;
}

/**
 * Token accounting for one model call.
 *
 * The input buckets are DISJOINT: `inputTokens` is uncached input only;
 * `cacheReadTokens` and `cacheWriteTokens` are reported separately. Billed
 * prompt input is the sum of the three. `reasoningTokens` is part of
 * `outputTokens` and must not be added again. Use {@link inputTokenCount} and
 * {@link totalTokenCount} instead of guessing the aggregate.
 */
export type TokenUsage = {
  /** Uncached prompt input. */
  inputTokens?: number;
  /** Prompt tokens served from a provider cache. */
  cacheReadTokens?: number;
  /** Prompt tokens written to a provider cache. */
  cacheWriteTokens?: number;
  outputTokens?: number;
  /** Output tokens spent on reasoning, when the provider breaks them out. */
  reasoningTokens?: number;
  /** Provider-reported aggregate, when available; informational only. */
  totalTokens?: number;
};

/** Billed prompt input: uncached input plus cache reads and writes. */
export function inputTokenCount(usage: TokenUsage | undefined): number {
  if (usage === undefined) return 0;
  return (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}

/** Prompt plus output. Reasoning is already part of output. */
export function totalTokenCount(usage: TokenUsage | undefined): number {
  return inputTokenCount(usage) + (usage?.outputTokens ?? 0);
}

/**
 * A cost amount exactly as the provider reported it. Cooper never converts,
 * interprets, or sums these across units; `unit` stays null when the payload
 * does not declare one.
 */
export type ProviderCost = {
  amount: number;
  /** Provider-declared unit (e.g. "credits"); null when undeclared. */
  unit: string | null;
  /** Where the value came from, e.g. "usage.cost". */
  source: string;
};

export type ProviderEvent =
  | { type: "text"; delta: string }
  /** Display-only reasoning text. The adapter handles protocol continuation data. */
  | { type: "reasoning"; delta: string }
  | {
      type: "done";
      message: AssistantMessage;
      finishReason: string | null;
      /** Present when the endpoint reports usage; used to calibrate estimates. */
      usage?: TokenUsage;
      /** Present when the response body itself reports a cost. */
      cost?: ProviderCost;
    };

/**
 * Minimal streaming chat interface. Every provider (OpenAI-compatible,
 * Anthropic, later local models) normalizes into these events so the agent
 * loop never depends on a vendor SDK.
 */
export interface Provider {
  stream(request: ChatRequest): AsyncIterable<ProviderEvent>;
  /** Number of leading history messages to keep verbatim during a tool round. */
  protectedToolHistoryLength?(request: ChatRequest): number;
  /** Estimates serialized input, including only continuation eligible for replay. */
  estimateInputTokens?(request: ChatRequest): number;
}
