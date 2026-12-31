import {
  AnthropicProvider,
  OpenAICompatibleProvider,
  OpenAIResponsesProvider,
  type Provider,
} from "@cooper/core";
import type { Config, ProtocolKind } from "./config.js";

/** Run synchronous SDK construction without ambient OpenAI/Anthropic environment overrides. */
function withIsolatedSdkEnvironment<T>(protocol: ProtocolKind, build: () => T): T {
  const prefix = protocol === "anthropic-messages" ? "ANTHROPIC_" : "OPENAI_";
  const sdkEnvironment = Object.entries(process.env).filter(
    ([name]) => name.toUpperCase().startsWith(prefix),
  );
  try {
    for (const [name] of sdkEnvironment) delete process.env[name];
    return build();
  } finally {
    for (const [name, value] of sdkEnvironment) {
      if (value !== undefined) process.env[name] = value;
    }
  }
}

/** Builds the adapter for the effective provider settings. */
export function createProvider(
  config: Config,
  options: { allowLegacyThinking?: boolean } = {},
): Provider {
  return withIsolatedSdkEnvironment(config.protocol, () => {
    const modelOptions = config.modelSelection?.tier &&
      (!config.tierFallback || config.modelSnapshot === true)
      ? config.modelSelection : undefined;
    const fallback = config.modelTiers?.fallback;
    if (config.protocol === "anthropic-messages") {
      return new AnthropicProvider({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        maxTokens: fallback?.maxOutputTokens ?? config.maxOutputTokens,
        modelOptions,
        allowLegacyThinking: options.allowLegacyThinking,
      });
    }
    if (config.protocol === "openai-responses") {
      return new OpenAIResponsesProvider({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        maxOutputTokens: fallback ? fallback.maxOutputTokens
          : config.sources.maxOutputTokens === "config" ? config.maxOutputTokens : undefined,
        modelOptions,
        requestReasoningSummary: config.showReasoning,
      });
    }
    return new OpenAICompatibleProvider({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      modelOptions: modelOptions ?? (config.context.maxOutputTokens ? config.modelSelection : undefined),
      imageInput: config.modelSelection?.imageInput === true,
    });
  });
}

/**
 * Builds a provider for an auxiliary connection tuple. Never bakes in `modelOptions`,
 * `requestReasoningSummary`, or `imageInput`: auxiliary requests carry their own
 * explicit per-request parameters and are pure text.
 */
export function createAuxiliaryConnectionProvider(connection: {
  protocol: ProtocolKind;
  baseURL: string;
  apiKey: string;
}): Provider {
  return withIsolatedSdkEnvironment(connection.protocol, () => {
    if (connection.protocol === "anthropic-messages") {
      return new AnthropicProvider({
        apiKey: connection.apiKey,
        baseURL: connection.baseURL,
      });
    }
    if (connection.protocol === "openai-responses") {
      return new OpenAIResponsesProvider({
        apiKey: connection.apiKey,
        baseURL: connection.baseURL,
      });
    }
    return new OpenAICompatibleProvider({
      apiKey: connection.apiKey,
      baseURL: connection.baseURL,
    });
  });
}
