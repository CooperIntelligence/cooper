import {
  contextInputLimit, estimateContextTokens, prepareContext, resolveContextConfig, toToolSpec,
  type Message, type Provider, type SummaryTarget, type Tool,
} from "@cooper/core";
import { describeModel, type Config } from "./config.js";
import { t, type Language } from "./i18n/index.js";

export function needsResumeBudgetCheck(config: Config, saved?: Config["modelSelection"]): boolean {
  return Boolean(config.modelSelection?.tier || saved?.tier ||
    (saved && config.modelSelection && config.modelSelection.inputLimit < saved.inputLimit));
}

export function modelBudget(config: Config, messages: Message[], tools: Tool[], provider: Provider) {
  const specs = tools.map(toToolSpec);
  const context = resolveContextConfig(config.context);
  const estimated = provider.estimateInputTokens?.({ model: config.model, messages, tools: specs })
    ?? estimateContextTokens(messages, specs);
  return { estimated, limit: contextInputLimit(context), specs, context };
}

export function transitionMessage(config: Config, budget: { estimated: number; limit: number }, locale: Language = "en"): string {
  const numberLocale = locale === "zh" ? "zh-CN" : "en-US";
  return t(locale, "tier.transitionSummary", {
    model: describeModel(config),
    limit: budget.limit.toLocaleString(numberLocale),
    estimated: budget.estimated.toLocaleString(numberLocale),
  });
}

export async function compactForModel(
  config: Config,
  provider: Provider,
  messages: Message[],
  budget: ReturnType<typeof modelBudget>,
  signal: AbortSignal,
  summarizer?: SummaryTarget | null,
): Promise<Message[]> {
  if (!budget.context.enabled) throw new Error("Context compaction is disabled (context.compact is false).");
  const candidate = messages.slice();
  await prepareContext({
    messages: candidate, tools: budget.specs, provider, model: config.model,
    config: budget.context, signal, useProviderEstimate: true, preserveLatestVisible: true,
    requireFit: true,
    summarizer,
  });
  return candidate;
}
