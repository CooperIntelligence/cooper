import type { Message, ToolSpec } from "../types.js";
import { invalidatePrefixContinuations } from "../provider/continuation.js";
import type { Provider, ProviderCost, TokenUsage } from "../provider/types.js";
import type { ReasoningEffort } from "../model-selection.js";
import { latestRuntimeNotice } from "../runtime-notice.js";
import {
  INITIAL_CALIBRATION,
  applyCalibration,
  estimateConversationTokens,
  estimateMessageTokens,
  type Calibration,
} from "./estimator.js";
import {
  findCompactionCut,
  groupMessages,
  leadingSystemCount,
} from "./groups.js";
import { pruneToolOutputs } from "./prune.js";
import { summarizeMessages } from "./summarize.js";
import { DEFAULT_CONTEXT_WINDOW } from "./window.js";

export type ContextSettings = {
  window: number;
  /** Tokens kept free for the model's reply. */
  reserveOutputTokens?: number;
  /** A request-specific generation cap takes precedence over the heuristic. */
  maxOutputTokens?: number;
  /** Fraction of the usable budget that triggers tool-output pruning. */
  pruneAt?: number;
  /** Fraction that triggers summarization. */
  summarizeAt?: number;
  /** Fraction to compact down to after summarizing (hysteresis). */
  targetAfterSummary?: number;
  /** Fraction that triggers forced truncation. */
  hardLimit?: number;
  keepRecentToolResults?: number;
  /** Cheaper model for summaries; defaults to the main model. */
  summaryModel?: string;
  enabled?: boolean;
};

export type ContextConfig = {
  window: number;
  reserveOutputTokens: number;
  maxOutputTokens?: number;
  pruneAt: number;
  summarizeAt: number;
  targetAfterSummary: number;
  hardLimit: number;
  keepRecentToolResults: number;
  summaryModel: string | undefined;
  enabled: boolean;
};

export function resolveContextConfig(settings: ContextSettings): ContextConfig {
  return {
    window: settings.window,
    // Leave room for a reply that includes a whole file write, not just chat.
    reserveOutputTokens: settings.reserveOutputTokens ?? 16_384,
    ...(settings.maxOutputTokens === undefined ? {} : { maxOutputTokens: settings.maxOutputTokens }),
    pruneAt: settings.pruneAt ?? 0.65,
    summarizeAt: settings.summarizeAt ?? 0.8,
    targetAfterSummary: settings.targetAfterSummary ?? 0.45,
    hardLimit: settings.hardLimit ?? 0.92,
    keepRecentToolResults: settings.keepRecentToolResults ?? 8,
    summaryModel: settings.summaryModel,
    enabled: settings.enabled ?? true,
  };
}

export const DEFAULT_CONTEXT_CONFIG: ContextConfig = resolveContextConfig({
  window: DEFAULT_CONTEXT_WINDOW,
});

export function contextInputBudget(config: ContextConfig): number {
  const heuristic = Math.min(config.reserveOutputTokens, Math.floor(config.window * 0.25));
  return Math.max(1, config.window - Math.max(heuristic, config.maxOutputTokens ?? 0));
}

export function contextInputLimit(config: ContextConfig): number {
  return Math.floor(contextInputBudget(config) * config.hardLimit);
}

export type ContextAction = {
  action: "prune" | "summarize" | "truncate";
  /** Estimated tokens before and after this step. */
  before: number;
  after: number;
  /** Model that produced the summary, when a summarizer call ran. */
  model?: string;
  /** Provider usage for the summarizer request, when one ran. */
  usage?: TokenUsage;
  /** Summarizer cost, only when a single call reported one (never summed). */
  cost?: ProviderCost;
};

/** Target resolved by the host for summary calls; never inherits primary `modelOptions`. */
export type SummaryTarget = {
  provider: Provider;
  model: string;
  /** undefined = summarizer default ("low"); null = omit reasoning_effort / output_config on wire. */
  reasoningEffort?: ReasoningEffort | null;
  maxOutputTokens?: number;
  /** Target model's context window, used to bound chunk sizes. */
  contextWindow?: number;
};

const USAGE_FIELDS = [
  "inputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "outputTokens",
  "reasoningTokens",
  "totalTokens",
] as const;

function addUsage(
  total: TokenUsage | undefined,
  next: TokenUsage | undefined,
): TokenUsage | undefined {
  if (next === undefined) return total;
  const merged: TokenUsage = { ...total };
  for (const field of USAGE_FIELDS) {
    const value = next[field];
    if (value === undefined) continue;
    merged[field] = (merged[field] ?? 0) + value;
  }
  return merged;
}

