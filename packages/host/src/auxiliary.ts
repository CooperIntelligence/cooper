import {
  createAutoReviewer,
  DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS,
  DEFAULT_SUMMARY_REASONING_EFFORT,
  DEFAULT_REVIEWER_MAX_OUTPUT_TOKENS,
  DEFAULT_REVIEWER_REASONING_EFFORT,
  resolveContextWindow,
  validateModelRequest,
  type AskResolver,
  type Provider,
  type ReasoningEffort,
  type ReviewerBoundary,
  type SummaryTarget,
} from "@cooper/core";
import type { Config, ProtocolKind } from "./config.js";
import { createAuxiliaryConnectionProvider } from "./provider.js";
import {
  validateAuxiliaryReferences,
  type AuxiliarySettings,
  type AuxiliarySharedModelSetting,
  type AuxiliaryTaskTargetSetting,
} from "./settings.js";

export type AuxiliaryTaskKind = "title" | "summary" | "review";
export const AUXILIARY_TASK_KINDS: readonly AuxiliaryTaskKind[] = ["title", "summary", "review"];

/** Concrete output budget for one title completion (leaves headroom for minimal reasoning). */
export const DEFAULT_TITLE_MAX_OUTPUT_TOKENS = 1_024;

type ConnectionTuple = { protocol: ProtocolKind; baseURL: string; apiKey: string };

/** Non-secret auxiliary metadata stored on `Config`; `apiKey` lives only in `AuxiliaryRuntime`. */
export type PublicAuxiliaryConfig = {
  connections?: Record<string, { protocol: ProtocolKind; baseURL: string }>;
  model?: AuxiliarySettings["model"];
  tasks?: AuxiliarySettings["tasks"];
};

/**
 * Per-config-load cache of auxiliary connection credentials (private) and
 * `Provider` instances keyed by full connection tuple. Both fields are private,
 * so `JSON.stringify` never serializes them.
 * Carried by reference across `selectModelTier()` spreads so tier switches reuse
 * already-constructed providers and never bake `modelOptions` into them.
 */
export class AuxiliaryRuntime {
  #providers = new Map<string, Provider>();
  #connections = new Map<string, ConnectionTuple>();

  constructor(settings?: AuxiliarySettings) {
    for (const [name, conn] of Object.entries(settings?.connections ?? {})) {
      this.#connections.set(name, {
        protocol: conn.protocol,
        baseURL: conn.baseURL,
        apiKey: conn.apiKey,
      });
    }
  }

  register(name: string, connection: ConnectionTuple): void {
    if (!this.#connections.has(name)) this.#connections.set(name, connection);
  }

  connectionApiKey(name: string): string | undefined {
    return this.#connections.get(name)?.apiKey;
  }

  providerFor(connection: ConnectionTuple): Provider {
    const key = JSON.stringify([connection.protocol, connection.baseURL, connection.apiKey]);
    let provider = this.#providers.get(key);
    if (!provider) {
      provider = createAuxiliaryConnectionProvider(connection);
      this.#providers.set(key, provider);
    }
    return provider;
  }
}

export type PrimaryModelInfo = {
  model: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  /**
   * Active session's primary-connection `Provider`. Reused for auxiliary tasks
   * that resolve to the primary connection (`purpose` requests ignore constructor
   * `modelOptions` and `showReasoning` summaries); named auxiliary connections use
   * cached instances from `AuxiliaryRuntime`.
   */
  provider?: Provider;
};

type TargetShape = {
  protocol: ProtocolKind;
  baseURL: string;
  apiKey: string;
  model: string;
  connectionLabel: string;
  contextWindow: number;
};

export type AuxiliaryTargetRefResolution = {
  task: AuxiliaryTaskKind;
  target: TargetShape;
  explicitEffort: ReasoningEffort | undefined;
  explicitModel: boolean;
  source: "config" | "default";
};

function primaryShape(config: Config, primary?: PrimaryModelInfo): TargetShape {
  const model = primary?.model ?? config.model;
  return {
    protocol: config.protocol,
    baseURL: config.baseURL,
    apiKey: config.apiKey,
    model,
    connectionLabel: "primary",
    contextWindow: primary?.contextWindow ?? config.context.window,
  };
}

function sharedRefToShape(
  config: Config,
  ref: AuxiliarySharedModelSetting | { model: string; connection?: string },
  primary: PrimaryModelInfo | undefined,
  runtime: AuxiliaryRuntime,
): TargetShape {
  if (ref === "primary") return primaryShape(config, primary);
  if (ref.connection === undefined) {
    return {
      ...primaryShape(config, primary),
      model: ref.model,
      connectionLabel: "primary",
      contextWindow: resolveContextWindow(ref.model).window,
    };
  }
  const conn = config.auxiliary?.connections?.[ref.connection];
  if (!conn) {
    throw new Error(`auxiliary connection "${ref.connection}" is not defined in auxiliary.connections.`);
  }
  // Primary resolution path: apiKey is kept in AuxiliaryRuntime's private map, not on Config.
  // Direct callers who built Config by hand with apiKey on connection objects are also supported.
  const directKey = (conn as { apiKey?: string }).apiKey;
  const apiKey = runtime.connectionApiKey(ref.connection) ?? directKey ?? "";
  return {
    protocol: conn.protocol,
    baseURL: conn.baseURL,
    apiKey,
    model: ref.model,
    connectionLabel: ref.connection,
    contextWindow: resolveContextWindow(ref.model).window,
  };
}

