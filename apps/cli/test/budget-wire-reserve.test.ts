import { afterEach, describe, expect, it, vi } from "vitest";
import {
  contextInputBudget,
  contextInputLimit,
  estimateContextTokens,
  prepareContext,
  resolveContextConfig,
  type Message,
  type ModelSelection,
  type Provider,
  type Tool,
} from "@cooper/core";
import {
  compactForModel,
  createProvider,
  modelBudget,
  needsResumeBudgetCheck,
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
  it("caps non-tier Anthropic budget maxOutputTokens at 25% window on 200k (budget 150,000, limit 138,000) without changing max_tokens fields", () => {
    const config = makeConfig(baseRaw("anthropic-messages", { context: { window: 200_000 } }));
    expect(config.modelSelection?.tier).toBeNull();
    // Budget-side maxOutputTokens is min(64,000, 25% * 200,000) = 50,000; wire-facing fields stay 64,000.
    expect(config.context.maxOutputTokens).toBe(50_000);
    expect(config.modelSelection?.maxOutputTokens).toBe(64_000);
    expect(config.maxOutputTokens).toBe(64_000);
    expect(config.context.reserveOutputTokens).toBe(16_384);

    const provider = createProvider(config);
    const messages = [{ role: "user" as const, content: "Hello budget" }];
    const budget = modelBudget(config, messages, [] as Tool[], provider);
    expect(budget.context.maxOutputTokens).toBe(50_000);
    expect(contextInputBudget(budget.context)).toBe(150_000); // 200,000 - max(16,384, 50,000)
    expect(budget.limit).toBe(138_000); // floor(150,000 * 0.92)
    expect(contextInputLimit(budget.context)).toBe(138_000);
    expect(Math.floor(contextInputBudget(budget.context) * budget.context.hardLimit)).toBe(138_000);
    expect(config.modelSelection?.inputLimit).toBe(138_000);
    // runAgent receives config.context as contextBudget; resolveContextConfig keeps the same reserve.
    const runContext = resolveContextConfig(config.context);
    expect(runContext.maxOutputTokens).toBe(50_000);
    expect(contextInputBudget(runContext)).toBe(150_000);

    // Configured modelTiers keep experimental=true even when explicitly selecting base (null):
    // the experimental branch keeps base.maxOutputTokens unchanged per boundary.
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

    // Explicit reserveOutputTokens 30,000 heuristic vs budget-capped maxOutputTokens min(64,000, 50,000) = 50,000.
    const smallReserve = makeConfig(baseRaw("anthropic-messages", {
      context: { window: 200_000, reserveOutputTokens: 30_000 },
    }));
    const smallReserveContext = resolveContextConfig(smallReserve.context);
    expect(Math.max(
      Math.min(smallReserveContext.reserveOutputTokens, Math.floor(200_000 * 0.25)),
      smallReserveContext.maxOutputTokens ?? 0,
    )).toBe(50_000);

    // Larger explicit reserveOutputTokens above the wire cap still wins via the existing heuristic formula.
    const largeReserve = makeConfig(baseRaw("anthropic-messages", {
      context: { window: 1_000_000, reserveOutputTokens: 80_000 },
    }));
    const largeReserveBudget = modelBudget(largeReserve, [], [], createProvider(largeReserve));
    expect(contextInputBudget(largeReserveBudget.context)).toBe(920_000); // 1,000,000 - max(80,000, 64,000)
    expect(largeReserveBudget.limit).toBe(846_400); // floor(920,000 * 0.92)

    // On a 1,048,576 window the 25% budget cap (262,144) exceeds 64,000, so full 64,000 is deducted.
    const wideWindow = makeConfig(baseRaw("anthropic-messages", { context: { window: 1_048_576 } }));
    const wideBudget = modelBudget(wideWindow, [], [], createProvider(wideWindow));
    expect(wideBudget.context.maxOutputTokens).toBe(64_000);
    expect(contextInputBudget(wideBudget.context)).toBe(984_576); // 1,048,576 - 64,000
    expect(wideBudget.limit).toBe(905_809); // floor(984,576 * 0.92)
    expect(wideWindow.modelSelection?.inputLimit).toBe(905_809);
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

describe("non-tier Anthropic small-window budget cap", () => {
  function smallWindowConfig(window: number, reserveOutputTokens?: number): Config {
    return makeConfig(baseRaw("anthropic-messages", {
      context: { window, ...(reserveOutputTokens === undefined ? {} : { reserveOutputTokens }) },
    }));
  }

  it("caps budget maxOutputTokens at 25% window on small windows (exact usable/inputLimit values, matching pre-PR defaults)", () => {
    const cases = [
      { window: 32_768, reserve: undefined, expectedMaxOut: 8_192, expectedUsable: 24_576, expectedLimit: 22_609 },
      { window: 65_536, reserve: undefined, expectedMaxOut: 16_384, expectedUsable: 49_152, expectedLimit: 45_219 },
      { window: 42_460, reserve: 8_192, expectedMaxOut: 10_615, expectedUsable: 31_845, expectedLimit: 29_297 },
    ] as const;
    for (const item of cases) {
      const config = smallWindowConfig(item.window, item.reserve);
      expect(config.context.maxOutputTokens).toBe(item.expectedMaxOut);
      // Wire-facing selection and top-level maxOutputTokens stay uncapped at 64,000.
      expect(config.modelSelection?.maxOutputTokens).toBe(64_000);
      const provider = createProvider(config);
      const budget = modelBudget(config, [], [], provider);
      expect(contextInputBudget(budget.context)).toBe(item.expectedUsable);
      expect(budget.limit).toBe(item.expectedLimit);
      expect(config.modelSelection?.inputLimit).toBe(item.expectedLimit);
    }

    // Default small-window inputLimit equals pre-PR (origin/main) reserve-only formula -> no resume false positive.
    for (const window of [32_768, 65_536]) {
      const prePrInputLimit = contextInputLimit(resolveContextConfig({ window, reserveOutputTokens: 16_384 }));
      const config = smallWindowConfig(window);
      expect(config.modelSelection?.inputLimit).toBe(prePrInputLimit);
      const saved: ModelSelection = { tier: null, model: config.model, contextWindow: window, inputLimit: prePrInputLimit };
      expect(needsResumeBudgetCheck(config, saved)).toBe(false);
    }
  });

  it("applies the 25% budget cap in snapshotOnly fallback when snapshot maxOutputTokens is omitted, and respects explicit snapshot maxOutputTokens", () => {
    const config = smallWindowConfig(32_768);
    const savedMissingCap: ModelSelection = { tier: "pro", model: "snap-model", contextWindow: 32_768, inputLimit: 0 };
    const fromSaved = selectModelTier(config, "pro", savedMissingCap);
    expect(fromSaved.modelSnapshot).toBe(true);
    expect(fromSaved.context.maxOutputTokens).toBe(8_192);
    expect(contextInputBudget(resolveContextConfig(fromSaved.context))).toBe(24_576);
    expect(fromSaved.modelSelection?.inputLimit).toBe(22_609);

    // Non-tier snapshot via !tiers branch also falls back to capped budget maxOutputTokens and matches pre-PR resume limit.
    const savedNonTier: ModelSelection = { tier: null, model: "snap-model", contextWindow: 32_768, inputLimit: 22_609 };
    const noTiersSnap = selectModelTier({ ...config, modelTiers: undefined }, undefined, savedNonTier);
    expect(noTiersSnap.context.maxOutputTokens).toBe(8_192);
    expect(noTiersSnap.modelSelection?.inputLimit).toBe(22_609);
    expect(needsResumeBudgetCheck(noTiersSnap, savedNonTier)).toBe(false);

    // Explicit snapshot maxOutputTokens still takes precedence in snapshotOnly per formula.
    const explicitSnap = selectModelTier(config, "pro", { ...savedMissingCap, maxOutputTokens: 4_096 });
    expect(explicitSnap.context.maxOutputTokens).toBe(4_096);
  });

  it.each([
    [32_768, undefined, ["prune"]],
    [65_536, undefined, []],
    [42_460, 8_192, ["prune"]],
  ] as const)("never truncates or collapses ~27k-token tool history to 2 messages on window %s (soft cap keeps history)", async (window, reserve, expectedKinds) => {
    const config = smallWindowConfig(window, reserve);
    const provider: Provider = {
      estimateInputTokens(request) {
        return estimateContextTokens(request.messages, request.tools);
      },
      async *stream() {
        yield { type: "done", finishReason: "stop", message: { role: "assistant", content: "ok", toolCalls: [] } };
      },
    };
    const makeHistory = (): Message[] => {
      const messages: Message[] = [{ role: "system", content: "You are a test agent." }];
      for (let i = 0; i < 20; i += 1) {
        messages.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "read", arguments: `{"path":"file-${i}.txt"}` }] });
        messages.push({ role: "tool", toolCallId: `c${i}`, content: `result-${i} ` + "x".repeat(4_800) });
      }
      messages.push({ role: "user", content: "Summarize what you found so far." });
      return messages;
    };

    const budget = modelBudget(config, [], [], provider);
    const usable = contextInputBudget(budget.context);
    const hardLimitTokens = usable * budget.context.hardLimit;
    const messages = makeHistory();
    const beforeEstimate = estimateContextTokens(messages, []);
    expect(beforeEstimate).toBe(27_243);
    if (window === 32_768) expect(beforeEstimate).toBeGreaterThan(hardLimitTokens);

    const actions = await prepareContext({
      messages, tools: [], provider, model: config.model,
      config: budget.context, summarizer: null, useProviderEstimate: true,
    });
    expect(actions.map((action) => action.action)).toEqual(expectedKinds);
    expect(actions.some((action) => action.action === "truncate")).toBe(false);
    // All 42 messages and all 20 tool result pairings survive (nothing cut down to 2 messages).
    expect(messages).toHaveLength(42);
    expect(messages.filter((message) => message.role === "tool")).toHaveLength(20);
    if (window === 32_768) {
      expect(estimateContextTokens(messages, [])).toBeLessThan(beforeEstimate);
      expect(estimateContextTokens(messages, [])).toBeLessThan(hardLimitTokens);
    }

    // requireFit path (compactForModel) succeeds on the ~27k tool history without `limit 0` or `Context exceeds`.
    const requireBudget = modelBudget(config, [], [], provider);
    const compacted = await compactForModel(config, provider, makeHistory(), requireBudget, new AbortController().signal, null);
    expect(compacted).toHaveLength(42);
    expect(estimateContextTokens(compacted, [])).toBeLessThanOrEqual(
      contextInputBudget(requireBudget.context) * requireBudget.context.hardLimit,
    );

    // Already-fitting small history passes requireFit unchanged without throwing.
    const fitting: Message[] = [
      { role: "user", content: "u".repeat(10_000) },
      { role: "assistant", content: "a".repeat(10_000) },
      { role: "user", content: "latest" },
    ];
    const fitBudget = modelBudget(config, fitting, [], provider);
    expect(fitBudget.limit).toBe(budget.limit);
    const fitResult = await compactForModel(config, provider, fitting, fitBudget, new AbortController().signal, null);
    expect(fitResult).toEqual(fitting);
  });
});

describe("wire request JSON stays byte-for-byte identical", () => {
  it.each([
    [
      "anthropic-messages default non-tier",
      baseRaw("anthropic-messages", { context: { window: 200_000 } }),
      '{"model":"test-model","max_tokens":64000,"messages":[{"role":"user","content":"Hello budget"}],"stream":true}',
      138_000,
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