export type PrepareContextOptions = {
  messages: Message[];
  tools: ToolSpec[];
  provider: Provider;
  model: string;
  config: ContextConfig;
  calibration?: Calibration;
  signal?: AbortSignal;
  /** Ignore the thresholds and compact as much as possible. */
  force?: boolean;
  /**
   * Overrides `window - reserveOutputTokens`. Used after the API rejects a
   * request: the real window is smaller than the one we assumed, so compact
   * to a fraction of what we just tried.
   */
  budgetOverride?: number;
  /** Model transitions budget the target provider's wire representation. */
  useProviderEstimate?: boolean;
  /** A trailing host notice must not displace the last visible group during a switch. */
  preserveLatestVisible?: boolean;
  /** Allow an already checked model transition to send history that still fits. */
  onlyIfOverLimit?: boolean;
  /**
   * Explicit target for summary calls (resolved once by the host at operation start).
   * Pass `null` to skip model summarization and use local truncation only
   * (for example when an explicit task effort is invalid for the target).
   */
  summarizer?: SummaryTarget | null;
};

export function estimateContextTokens(
  messages: Message[],
  tools: ToolSpec[] = [],
  calibration: Calibration = INITIAL_CALIBRATION,
): number {
  return applyCalibration(
    estimateConversationTokens(messages, tools),
    calibration,
  );
}

const SUMMARY_BUDGET_TOKENS = 1200;

/**
 * Keeps `messages` inside the model's window, cheapest mechanism first:
 *
 *   1. prune old tool output (local, free)
 *   2. summarize the older half (one model call)
 *   3. trim oversized pending tool results and drop whole older groups
 *
 * Commit only if the resulting history fits. The caller can then checkpoint
 * the effective history, and an irreducible request never reaches the model.
 */
