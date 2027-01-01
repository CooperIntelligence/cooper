import {
  resolveCommandShell,
  resolveContextWindow,
  resolveContextConfig,
  contextInputLimit,
  DEFAULT_TIER_REASONING_EFFORT,
  isModelTier,
  modelTierNames,
  validateModelRequest,
  type CommandShell,
  type ContextSettings,
  type ModelSelection,
  type ModelTier,
  type ModeName,
} from "@cooper/core";
import { loadSettings, userConfigFile, type LoadedSettings, type Settings } from "./settings.js";
import { AuxiliaryRuntime, validateAuxiliaryConfig, type PublicAuxiliaryConfig } from "./auxiliary.js";
import type { LanguageSetting } from "./i18n/index.js";

export type ApprovalMode = ModeName;
export type ProtocolKind = NonNullable<Settings["protocol"]>;

export const DEFAULT_MAX_OUTPUT_TOKENS = 64_000;
export type ConfigSource = "flag" | "config" | "default";

export type ConfigKey =
  | "protocol"
  | "baseURL"
  | "model"
  | "apiKey"
  | "maxOutputTokens"
  | "showReasoning"
  | "autoTitle"
  | "shell"
  | "context.window"
  | "context.reserveOutputTokens"
  | "context.compact"
  | "context.summaryModel"
  | "language";

const connectionFields = ["protocol", "model", "baseURL", "apiKey"] as const;
type ConnectionField = (typeof connectionFields)[number];
type ConnectionSettings = Pick<Settings, ConnectionField>;

export type WebSearchConfig = false | { apiKey?: string };

type ModelTierEntry = {
  selection: ModelSelection;
  displayName?: string;
  assumed: boolean;
  windowSource: ConfigSource;
  outputSource: ConfigSource;
};

export type Config = Required<ConnectionSettings> & {
  maxOutputTokens: number;
  context: ContextSettings;
  contextWindowAssumed: boolean;
  showReasoning: boolean;
  /** Always resolved to a boolean by resolveConfig (default true); optional on the type for hand-built Config literals. */
  autoTitle?: boolean;
  /** UI language preference ("auto" | "zh" | "en"); UI-only, never model-facing. */
  language: LanguageSetting;
  defaultMode: Settings["mode"];
  shell: CommandShell;
  /** Raw permission rules from config.json; parsed by @cooper/core when loaded. */
  permissions: readonly unknown[];
  /** @deprecated Prefer `auxiliary.tasks.review`. Retained for compatibility with callers passing legacy settings. */
  reviewModel?: string;
  /** Auxiliary task routing settings (non-secret metadata; apiKey lives in `auxiliaryRuntime`). */
  auxiliary?: PublicAuxiliaryConfig;
  /** Caches auxiliary `Provider` instances by connection tuple; holds no modelOptions. */
  auxiliaryRuntime?: AuxiliaryRuntime;
  webSearch: WebSearchConfig;
  sources: Partial<Record<ConfigKey, ConfigSource>>;
  settingsWarnings: string[];
  settingsFile: string | null;
  modelTiers?: {
    fallback: ModelSelection;
    entries: Partial<Record<ModelTier, ModelTierEntry>>;
    defaultTier?: ModelTier;
    fallbackAssumed: boolean;
    fallbackWindowSource: ConfigSource;
    fallbackOutputSource: ConfigSource;
  };
  modelSelection?: ModelSelection;
  tierDisplayName?: string;
  tierFallback?: boolean;
  /** True when the current selection is a restored session snapshot rather than a live config entry. */
  modelSnapshot?: boolean;
};

function validateWindow(selection: Pick<ModelSelection, "contextWindow" | "maxOutputTokens">, field: string): void {
  const { contextWindow, maxOutputTokens } = selection;
  if (maxOutputTokens !== undefined && maxOutputTokens >= contextWindow) {
    throw new Error(`${field}: maxOutputTokens (${maxOutputTokens}) must be less than the context window (${contextWindow}).`);
  }
}

/**
 * Apply a named tier (`fast`/`pro`), explicit `null` base, legacy saved tier
 * snapshot (via `saved`), or configured startup default (`tier === undefined`).
 */
