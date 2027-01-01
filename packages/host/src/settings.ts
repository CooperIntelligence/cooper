import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { commandShellKinds, cooperHome, isLegacyModelTier, modelTierSchema, reasoningEffortSchema } from "@cooper/core";
import { z } from "zod";

/** The user configuration file is the source of provider settings. */

const contextSchema = z.object({
  window: z.number().int().positive().optional(),
  reserveOutputTokens: z.number().int().positive().optional(),
  compact: z.boolean().optional(),
  summaryModel: z.string().min(1).optional(),
});

const webSearchSchema = z.union([z.literal(false), z.object({
  provider: z.literal("tavily"),
  apiKeyEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).default("TAVILY_API_KEY"),
})]);

const modelTier = z.strictObject({
  model: z.string().trim().min(1),
  displayName: z.string().trim().min(1).max(120).optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  /** Declares image input support; omitted means text-only. */
  imageInput: z.boolean().optional(),
});

export const providerProtocols = ["openai-chat", "anthropic-messages", "openai-responses"] as const;

const auxiliaryConnectionNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);

const auxiliaryConnectionSchema = z.strictObject({
  protocol: z.enum(providerProtocols),
  baseURL: z.string().trim().min(1),
  apiKey: z.string().trim().min(1),
});

/** Direct target `{ model, connection? }` or the `"primary"` keyword (`auxiliary.model`). */
const auxiliarySharedModelSchema = z.union([
  z.literal("primary"),
  z.strictObject({
    model: z.string().trim().min(1),
    connection: auxiliaryConnectionNameSchema.optional(),
  }),
]);

/** Task target: `"primary"`, `"auxiliary"`, or a concrete `{ model, connection? }`. */
const auxiliaryTaskTargetSchema = z.union([
  z.enum(["primary", "auxiliary"]),
  z.strictObject({
    model: z.string().trim().min(1),
    connection: auxiliaryConnectionNameSchema.optional(),
  }),
]);

const auxiliaryTaskSchema = z.strictObject({
  model: auxiliaryTaskTargetSchema.optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  contextWindow: z.number().int().positive().optional(),
});

const auxiliarySchema = z.strictObject({
  connections: z.record(auxiliaryConnectionNameSchema, auxiliaryConnectionSchema).optional(),
  model: auxiliarySharedModelSchema.optional(),
  tasks: z.strictObject({
    title: auxiliaryTaskSchema.optional(),
    summary: auxiliaryTaskSchema.optional(),
    review: auxiliaryTaskSchema.optional(),
  }).optional(),
});

export type AuxiliaryConnectionSettings = z.infer<typeof auxiliaryConnectionSchema>;
export type AuxiliaryDirectTarget = { model: string; connection?: string };
export type AuxiliarySharedModelSetting = "primary" | AuxiliaryDirectTarget;
export type AuxiliaryTaskTargetSetting = "primary" | "auxiliary" | AuxiliaryDirectTarget;
export type AuxiliaryTaskSettings = {
  model?: AuxiliaryTaskTargetSetting;
  reasoningEffort?: z.infer<typeof reasoningEffortSchema>;
  contextWindow?: number;
};
export type AuxiliarySettings = z.infer<typeof auxiliarySchema>;

const settingsSchema = z.object({
  protocol: z.enum(providerProtocols).optional(),
  model: z.string().trim().min(1).optional(),
  baseURL: z.string().trim().min(1).optional(),
  apiKey: z.string().trim().min(1).optional(),
  /** Model that answers Auto's approvals; defaults to `model`. */
  reviewModel: z.string().trim().min(1).optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  showReasoning: z.boolean().optional(),
  /** Generate a model session title once per new interactive conversation. Defaults to true. */
  autoTitle: z.boolean().optional(),
  /** UI language preference; "auto" follows the system locale. Never model-facing. */
  language: z.enum(["auto", "zh", "en"]).optional(),
  /** Declares image input support for the configured model; omitted means text-only. */
  imageInput: z.boolean().optional(),
  mode: z.enum(["plan", "ask", "acceptEdits"]).optional(),
  // Validated by @cooper/core when the effective rules are loaded, so the
  // permission error names the rule path instead of "invalid settings".
  permissions: z.array(z.unknown()).optional(),
  shell: z.object({
    kind: z.enum(commandShellKinds),
    executable: z.string().trim().min(1).optional(),
  }).optional(),
  context: contextSchema.optional(),
  webSearch: webSearchSchema.optional(),
  defaultTier: modelTierSchema.optional(),
  modelTiers: z.strictObject({
    fast: modelTier.optional(),
    pro: modelTier.optional(),
  }).optional(),
  auxiliary: auxiliarySchema.optional(),
});