export async function prepareContext(
  options: PrepareContextOptions,
): Promise<ContextAction[]> {
  const { tools, provider, model, config, force = false } = options;
  if (!config.enabled && !options.useProviderEstimate) return [];
  const messages = options.messages.slice();
  const protectedLength = provider.protectedToolHistoryLength?.({ model, messages, tools }) ?? 0;
  const canEditPrefix = protectedLength === 0;
  const lastVisible = options.preserveLatestVisible
    ? messages.findLast((message) => message.role !== "user" || message.runtime === undefined)
    : undefined;

  // The latest mode notice must survive compaction: the model needs to know
  // whether it is in plan/ask/auto even after its original turn is summarized.
  const retainedRuntimeNotice = latestRuntimeNotice(messages);
  const calibration = options.calibration ?? INITIAL_CALIBRATION;
  const usable = Math.max(
    1,
    options.budgetOverride ?? contextInputBudget(config),
  );
  const estimate = () => {
    const input = options.useProviderEstimate
      ? provider.estimateInputTokens?.({ model, messages, tools }) : undefined;
    return input === undefined ? estimateContextTokens(messages, tools, calibration) : applyCalibration(input, calibration);
  };

  let current = estimate();
  const hardLimit = usable * config.hardLimit;
  if (options.onlyIfOverLimit && current <= hardLimit) return [];
  if (!config.enabled) {
    if (current > hardLimit) {
      throw new Error(`Context exceeds the configured limit (${current} estimated tokens, limit ${Math.floor(hardLimit)}). Context compaction is disabled.`);
    }
    return [];
  }
  const pruneLimit = usable * config.pruneAt;
  const summarizeLimit = usable * config.summarizeAt;
  const target = usable * config.targetAfterSummary;

  const actions: ContextAction[] = [];

  // 1. Prune tool output, escalating to a smaller tail if one pass is not enough.
  if (canEditPrefix && (force || current > pruneLimit)) {
    const before = current;
    for (const keepRecent of [config.keepRecentToolResults, 4, 2]) {
      if (current <= (force ? summarizeLimit : pruneLimit)) break;
      const stats = pruneToolOutputs(messages, { keepRecent });
      if (stats.pruned === 0) break;
      current = estimate();
    }
    if (current < before) {
      actions.push({ action: "prune", before, after: current });
    }
  }

  // 2. Summarize the prefix, keeping the recent tail verbatim.
  if (canEditPrefix && options.summarizer !== null && (force || current > summarizeLimit)) {
    const before = current;
    const systemEnd = leadingSystemCount(messages);
    const keepTokens = Math.max(
      1024,
      Math.floor(target) - SUMMARY_BUDGET_TOKENS,
    );
    const proposedCut = findCompactionCut(
      messages,
      keepTokens,
      (message) => Math.ceil(estimateMessageTokens(message) * calibration.ratio),
    );
    const protectedGroup = lastVisible === undefined ? undefined :
      groupMessages(messages).find((group) => group.messages.includes(lastVisible));
    const cut = Math.min(proposedCut, protectedGroup?.start ?? proposedCut);

    const prefix = cut > systemEnd ? messages.slice(systemEnd, cut) : [];
    const prefixTokens = Math.ceil(
      prefix.reduce((sum, message) => sum + estimateMessageTokens(message), 0) *
        calibration.ratio,
    );

    // Summarizing a small prefix costs more than it saves (the replacement is
    // at least a few hundred tokens), so don't even make the call.
    if (cut > systemEnd && prefixTokens > SUMMARY_BUDGET_TOKENS * 2) {
      const summarizer = options.summarizer;
      const summaryProvider = summarizer?.provider ?? options.provider;
      const summaryModel = summarizer?.model ?? config.summaryModel ?? options.model;
      const targetWindow = summarizer?.contextWindow ?? config.window;
      const defaultChunk = Math.min(
        60_000,
        Math.max(8_000, Math.floor(usable * 0.5)),
      );
      // Keep the primary sizing unchanged unless the summarizer's own window is tighter,
      // in which case cap chunks by the target model's input budget.
      const targetBudget = contextInputBudget(resolveContextConfig({ window: targetWindow }));
      const targetCap = Math.min(60_000, Math.max(4_000, Math.floor(targetBudget * 0.8)));
      const chunkTokens = targetWindow < config.window
        ? Math.max(1_000, Math.min(defaultChunk, targetCap))
        : defaultChunk;
      let summaryUsage: TokenUsage | undefined;
      const summaryCosts: ProviderCost[] = [];
      try {
        const summary = await summarizeMessages({
          provider: summaryProvider,
          model: summaryModel,
          messages: prefix,
          budgetTokens: SUMMARY_BUDGET_TOKENS,
          chunkTokens,
          ...(summarizer?.reasoningEffort === undefined ? {} : { reasoningEffort: summarizer.reasoningEffort }),
          ...(summarizer?.maxOutputTokens === undefined ? {} : { maxOutputTokens: summarizer.maxOutputTokens }),
          signal: options.signal,
          onUsage: (usage, cost) => {
            summaryUsage = addUsage(summaryUsage, usage);
            if (cost !== undefined) summaryCosts.push(cost);
          },
        });

        const replacement: Message = {
          role: "user",
          content: [
            "[Earlier conversation summary — the original messages were",
            "compacted to save context. Ask for details if you need them.]",
            "",
            summary,
          ].join("\n"),
        };
        messages.splice(systemEnd, cut - systemEnd, replacement);
        const after = estimate();
        if (after < before) {
          current = after;
          actions.push({
            action: "summarize",
            before,
            after,
            model: summaryModel,
            ...(summaryUsage === undefined ? {} : { usage: summaryUsage }),
            // Multi-chunk summarizes report per call; never sum costs.
            ...(summaryCosts.length === 1 ? { cost: summaryCosts[0] } : {}),
          });
        } else {
          // The summary did not pay for itself; restore and let truncation
          // handle it rather than shipping a larger transcript.
          messages.splice(systemEnd, 1, ...prefix);
          current = before;
        }
      } catch {
        // Never block the request on a failed summary; truncation is next.
      }
    }
  }

  // Only newly appended tool results can shrink during a protected round.
  // A large pending result can also be stubbed before dropping older groups.
  if (current > hardLimit) {
    const startIndex = protectedLength || messages.findLastIndex((message) => message.role !== "tool") + 1;
    const before = current;
    if (pruneToolOutputs(messages, { startIndex, keepRecent: 0, minChars: 0 }).pruned > 0) {
      current = estimate();
      actions.push({ action: "prune", before, after: current });
    }
  }

  // 3. Drop whole groups until under target. Always leaves the newest group.
  if (canEditPrefix && (force || current > hardLimit)) {
    const before = current;
    const systemEnd = leadingSystemCount(messages);
    const original = messages.slice();
    let dropped = 0;

    while (current > target) {
      const groups = groupMessages(messages.slice(systemEnd));
      if (groups.length <= 1) break;
      const first = groups[0];
      if (first === undefined || (lastVisible !== undefined && first.messages.includes(lastVisible))) break;
      const length = first.end - first.start;
      messages.splice(systemEnd, length);
      dropped += length;
      current = estimate();
    }

    if (dropped > 0) {
      messages.splice(systemEnd, 0, {
        role: "user",
        content:
          `[${dropped} earlier messages were dropped because the conversation ` +
          `exceeded the context window. Re-read files or re-run commands if ` +
          `you need their details.]`,
      });
      current = estimate();
    }

    if (dropped > 0 && current < before) {
      actions.push({ action: "truncate", before, after: current });
    } else if (dropped > 0) {
      // Dropping did not help (a single oversized message dominates the
      // budget). Put everything back instead of losing the user's request.
      messages.splice(0, messages.length, ...original);
      current = before;
    }
  }

  // Summaries and truncation can remove the group that carried the notice.
  // Re-append the exact same message so the mode stays model-visible without
  // perturbing the remaining history.
  if (
    retainedRuntimeNotice !== undefined &&
    !messages.includes(retainedRuntimeNotice)
  ) {
    messages.push(retainedRuntimeNotice);
    current = estimate();
  }

  if (current > hardLimit) {
    const detail = canEditPrefix ? "" : " The active tool round requires its original history.";
    throw new Error(`Context exceeds the configured limit (${current} estimated tokens, limit ${Math.floor(hardLimit)}).${detail}`);
  }

  options.signal?.throwIfAborted();
  if (actions.length > 0) {
    if (canEditPrefix) invalidatePrefixContinuations(messages);
    options.messages.length = 0;
    for (const message of messages) options.messages.push(message);
  }
  return actions;
}
