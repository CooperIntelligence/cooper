import { afterEach, describe, expect, it, vi } from "vitest";
import {
  contextInputBudget,
  contextInputLimit,
  resolveContextConfig,
  type Tool,
} from "@cooper/core";
import {
  createProvider,
  modelBudget,
  parseSettings,
  resolveConfig,
  selectModelTier,
  type Config,
} from "@cooper/host";

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeConfig(raw: Record<string, unknown>): Config {
  return resolveConfig(parseSettings(raw, "config.json"));
}

const baseRaw = (protocol: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  protocol,
  model: "test-model",
  baseURL: protocol === "anthropic-messages" ? "https://api.anthropic.com" : "https://api.openai.com/v1",
  apiKey: "sk-test-key",
  ...extra,
});

async function captureMainWireBody(config: Config): Promise<string> {
  const bodies: string[] = [];
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body));
    return new Response(JSON.stringify({ error: { message: "stop after capture" } }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const provider = createProvider(config);
  try {
    for await (const _event of provider.stream({
      model: config.model,
      messages: [{ role: "user", content: "Hello budget" }],
      tools: [],
    })) {
      // Consume stream so the request is dispatched.
    }
  } catch {
    // Expected 400 from the capture stub.
  }
  expect(bodies).toHaveLength(1);
  return bodies[0]!;
}

describe("non-tier Anthropic output reserve alignment", () => {
  it("reserves the actual 64,000 default max_tokens on non-tier Anthropic 200k budgets (modelBudget, inputLimit and hardLimit)", () => {
    const config = makeConfig(baseRaw("anthropic-messages", { context: { window: 200_000 } }));
    expect(config.modelSelection?.tier).toBeNull();
    expect(config.context.maxOutputTokens).toBe(64_000);
    expect(config.context.reserveOutputTokens).toBe(16_384);

    const provider = createProvider(config);
    const messages = [{ role: "user" as const, content: "Hello budget" }];
    const budget = modelBudget(config, messages, [] as Tool[], provider);
    expect(budget.context.maxOutputTokens).toBe(64_000);
    expect(contextInputBudget(budget.context)).toBe(136_000); // 200,000 - 64,000
    expect(budget.limit).toBe(125_120); // floor(136,000 * 0.92)
    expect(contextInputLimit(budget.context)).toBe(125_120);
    expect(Math.floor(contextInputBudget(budget.context) * budget.context.hardLimit)).toBe(125_120);
    expect(config.modelSelection?.inputLimit).toBe(125_120);
    // runAgent receives config.context as contextBudget; resolveContextConfig keeps the same reserve.
    const runContext = resolveContextConfig(config.context);
    expect(runContext.maxOutputTokens).toBe(64_000);
    expect(contextInputBudget(runContext)).toBe(136_000);

    // Switching away to a configured tier and back to non-tier preserves the aligned non-tier reserve.
    const tiered = selectModelTier(makeConfig(baseRaw("anthropic-messages", {
      context: { window: 200_000 },
      modelTiers: { fast: { model: "fast-model", maxOutputTokens: 16_000 } },
    })), null);
    expect(tiered.modelSelection?.tier).toBeNull();
    expect(tiered.context.maxOutputTokens).toBe(64_000);
    expect(modelBudget(tiered, messages, [], provider).limit).toBe(125_120);
    expect(tiered.modelSelection?.inputLimit).toBe(125_120);
  });

  it("uses explicit maxOutputTokens on both wire and budget reserve while honoring larger explicit reserveOutputTokens", () => {
    const explicitCap = makeConfig(baseRaw("anthropic-messages", {
      maxOutputTokens: 8_192,
      context: { window: 200_000, reserveOutputTokens: 4_096 },
    }));
    expect(explicitCap.context.maxOutputTokens).toBe(8_192);
    expect(explicitCap.context.reserveOutputTokens).toBe(4_096);
    const explicitBudget = modelBudget(explicitCap, [], [], createProvider(explicitCap));
    expect(contextInputBudget(explicitBudget.context)).toBe(191_808); // 200,000 - max(4,096, 8,192)
    expect(explicitBudget.limit).toBe(176_463); // floor(191,808 * 0.92)
    expect(explicitCap.modelSelection?.inputLimit).toBe(176_463);

    // Smaller explicit reserveOutputTokens never under-reserves below the wire generation cap.
    const smallReserve = makeConfig(baseRaw("anthropic-messages", {
      context: { window: 200_000, reserveOutputTokens: 30_000 },
    }));
    const smallReserveContext = resolveContextConfig(smallReserve.context);
    expect(Math.max(
      Math.min(smallReserveContext.reserveOutputTokens, Math.floor(200_000 * 0.25)),
      smallReserveContext.maxOutputTokens ?? 0,
    )).toBe(64_000);

    // Larger explicit reserveOutputTokens above the wire cap still wins via the existing heuristic formula.
    const largeReserve = makeConfig(baseRaw("anthropic-messages", {
      context: { window: 1_000_000, reserveOutputTokens: 80_000 },
    }));
    const largeReserveBudget = modelBudget(largeReserve, [], [], createProvider(largeReserve));
    expect(contextInputBudget(largeReserveBudget.context)).toBe(920_000); // 1,000,000 - max(80,000, 64,000)
    expect(largeReserveBudget.limit).toBe(846_400); // floor(920,000 * 0.92)
  });

  it("leaves configured tier and tier-fallback budget reserves matching their wire max_tokens", async () => {
    const tiered = makeConfig(baseRaw("anthropic-messages", {
      context: { window: 200_000 },
      modelTiers: {
        fast: { model: "fast-model", maxOutputTokens: 16_000 },
        pro: { model: "pro-model", maxOutputTokens: 32_000 },
      },
    }));
    // Tier branch keeps its own modelSelection maxOutputTokens untouched.
    expect(tiered.modelSelection?.tier).toBe("fast");
    expect(tiered.context.maxOutputTokens).toBe(16_000);
    const tierBudget = modelBudget(tiered, [], [], createProvider(tiered));
    // Existing max(heuristic, maxOutputTokens) formula keeps the larger default heuristic 16,384.
    expect(contextInputBudget(tierBudget.context)).toBe(183_616);
    expect(tierBudget.limit).toBe(168_926);
    expect(tiered.modelSelection?.inputLimit).toBe(168_926);

    // Fallback tier without a tier entry: wire omits modelOptions and uses constructor maxTokens (fallback 64,000).
    const onlyFast = makeConfig(baseRaw("anthropic-messages", {
      context: { window: 200_000 },
      modelTiers: { fast: { model: "fast-model", maxOutputTokens: 16_000 } },
    }));
    const tierFallback = selectModelTier(onlyFast, "pro");
    expect(tierFallback.tierFallback).toBe(true);
    expect(tierFallback.modelSelection?.tier).toBe("pro");
    expect(tierFallback.context.maxOutputTokens).toBe(64_000);
    expect(modelBudget(tierFallback, [], [], createProvider(tierFallback)).limit).toBe(125_120);

    // Confirm wire max_tokens equals budget reserve for both tier and tier-fallback Anthropic.
    const tierWire = JSON.parse(await captureMainWireBody(tiered)) as { max_tokens?: number };
    const fallbackWire = JSON.parse(await captureMainWireBody(tierFallback)) as { max_tokens?: number };
    expect(tierWire.max_tokens).toBe(16_000);
    expect(fallbackWire.max_tokens).toBe(64_000);
  });
});

describe("wire request JSON stays byte-for-byte identical", () => {
  it.each([
    [
      "anthropic-messages default non-tier",
      baseRaw("anthropic-messages", { context: { window: 200_000 } }),
      '{"model":"test-model","max_tokens":64000,"messages":[{"role":"user","content":"Hello budget"}],"stream":true}',
      125_120,
    ],
    [
      "openai-chat default non-tier",
      baseRaw("openai-chat", { context: { window: 200_000 } }),
      '{"model":"test-model","messages":[{"role":"user","content":"Hello budget"}],"stream":true,"stream_options":{"include_usage":true}}',
      168_926,
    ],
    [
      "openai-responses default non-tier",
      baseRaw("openai-responses", { context: { window: 200_000 } }),
      '{"model":"test-model","input":[{"type":"message","role":"user","content":"Hello budget"}],"stream":true,"store":false,"include":["reasoning.encrypted_content"]}',
      168_926,
    ],
    [
      "anthropic-messages explicit maxOutputTokens + reserveOutputTokens",
      baseRaw("anthropic-messages", { maxOutputTokens: 8_192, context: { window: 200_000, reserveOutputTokens: 4_096 } }),
      '{"model":"test-model","max_tokens":8192,"messages":[{"role":"user","content":"Hello budget"}],"stream":true}',
      176_463,
    ],
    [
      "openai-chat explicit maxOutputTokens still omits max_completion_tokens non-tier",
      baseRaw("openai-chat", { maxOutputTokens: 8_192, context: { window: 200_000, reserveOutputTokens: 4_096 } }),
      '{"model":"test-model","messages":[{"role":"user","content":"Hello budget"}],"stream":true,"stream_options":{"include_usage":true}}',
      180_231,
    ],
    [
      "openai-responses explicit maxOutputTokens",
      baseRaw("openai-responses", { maxOutputTokens: 8_192, context: { window: 200_000, reserveOutputTokens: 4_096 } }),
      '{"model":"test-model","input":[{"type":"message","role":"user","content":"Hello budget"}],"max_output_tokens":8192,"stream":true,"store":false,"include":["reasoning.encrypted_content"]}',
      180_231,
    ],
  ] as const)("sends baseline-identical body for %s", async (_label, raw, expectedBody, expectedLimit) => {
    const config = makeConfig(raw);
    const body = await captureMainWireBody(config);
    expect(body).toBe(expectedBody);
    const budget = modelBudget(config, [{ role: "user", content: "Hello budget" }], [], createProvider(config));
    expect(budget.limit).toBe(expectedLimit);
  });
});

describe("autoTitle settings and config resolution", () => {
  it("defaults autoTitle to true, accepts explicit boolean false without unknown-key warnings, and rejects non-booleans", () => {
    const defaultParsed = parseSettings(baseRaw("openai-chat"), "config.json");
    expect(defaultParsed.warnings).toEqual([]);
    const defaultConfig = resolveConfig(defaultParsed);
    expect(defaultConfig.autoTitle).toBe(true);
    expect(defaultConfig.sources.autoTitle).toBe("default");

    const disabledParsed = parseSettings(baseRaw("openai-chat", { autoTitle: false }), "config.json");
    expect(disabledParsed.settings?.autoTitle).toBe(false);
    expect(disabledParsed.warnings).toEqual([]);
    const disabledConfig = resolveConfig(disabledParsed);
    expect(disabledConfig.autoTitle).toBe(false);
    expect(disabledConfig.sources.autoTitle).toBe("config");
    // selectModelTier preserves autoTitle on tier and non-tier selections.
    expect(selectModelTier(disabledConfig).autoTitle).toBe(false);

    expect(() => parseSettings(baseRaw("openai-chat", { autoTitle: "no" }), "config.json")).toThrow(/autoTitle/);
  });
});