export function selectModelTier(config: Config, tier?: string | null, saved?: ModelSelection): Config {
  const tiers = config.modelTiers;
  // Budget-only cap for non-tier Anthropic: core contextInputBudget caps only the
  // heuristic reserve at 25% of window, so passing a raw 64,000 maxOutputTokens
  // uncapped would collapse small windows to usable = 1. Keep tier branches and
  // core contextInputBudget untouched; wire max_tokens is unaffected.
  const nonTierBudgetMaxOutput = (window: number): number =>
    Math.min(tiers?.fallback.maxOutputTokens ?? config.maxOutputTokens, Math.floor(window * 0.25));
  const snapshotOnly = (base: ModelSelection, labelTier: string | null, tierFallback: boolean): Config => {
    const context = {
      ...config.context,
      window: base.contextWindow,
      maxOutputTokens: base.maxOutputTokens ?? (config.protocol === "anthropic-messages"
        ? nonTierBudgetMaxOutput(base.contextWindow)
        : undefined),
    };
    const selection: ModelSelection = {
      ...base, tier: labelTier, inputLimit: contextInputLimit(resolveContextConfig(context)),
    };
    return {
      ...config,
      model: selection.model,
      maxOutputTokens: selection.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      context,
      contextWindowAssumed: false,
      sources: {
        ...config.sources,
        "context.window": tiers?.fallbackWindowSource ?? "default",
        maxOutputTokens: selection.maxOutputTokens === undefined
          ? "default" : "config",
      },
      modelSelection: selection,
      tierDisplayName: undefined,
      tierFallback,
      modelSnapshot: true,
    };
  };

  if (!tiers) {
    if (saved && (tier === undefined || tier === saved.tier)) {
      return snapshotOnly(saved, saved.tier ?? null, false);
    }
    return config;
  }
  const configured = Object.keys(tiers.entries).length > 0 || tiers.defaultTier !== undefined;
  const selected = tier === undefined
    ? (tiers.defaultTier ?? (configured ? "fast" : null))
    : tier;
  const named = selected !== null && isModelTier(selected) ? selected : null;
  const entry = named !== null ? tiers.entries[named] : undefined;
  const experimental = configured || selected !== null;
  const fromSaved = !entry && saved !== undefined && selected !== null && saved.tier === selected;

  if (fromSaved) {
    return snapshotOnly(saved, selected, named !== null);
  }

  const base = entry?.selection ?? tiers.fallback;
  // Non-tier Anthropic omits modelOptions and sends the constructor maxTokens
  // (`fallback.maxOutputTokens ?? config.maxOutputTokens`, default 64,000), so the
  // budget reserves it but caps budget maxOutputTokens at 25% of the window to
  // avoid collapsing small windows. openai-chat uses
  // `context.maxOutputTokens` to enable modelOptions on the wire (provider.ts),
  // so non-experimental non-Anthropic configs keep it unset to avoid changing wire.
  const nonTierMaxOutputTokens = config.protocol === "anthropic-messages"
    ? nonTierBudgetMaxOutput(base.contextWindow)
    : undefined;
  const context = {
    ...config.context,
    window: base.contextWindow,
    maxOutputTokens: experimental ? base.maxOutputTokens : nonTierMaxOutputTokens,
  };
  const selection: ModelSelection = { ...base, tier: selected, inputLimit: contextInputLimit(resolveContextConfig(context)) };
  if (experimental) validateWindow(tiers.fallback, "Fallback model context.window");
  return {
    ...config,
    model: selection.model,
    maxOutputTokens: selection.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    context,
    contextWindowAssumed: entry?.assumed ?? tiers.fallbackAssumed,
    sources: {
      ...config.sources,
      "context.window": entry?.windowSource ?? tiers.fallbackWindowSource,
      maxOutputTokens: selection.maxOutputTokens === undefined
        ? "default" : entry?.outputSource ?? tiers.fallbackOutputSource,
    },
    modelSelection: selection,
    tierDisplayName: selected === null ? undefined : (entry?.displayName ?? (named !== null ? modelTierNames[named] : undefined)),
    tierFallback: selected !== null && entry === undefined,
    modelSnapshot: undefined,
  };
}

export function describeModel(config: Config): string {
  const tier = config.modelSelection?.tier;
  if (!tier) return config.model;
  const name = isModelTier(tier) ? modelTierNames[tier] : (config.tierDisplayName ?? tier);
  const label = config.tierDisplayName && config.tierDisplayName !== name
    ? `${name} · ${config.tierDisplayName}` : name;
  return `${label} (${config.tierFallback ? "fallback: " : ""}${config.model})`;
}