export function resolveAuxiliaryRef(
  config: Config,
  task: AuxiliaryTaskKind,
  primary?: PrimaryModelInfo,
  runtime: AuxiliaryRuntime = config.auxiliaryRuntime ?? new AuxiliaryRuntime(),
): AuxiliaryTargetRefResolution {
  const taskSetting = config.auxiliary?.tasks?.[task];
  const shared = config.auxiliary?.model;
  let ref: AuxiliaryTaskTargetSetting | undefined = taskSetting?.model;
  const source: "config" | "default" = ref !== undefined || taskSetting?.reasoningEffort !== undefined || taskSetting?.contextWindow !== undefined
    ? "config"
    : "default";

  if (ref === undefined) {
    if (task === "title") {
      ref = "auxiliary";
    } else if (task === "review" && config.reviewModel !== undefined) {
      // Legacy compatibility when a caller constructs Config directly without parseSettings.
      return {
        task,
        target: { ...primaryShape(config, primary), model: config.reviewModel },
        explicitEffort: taskSetting?.reasoningEffort,
        explicitModel: true,
        source: "config",
      };
    } else if (task === "summary" && config.context.summaryModel !== undefined) {
      return {
        task,
        target: {
          ...primaryShape(config, primary),
          model: config.context.summaryModel,
          contextWindow: resolveContextWindow(config.context.summaryModel).window,
        },
        explicitEffort: taskSetting?.reasoningEffort,
        explicitModel: true,
        source: "config",
      };
    } else {
      ref = "primary";
    }
  }

  if (ref === "primary") {
    return { task, target: primaryShape(config, primary), explicitEffort: taskSetting?.reasoningEffort, explicitModel: taskSetting?.model !== undefined, source };
  }

  if (ref === "auxiliary") {
    if (shared === undefined) {
      // Task default "auxiliary" falls back to primary when no shared auxiliary model is configured.
      return { task, target: primaryShape(config, primary), explicitEffort: taskSetting?.reasoningEffort, explicitModel: false, source };
    }
    const shape = shared === "primary" ? primaryShape(config, primary) : sharedRefToShape(config, shared, primary, runtime);
    return { task, target: shape, explicitEffort: taskSetting?.reasoningEffort, explicitModel: true, source: "config" };
  }

  // Concrete { model, connection? } object.
  const shape = sharedRefToShape(config, ref, primary, runtime);
  return { task, target: shape, explicitEffort: taskSetting?.reasoningEffort, explicitModel: true, source };
}

function effortSupported(protocol: ProtocolKind, baseURL: string, model: string, effort: ReasoningEffort): boolean {
  try {
    validateModelRequest(protocol, baseURL, model, effort, "auxiliary");
    return true;
  } catch {
    return false;
  }
}

/**
 * Lowest effort the known protocol/endpoint rules accept for this model, or
 * `null` when it accepts none (e.g. claude-sonnet-4-5 / haiku-4-5 on
 * api.anthropic.com): callers must omit `reasoning_effort` / `output_config`
 * rather than send an unsupported default.
 */
export function lowestSupportedEffort(protocol: ProtocolKind, baseURL: string, model: string): ReasoningEffort | null {
  for (const candidate of ["none", "minimal", "low", "medium"] as const) {
    if (effortSupported(protocol, baseURL, model, candidate)) return candidate;
  }
  return null;
}

function defaultTaskEffort(task: AuxiliaryTaskKind, shape: TargetShape): ReasoningEffort | null {
  if (task === "title") return lowestSupportedEffort(shape.protocol, shape.baseURL, shape.model);
  const preferred = task === "review" ? DEFAULT_REVIEWER_REASONING_EFFORT : DEFAULT_SUMMARY_REASONING_EFFORT;
  if (effortSupported(shape.protocol, shape.baseURL, shape.model, preferred)) return preferred;
  for (const candidate of ["minimal", "medium"] as const) {
    if (effortSupported(shape.protocol, shape.baseURL, shape.model, candidate)) return candidate;
  }
  return lowestSupportedEffort(shape.protocol, shape.baseURL, shape.model);
}

function defaultTaskMaxOutputTokens(task: AuxiliaryTaskKind): number {
  if (task === "title") return DEFAULT_TITLE_MAX_OUTPUT_TOKENS;
  if (task === "review") return DEFAULT_REVIEWER_MAX_OUTPUT_TOKENS;
  return DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS;
}