export type Settings = z.infer<typeof settingsSchema>;

/** Recursive shape; `true` is a leaf, `{ dynamic: node }` allows arbitrary key names. */
type ShapeNode = true | readonly string[] | { readonly [key: string]: ShapeNode } | { readonly dynamic: ShapeNode };

function isDynamicShape(node: ShapeNode): node is { readonly dynamic: ShapeNode } {
  return typeof node === "object" && node !== null && "dynamic" in node;
}

const taskTargetShape: ShapeNode = { model: true, connection: true };
const taskShape: ShapeNode = { model: taskTargetShape, reasoningEffort: true, contextWindow: true };

/** Shape used to report unknown keys (values are nested key names or dynamic-map descriptors). */
const KNOWN_SHAPE: ShapeNode = {
  protocol: true,
  model: true,
  baseURL: true,
  apiKey: true,
  reviewModel: true,
  maxOutputTokens: true,
  showReasoning: true,
  autoTitle: true,
  language: true,
  imageInput: true,
  mode: true,
  permissions: true,
  shell: ["kind", "executable"],
  context: ["window", "reserveOutputTokens", "compact", "summaryModel"],
  webSearch: ["provider", "apiKeyEnv"],
  defaultTier: true,
  modelTiers: true,
  auxiliary: {
    connections: { dynamic: { protocol: true, baseURL: true, apiKey: true } },
    model: taskTargetShape,
    tasks: {
      title: taskShape,
      summary: taskShape,
      review: taskShape,
    },
  },
};

// Whole-key matches only: substrings would eat legitimate names like
// `maxOutputTokens`.
const SECRET_KEY =
  /^(api[-_]?key|key|token|secret|password|credential|credentials)$|[-_](token|secret|password|key)$|(apikey|token|secret|password)$/i;

export type LoadedSettings = {
  settings: Settings | null;
  /** Absolute path of the file that loaded, for `/status`. */
  file: string | null;
  warnings: string[];
};

export type SettingsDocument = {
  file: string;
  contents: string | null;
  raw: Record<string, unknown>;
};