export function modelSelectionChanged(saved: ModelSelection | undefined, config: Config): boolean {
  const next = config.modelSelection;
  return saved !== undefined && next !== undefined && (
    saved.model !== next.model || saved.reasoningEffort !== next.reasoningEffort ||
    saved.contextWindow !== next.contextWindow || saved.maxOutputTokens !== next.maxOutputTokens ||
    saved.inputLimit !== next.inputLimit || saved.imageInput !== next.imageInput
  );
}

export function modelRequestError(config: Config, error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  if (!config.modelSelection?.tier) return detail;
  const { reasoningEffort, maxOutputTokens } = config.modelSelection;
  return `${describeModel(config)} · reasoningEffort=${reasoningEffort ?? "default"}, maxOutputTokens=${maxOutputTokens ?? "default"} · ${detail}`;
}

export class IncompleteConfigError extends Error {
  readonly missing: readonly ConnectionField[];

  constructor(
    readonly settings: ConnectionSettings & { contextWindow?: number },
    file: string,
    readonly warnings: readonly string[],
  ) {
    const missing = connectionFields.filter((field) => settings[field] === undefined);
    super(
      `Incomplete configuration (missing: ${missing.join(", ")}). ` +
        `Set them in ${file} or run cooper interactively to complete setup.`,
    );
    this.name = "IncompleteConfigError";
    this.missing = missing;
  }
}

/** Resolve Cooper settings from the user configuration file. */
type ConfigOptions = { home?: string; showReasoning?: boolean };

export function loadConfig(options: ConfigOptions = {}): Config {
  return resolveConfig(loadSettings(options), options);
}