function assertEffortSupported(shape: TargetShape, task: AuxiliaryTaskKind, effort: ReasoningEffort): void {
  validateModelRequest(shape.protocol, shape.baseURL, shape.model, effort, `auxiliary.tasks.${task}.reasoningEffort`);
}

/**
 * Config-load validation beyond `parseSettings` (for callers passing Settings directly).
 * Checks connection references, URL shapes, and explicit per-task effort against resolved targets.
 * Never includes `apiKey` in thrown error messages.
 */
export function validateAuxiliaryConfig(config: Config): void {
  if (!config.auxiliary) return;
  validateAuxiliaryReferences(config.auxiliary, config.settingsFile ?? "config.json");
  for (const task of AUXILIARY_TASK_KINDS) {
    const explicitEffort = config.auxiliary.tasks?.[task]?.reasoningEffort;
    if (explicitEffort === undefined) continue;
    const { target } = resolveAuxiliaryRef(config, task);
    assertEffortSupported(target, task, explicitEffort);
  }
}

export type ResolvedAuxiliaryTarget = {
  task: AuxiliaryTaskKind;
  /** `"primary"` for the main connection, or the named connection key. */
  connection: string;
  protocol: ProtocolKind;
  baseURL: string;
  /** Hostname (and non-default port) for `/status` display; never includes credentials. */
  host: string;
  model: string;
  /** `null` means omit the effort parameter on the wire (provider default). */
  reasoningEffort: ReasoningEffort | null;
  maxOutputTokens: number;
  contextWindow: number;
  provider: Provider;
  source: "config" | "default";
};

/**
 * Resolve an auxiliary task slot to concrete provider + model + effort + output budget.
 * The caller resolves once at the start of an operation and holds the result for that operation.
 */
export function resolveAuxiliaryTarget(
  config: Config,
  task: AuxiliaryTaskKind,
  primary?: PrimaryModelInfo,
): ResolvedAuxiliaryTarget {
  const resolved = resolveAuxiliaryRef(config, task, primary, config.auxiliaryRuntime ?? new AuxiliaryRuntime());
  const { target } = resolved;
  const reasoningEffort = resolved.explicitEffort ?? defaultTaskEffort(task, target);
  if (resolved.explicitEffort !== undefined) {
    assertEffortSupported(target, task, resolved.explicitEffort);
  }
  const runtime = config.auxiliaryRuntime ?? new AuxiliaryRuntime();
  return {
    task,
    connection: target.connectionLabel,
    protocol: target.protocol,
    baseURL: target.baseURL,
    host: new URL(target.baseURL).host,
    model: target.model,
    reasoningEffort,
    maxOutputTokens: defaultTaskMaxOutputTokens(task),
    contextWindow: config.auxiliary?.tasks?.[task]?.contextWindow ?? target.contextWindow,
    provider: target.connectionLabel === "primary" && primary?.provider !== undefined
      ? primary.provider
      : runtime.providerFor(target),
    source: resolved.source,
  };
}

/**
 * Build the Auto reviewer for one run from `auxiliary.tasks.review`.
 * Resolved once at call time; configuration/effort resolution errors fail closed to `deny`
 * without calling any model and without ever prompting a human approver.
 */
export function createAuxiliaryReviewer(
  config: Config,
  boundary: ReviewerBoundary,
  primary?: PrimaryModelInfo,
): AskResolver {
  const fallbackModel = config.model;
  try {
    const target = resolveAuxiliaryTarget(config, "review", primary);
    return createAutoReviewer(target.provider, target.model, boundary, {
      reasoningEffort: target.reasoningEffort,
      maxOutputTokens: target.maxOutputTokens,
    });
  } catch {
    return async () => ({
      decision: "deny",
      reason: "The reviewer model configuration is invalid, so the action was denied.",
      call: { model: fallbackModel, durationMs: 0 },
    });
  }
}

/**
 * Resolve summary target for one compaction operation.
 * Returns `null` when explicit task configuration cannot be dispatched (so compaction
 * skips model summarization and uses local truncation without retrying another model).
 */
export function resolveSummaryTarget(
  config: Config,
  primary?: PrimaryModelInfo,
): SummaryTarget | null {
  try {
    const target = resolveAuxiliaryTarget(config, "summary", primary);
    return {
      provider: target.provider,
      model: target.model,
      reasoningEffort: target.reasoningEffort,
      maxOutputTokens: target.maxOutputTokens,
      contextWindow: target.contextWindow,
    };
  } catch {
    return null;
  }
}

/** Format a compact, credential-free status summary for one task target. */
export function describeAuxiliaryTarget(target: ResolvedAuxiliaryTarget): string {
  return `${target.connection} · ${target.host} · ${target.model} · effort=${target.reasoningEffort ?? "provider-default"} · maxOut=${target.maxOutputTokens}`;
}