/** `config.json` under the given Cooper home anchor. */
export function userConfigFile(home: string = cooperHome()): string {
  return path.join(home, "config.json");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Collect unknown key paths so typos warn instead of silently doing nothing. */
function collectUnknownKeys(
  raw: Record<string, unknown>,
  shape: ShapeNode,
  prefix = "",
): string[] {
  const unknown: string[] = [];
  const entries: Record<string, ShapeNode> = isDynamicShape(shape) ? {} : Array.isArray(shape)
    ? Object.fromEntries(shape.map((name) => [name, true]))
    : shape === true ? {} : shape;

  for (const key of Object.keys(raw)) {
    const full = prefix === "" ? key : `${prefix}.${key}`;
    if (isDynamicShape(shape)) {
      if (!isPlainObject(raw[key])) continue;
      unknown.push(...collectUnknownKeys(raw[key], shape.dynamic, full));
      continue;
    }
    const entry = entries[key];
    if (entry === undefined) {
      unknown.push(full);
    } else if (entry !== true && isPlainObject(raw[key])) {
      unknown.push(...collectUnknownKeys(raw[key], entry, full));
    }
  }
  return unknown;
}

function formatIssues(file: string, error: z.ZodError): string {
  const detail = error.issues
    .map((issue) => {
      const where = issue.path.join(".");
      return where === "" ? issue.message : `${where}: ${issue.message}`;
    })
    .join("; ");
  return `Invalid settings in ${file}: ${detail}`;
}

function readContents(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function readSettingsDocument(home?: string): SettingsDocument {
  const file = userConfigFile(home);
  const contents = readContents(file);
  if (contents === null) return { file, contents, raw: {} };

  let raw: unknown;
  try {
    // Strip a BOM so a Windows-saved file still parses.
    raw = JSON.parse(contents.replace(/^\uFEFF/, ""));
  } catch {
    // A parser error can quote the file contents, including credentials.
    throw new Error(`Invalid JSON in ${file}. Check the file's JSON syntax.`);
  }
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid settings in ${file}: expected a JSON object.`);
  }
  return { file, contents, raw };
}

export function parseSettings(values: Record<string, unknown>, file: string): LoadedSettings {
  const raw = { ...values };
  const warnings: string[] = [];

  if (Object.hasOwn(raw, "env")) {
    warnings.push(
      `${file}: "env" is no longer supported (ignored). Move COOPER_BASE_URL and ` +
        "COOPER_API_KEY to the top-level baseURL and apiKey fields.",
    );
    delete raw.env;
  }

  for (const [key, message] of [
    ["shellSandbox", "the Linux shell sandbox was removed; commands run as the host user"],
    ["linuxNetworkWorkspaces", "shell commands now use the host network; use permission rules for web tools"],
  ] as const) {
    if (Object.hasOwn(raw, key)) {
      warnings.push(`${file}: "${key}" is no longer supported (ignored). ${message}.`);
      delete raw[key];
    }
  }

  if (raw.mode === "auto") {
    warnings.push(
      `${file}: mode "auto" is no longer a valid default (ignored). ` +
        "Use --mode auto or /auto in the TUI.",
    );
    delete raw.mode;
  }

  // Retired sera/cher/thr keys are ignored with an explicit warning instead of
  // failing strictObject parsing or being guessed into fast/pro. They must be
  // stripped before collectUnknownKeys and settingsSchema run.
  if (isPlainObject(raw.modelTiers)) {
    const tiers = { ...raw.modelTiers };
    const retired = Object.keys(tiers).filter((key) => isLegacyModelTier(key));
    if (retired.length > 0) {
      for (const key of retired) delete tiers[key];
      raw.modelTiers = tiers;
      warnings.push(
        `${file}: modelTiers.${retired.join(", modelTiers.")} ${retired.length === 1 ? "is" : "are"} retired (ignored). ` +
          'Use "fast" and "pro" keys and /fast or /pro; until renamed, Cooper falls back to the top-level model.',
      );
    }
  }
  if (isLegacyModelTier(raw.defaultTier)) {
    warnings.push(
      `${file}: defaultTier "${raw.defaultTier}" is retired (ignored); the default tier is now "fast". ` +
        'Use "fast" or "pro".',
    );
    delete raw.defaultTier;
  }

  // Normalize legacy single-model overrides into auxiliary.tasks.* while keeping
  // the legacy fields readable for compatibility. Explicit new keys win.
  const explicitTaskModel = (task: "review" | "summary"): boolean =>
    isPlainObject(values.auxiliary) && isPlainObject(values.auxiliary.tasks) &&
    isPlainObject(values.auxiliary.tasks[task]) && values.auxiliary.tasks[task].model !== undefined;

  const mergeTaskModel = (task: "review" | "summary", model: string): void => {
    const aux = isPlainObject(raw.auxiliary) ? { ...raw.auxiliary } : {};
    const tasks = isPlainObject(aux.tasks) ? { ...aux.tasks } : {};
    const existing = isPlainObject(tasks[task]) ? { ...tasks[task] } : {};
    tasks[task] = { ...existing, model: { model } };
    aux.tasks = tasks;
    raw.auxiliary = aux;
  };

  if (typeof raw.reviewModel === "string" && raw.reviewModel.trim() !== "") {
    const legacy = raw.reviewModel.trim();
    if (explicitTaskModel("review")) {
      warnings.push(
        `${file}: reviewModel is ignored because auxiliary.tasks.review.model is set. Remove reviewModel.`,
      );
    } else {
      mergeTaskModel("review", legacy);
      warnings.push(
        `${file}: reviewModel is deprecated; migrated to auxiliary.tasks.review.model for this run. ` +
          "Move it to auxiliary.tasks.review.model in config.json.",
      );
    }
  }

  if (isPlainObject(raw.context) && typeof raw.context.summaryModel === "string" &&
      raw.context.summaryModel.trim() !== "") {
    const legacy = raw.context.summaryModel.trim();
    if (explicitTaskModel("summary")) {
      warnings.push(
        `${file}: context.summaryModel is ignored because auxiliary.tasks.summary.model is set. Remove context.summaryModel.`,
      );
    } else {
      mergeTaskModel("summary", legacy);
      warnings.push(
        `${file}: context.summaryModel is deprecated; migrated to auxiliary.tasks.summary.model for this run. ` +
          "Move it to auxiliary.tasks.summary.model in config.json.",
      );
    }
  }

  for (const key of Object.keys(raw)) {
    if (key !== "apiKey" && SECRET_KEY.test(key)) {
      warnings.push(
        `${file}: "${key}" looks like a secret (ignored). Use "apiKey" for the provider key.`,
      );
      delete raw[key];
    }
  }

  // Unknown keys only warn: the schema strips them (and any unknown nested
  // keys) on parse, so a typo never changes behaviour but is still visible.
  for (const key of collectUnknownKeys(raw, KNOWN_SHAPE)) {
    warnings.push(`${file}: unknown setting "${key}" (ignored).`);
  }

  if (raw.webSearch !== undefined && !webSearchSchema.safeParse(raw.webSearch).success) {
    warnings.push(`${file}: invalid webSearch configuration (search disabled). Expected false or provider "tavily" with an optional apiKeyEnv variable name.`);
    raw.webSearch = false;
  }

  const parsed = settingsSchema.safeParse(raw);
  if (!parsed.success) throw new Error(formatIssues(file, parsed.error));
  validateAuxiliaryReferences(parsed.data.auxiliary, file);
  return { settings: parsed.data, file, warnings };
}

function failAuxiliary(file: string, field: string, detail: string): never {
  throw new Error(`Invalid settings in ${file}: ${field}: ${detail}`);
}

export function validateAuxiliaryReferences(
  aux: { connections?: Record<string, { protocol: string; baseURL: string }>; model?: AuxiliarySettings["model"]; tasks?: AuxiliarySettings["tasks"] } | undefined,
  file: string,
): void {
  if (!aux) return;
  const connections = aux.connections ?? {};
  for (const name of Object.keys(connections)) {
    if (name === "primary" || name === "auxiliary") {
      failAuxiliary(file, `auxiliary.connections.${name}`, "reserved connection name; omit connection to reference the primary connection.");
    }
    const baseURL = connections[name]!.baseURL;
    if (!URL.canParse(baseURL) || !["http:", "https:"].includes(new URL(baseURL).protocol)) {
      failAuxiliary(file, `auxiliary.connections.${name}.baseURL`, "must be an absolute HTTP or HTTPS URL.");
    }
  }

  const checkTarget = (value: AuxiliaryTaskTargetSetting | AuxiliarySharedModelSetting | undefined, field: string) => {
    if (typeof value !== "object" || value === null) return;
    if (value.connection !== undefined && !Object.hasOwn(connections, value.connection)) {
      failAuxiliary(file, `${field}.connection`, `unknown auxiliary connection "${value.connection}". Define it in auxiliary.connections.`);
    }
  };

  checkTarget(aux.model, "auxiliary.model");
  for (const task of ["title", "summary", "review"] as const) {
    const target = aux.tasks?.[task]?.model;
    checkTarget(target, `auxiliary.tasks.${task}.model`);
    if (target === "auxiliary" && aux.model === undefined) {
      failAuxiliary(file, `auxiliary.tasks.${task}.model`, '"auxiliary" is selected but auxiliary.model is not configured.');
    }
  }
}

/**
 * Reads `config.json`. A missing file is normal (a fresh install has none);
 * malformed files are hard errors so a typo never silently changes behaviour.
 */
export function loadSettings(
  options: { home?: string } = {},
): LoadedSettings {
  const { file, contents, raw } = readSettingsDocument(options.home);
  return contents === null
    ? { settings: null, file: null, warnings: [] }
    : parseSettings(raw, file);
}

/** Replace the file after flushing the new contents and checking for concurrent edits. */
export function writeSettingsDocument(
  document: SettingsDocument,
  values: Record<string, unknown>,
): string {
  const { file, contents } = document;
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.config-${randomUUID()}.tmp`);
  const descriptor = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(descriptor, `${JSON.stringify(values, null, 2)}\n`);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    if (readContents(file) !== contents) {
      throw new Error("config.json changed. Reopen the configuration editor and try again.");
    }
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // Preserve the original write or rename error.
    }
    throw error;
  }
  return file;
}