export function resolveConfig(
  { settings, file, warnings }: LoadedSettings,
  options: ConfigOptions = {},
): Config {
  const { protocol, model, baseURL, apiKey } = settings ?? {};
  if (protocol === undefined || model === undefined ||
      baseURL === undefined || apiKey === undefined) {
    throw new IncompleteConfigError(
      { protocol, model, baseURL, apiKey, contextWindow: settings?.context?.window },
      file ?? userConfigFile(options.home),
      warnings,
    );
  }
  if (!URL.canParse(baseURL) || !["http:", "https:"].includes(new URL(baseURL).protocol)) {
    throw new Error(`Invalid baseURL in ${file}. Use an absolute HTTP or HTTPS URL.`);
  }

  const context = settings?.context;
  const configuredWindow = context?.window;
  const { window, assumed } = configuredWindow === undefined
    ? resolveContextWindow(model)
    : { window: configuredWindow, assumed: false };
  const source = (value: unknown): ConfigSource =>
    value === undefined ? "default" : "config";
  const searchSettings = settings?.webSearch;
  const key = searchSettings ? process.env[searchSettings.apiKeyEnv]?.trim() : undefined;
  const webSearchApiKey = key && /^[\x21-\x7e]+$/.test(key) ? key : undefined;
  const webSearch: WebSearchConfig = searchSettings === undefined
    ? {}
    : webSearchApiKey ? { apiKey: webSearchApiKey } : false;
  const baseSettingsWarnings = searchSettings && !webSearchApiKey
    ? [...warnings, `Web search is disabled. Set a valid Tavily API key in ${searchSettings.apiKeyEnv}.`]
    : warnings;
  const tierEffortWarnings: string[] = [];

  const fallbackOutput = settings?.maxOutputTokens ?? (protocol === "anthropic-messages" ? DEFAULT_MAX_OUTPUT_TOKENS : undefined);
  const makeSelection = (
    tier: ModelTier | null, id: string, contextWindow: number,
    maxOutputTokens: number | undefined, reasoningEffort?: ModelSelection["reasoningEffort"],
    imageInput?: boolean,
  ): ModelSelection => ({
    tier, model: id, contextWindow, maxOutputTokens, reasoningEffort,
    ...(imageInput === undefined ? {} : { imageInput }),
    inputLimit: contextInputLimit(resolveContextConfig({
      window: contextWindow, reserveOutputTokens: context?.reserveOutputTokens,
      maxOutputTokens,
    })),
  });
  const entries: NonNullable<Config["modelTiers"]>["entries"] = {};
  for (const tier of Object.keys(modelTierNames) as ModelTier[]) {
    const entry = settings?.modelTiers?.[tier];
    if (!entry) continue;
    const explicitWindow = entry.contextWindow ?? configuredWindow;
    const resolved = explicitWindow === undefined
      ? resolveContextWindow(entry.model) : { window: explicitWindow, assumed: false };
    let effort: ModelSelection["reasoningEffort"];
    const field = `modelTiers.${tier}`;
    if (entry.reasoningEffort !== undefined) {
      validateModelRequest(protocol, baseURL, entry.model, entry.reasoningEffort, field);
      effort = entry.reasoningEffort;
    } else {
      // Unconfigured effort defaults to "high" (temporary policy), but falls back
      // to provider default with a warning rather than breaking older models.
      try {
        validateModelRequest(protocol, baseURL, entry.model, DEFAULT_TIER_REASONING_EFFORT, field);
        effort = DEFAULT_TIER_REASONING_EFFORT;
      } catch {
        effort = undefined;
        tierEffortWarnings.push(
          `${field}.reasoningEffort default "${DEFAULT_TIER_REASONING_EFFORT}" is unsupported for ${entry.model} on ${protocol}; using provider default. Set reasoningEffort explicitly to silence this warning.`,
        );
      }
    }
    const entrySelection = makeSelection(tier, entry.model, resolved.window,
      entry.maxOutputTokens ?? fallbackOutput, effort,
      entry.imageInput ?? settings?.imageInput);
    validateWindow(entrySelection, `${field}.contextWindow`);
    entries[tier] = {
      selection: entrySelection, displayName: entry.displayName, assumed: resolved.assumed,
      windowSource: source(explicitWindow), outputSource: source(entry.maxOutputTokens ?? settings?.maxOutputTokens),
    };
  }
  const settingsWarnings = [...baseSettingsWarnings, ...tierEffortWarnings];
  const fallback = makeSelection(null, model, window, fallbackOutput, undefined, settings?.imageInput);
  const publicAuxiliary: PublicAuxiliaryConfig | undefined = settings?.auxiliary
    ? {
        connections: Object.fromEntries(Object.entries(settings.auxiliary.connections ?? {}).map(([name, conn]) => [
          name,
          { protocol: conn.protocol, baseURL: conn.baseURL },
        ])),
        ...(settings.auxiliary.model !== undefined ? { model: settings.auxiliary.model } : {}),
        ...(settings.auxiliary.tasks !== undefined ? { tasks: settings.auxiliary.tasks } : {}),
      }
    : undefined;
  const baseConfig: Config = {
    protocol,
    model,
    baseURL,
    apiKey,
    maxOutputTokens: settings?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    context: {
      window,
      reserveOutputTokens: context?.reserveOutputTokens ?? 16_384,
      summaryModel: context?.summaryModel,
      enabled: context?.compact ?? true,
    },
    contextWindowAssumed: assumed,
    showReasoning: options.showReasoning || (settings?.showReasoning ?? false),
    autoTitle: settings?.autoTitle ?? true,
    language: settings?.language ?? "auto",
    defaultMode: settings?.mode,
    shell: resolveCommandShell(settings?.shell),
    permissions: settings?.permissions ?? [],
    reviewModel: settings?.reviewModel,
    auxiliary: publicAuxiliary,
    auxiliaryRuntime: new AuxiliaryRuntime(settings?.auxiliary),
    webSearch,
    sources: {
      protocol: "config",
      model: "config",
      baseURL: "config",
      apiKey: "config",
      maxOutputTokens: source(settings?.maxOutputTokens),
      showReasoning: options.showReasoning ? "flag" : source(settings?.showReasoning),
      autoTitle: source(settings?.autoTitle),
      language: source(settings?.language),
      shell: source(settings?.shell),
      "context.window": source(configuredWindow),
      "context.reserveOutputTokens": source(context?.reserveOutputTokens),
      "context.compact": source(context?.compact),
      "context.summaryModel": source(context?.summaryModel),
    },
    settingsWarnings,
    settingsFile: file,
    modelTiers: {
      fallback, entries, defaultTier: settings?.defaultTier, fallbackAssumed: assumed,
      fallbackWindowSource: source(configuredWindow),
      fallbackOutputSource: source(settings?.maxOutputTokens),
    },
  };
  validateAuxiliaryConfig(baseConfig);
  return selectModelTier(baseConfig);
}
