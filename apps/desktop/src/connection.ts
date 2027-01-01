import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isModelTier, modelTierNames, type ModelTier } from "@cooper/core";
import {
  IncompleteConfigError, mergeOnboardingConfig, parseSettings, providerProtocols,
  readSettingsDocument, resolveConfig, selectModelTier, userConfigFile,
  type Settings, type SettingsDocument,
} from "@cooper/host";
import { collectConfigSecrets, extractConfigIssues, redactConfigSecrets, redactValidationErrorText } from "./config-recovery.js";
import type { ConfigFieldIssue, ConnectionStatus } from "./ipc.js";

const tierNames = Object.keys(modelTierNames) as ModelTier[];

export type ExtensionWarningSource = {
  mcpWarnings: string[];
  skillWarnings: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extracts non-secret prefill values from raw JSON when schema parsing fails. */
function settingsFromRaw(raw: Record<string, unknown>): Settings {
  const protocol = providerProtocols.find((candidate) => candidate === raw.protocol);
  const baseURL = typeof raw.baseURL === "string" && raw.baseURL.trim() ? raw.baseURL.trim() : undefined;
  const model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined;
  const apiKey = typeof raw.apiKey === "string" && raw.apiKey.trim() ? raw.apiKey.trim() : undefined;
  return {
    ...(protocol ? { protocol } : {}),
    ...(baseURL ? { baseURL } : {}),
    ...(model ? { model } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

export class DesktopConnection {
  private edit?: { revision: string; document: SettingsDocument; settings: Settings };

  constructor(
    private readonly home?: string,
    private readonly extensionWarnings: () => ExtensionWarningSource = () => ({ mcpWarnings: [], skillWarnings: [] }),
  ) {}

  /**
   * Read-only load pipeline shared by opening model settings and the
   * "Reload from disk" action. Never writes config.json and never returns raw
   * file contents, native SyntaxError messages, or apiKey values to the renderer.
   */
  read(currentTier?: string | null): ConnectionStatus {
    this.edit = undefined;
    const file = userConfigFile(this.home);
    const extension = this.extensionWarnings();

    let document: SettingsDocument;
    try {
      document = readSettingsDocument(this.home);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "";
      const reason: "syntax" | "not-object" | "read" = detail.startsWith("Invalid JSON in ")
        ? "syntax"
        : detail.startsWith("Invalid settings in ") && detail.endsWith("expected a JSON object.")
          ? "not-object"
          : "read";
      const message = reason === "syntax"
        ? "config.json is not valid JSON syntax."
        : reason === "not-object"
          ? "config.json must contain a JSON object at the top level."
          : "config.json could not be read.";
      // Never surface native fs/JSON parser text: it may quote paths or file contents.
      return {
        kind: "invalid-json", file, fileExists: existsSync(file), reason, message,
        settingsWarnings: [],
        mcpWarnings: extension.mcpWarnings.map((w) => redactConfigSecrets(w, [])),
        skillWarnings: extension.skillWarnings.map((w) => redactConfigSecrets(w, [])),
      };
    }

    const secrets = collectConfigSecrets(document.raw);
    const mcpWarnings = extension.mcpWarnings.map((w) => redactConfigSecrets(w, secrets));
    const skillWarnings = extension.skillWarnings.map((w) => redactConfigSecrets(w, secrets));

    try {
      const loaded = parseSettings(document.raw, document.file);
      let kind: "ready" | "incomplete" = "ready";
      let activeTier: ModelTier | null = null;
      let activeModel = "";
      let hasTiers = false;
      let settingsWarnings = loaded.warnings;
      try {
        const base = resolveConfig(loaded, { home: this.home });
        settingsWarnings = base.settingsWarnings;
        hasTiers = Boolean(base.modelTiers &&
          (Object.keys(base.modelTiers.entries).length > 0 || base.modelTiers.defaultTier !== undefined));
        const selected = selectModelTier(base, currentTier !== undefined ? currentTier : undefined);
        activeTier = isModelTier(selected.modelSelection?.tier) ? selected.modelSelection.tier : null;
        activeModel = selected.model;
      } catch (error) {
        if (!(error instanceof IncompleteConfigError)) {
          return this.invalidSchema(document, loaded.settings ?? undefined, loaded.warnings, error, mcpWarnings, skillWarnings);
        }
        kind = "incomplete";
        settingsWarnings = [...error.warnings];
      }
      const settings = loaded.settings ?? {};
      const { protocol, baseURL, model, apiKey } = settings;
      const revision = randomUUID();
      this.edit = { revision, document, settings };
      return {
        kind, revision, file: document.file, fileExists: document.contents !== null,
        fields: { protocol, baseURL, model: activeModel || model },
        hasKey: apiKey !== undefined, activeTier, activeModel: activeModel || (model ?? ""), hasTiers,
        settingsWarnings: settingsWarnings.map((w) => redactConfigSecrets(w, secrets)),
        mcpWarnings, skillWarnings,
      };
    } catch (error) {
      return this.invalidSchema(document, undefined, [], error, mcpWarnings, skillWarnings);
    }
  }

  private invalidSchema(
    document: SettingsDocument,
    parsed: Settings | undefined,
    warnings: readonly string[],
    error: unknown,
    mcpWarnings: string[],
    skillWarnings: string[],
  ): ConnectionStatus {
    const raw = document.raw;
    const secrets = collectConfigSecrets(raw);
    const settings = parsed ?? settingsFromRaw(raw);
    const rawTiers = isRecord(raw.modelTiers) ? raw.modelTiers : undefined;
    const hasTiers = settings.modelTiers
      ? Boolean(Object.keys(settings.modelTiers).length > 0 || settings.defaultTier !== undefined)
      : Boolean(rawTiers && (rawTiers.fast !== undefined || rawTiers.pro !== undefined)) ||
        raw.defaultTier === "fast" || raw.defaultTier === "pro";
    const issues: ConfigFieldIssue[] = extractConfigIssues(error, document.file, secrets);
    const revision = randomUUID();
    this.edit = { revision, document, settings };
    return {
      kind: "invalid-schema",
      revision,
      file: document.file,
      fileExists: document.contents !== null,
      fields: { protocol: settings.protocol, baseURL: settings.baseURL, model: settings.model },
      hasKey: typeof raw.apiKey === "string" && raw.apiKey.trim().length > 0,
      activeTier: null,
      activeModel: settings.model ?? "",
      hasTiers,
      issues,
      settingsWarnings: warnings.map((w) => redactConfigSecrets(w, secrets)),
      mcpWarnings,
      skillWarnings,
    };
  }

  prepare(revision: unknown, value: unknown) {
    try {
      return this.prepareChecked(revision, value);
    } catch (error) {
      const secrets = collectConfigSecrets(this.edit?.document.raw);
      if (isRecord(value)) {
        secrets.push(...collectConfigSecrets({ apiKey: value.apiKey }));
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(redactValidationErrorText(message, secrets));
    }
  }

  private prepareChecked(revision: unknown, value: unknown) {
    const edit = this.edit;
    if (!edit || revision !== edit.revision) throw new Error("Reopen model settings and try again.");
    const { document, settings } = edit;
    if (typeof value !== "object" || value === null) throw new Error("Enter the model connection settings.");
    const input = value as Record<string, unknown>;
    const protocol = providerProtocols.find((candidate) => candidate === input.protocol);
    const model = typeof input.model === "string" ? input.model.trim() : "";
    const baseURL = typeof input.baseURL === "string" ? input.baseURL.trim() : "";
    if (!protocol || !model || !baseURL) throw new Error("Enter a protocol, API address, and model ID.");
    const endpoint = URL.parse(baseURL);
    if (!endpoint || (endpoint.protocol !== "http:" && endpoint.protocol !== "https:")) {
      throw new Error("Enter an absolute HTTP or HTTPS API address.");
    }
    const newKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    const sameEndpoint = protocol === settings.protocol && baseURL === settings.baseURL;
    const apiKey = newKey || (sameEndpoint ? settings.apiKey : undefined);
    if (!apiKey) {
      throw new Error(settings.apiKey ? "Enter an API key for this protocol and address." : "Enter an API key.");
    }
    const rawTier = input.tier;
    if (rawTier !== undefined && rawTier !== null && !tierNames.includes(rawTier as ModelTier)) {
      throw new Error("Unsupported model tier.");
    }
    const tier = rawTier === null ? null : rawTier as ModelTier | undefined;
    const values = mergeOnboardingConfig(document.raw, { protocol, model, baseURL, apiKey });
    if (tier !== undefined && tier !== null) {
      const rawTiers = (typeof document.raw.modelTiers === "object" && document.raw.modelTiers !== null
        ? document.raw.modelTiers : {}) as Record<string, unknown>;
      const previousEntry = (typeof rawTiers[tier] === "object" && rawTiers[tier] !== null
        ? rawTiers[tier] : {}) as Record<string, unknown>;
      values.model = settings.model ?? model;
      values.modelTiers = { ...rawTiers, [tier]: { ...previousEntry, model } };
    }
    const config = resolveConfig(parseSettings(values, document.file), { home: this.home });
    selectModelTier(config, tier !== undefined ? tier : undefined);
    return { document, values, config, tier };
  }
}
