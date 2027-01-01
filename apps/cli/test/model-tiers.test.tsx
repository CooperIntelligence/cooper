import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { z } from "zod";
import {
  createSession, loadSession, SessionWriter, type Message, type Provider,
} from "@cooper/core";
import { render } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app.js";
import { parseArgs } from "../src/args.js";
import { describeModel, resolveConfig, selectModelTier } from "@cooper/host";
import { runHeadless } from "../src/headless.js";
import { compactForModel, modelBudget } from "@cooper/host";
import { createProvider } from "@cooper/host";
import { parseSettings } from "@cooper/host";

const settings = {
  protocol: "openai-chat", model: "base-model", baseURL: "https://gateway.example/v1", apiKey: "key",
  context: { window: 1_000_000 },
  modelTiers: {
    pro: { model: "pro-model", maxOutputTokens: 16_000 },
    fast: { model: "fast-model", displayName: "Daily Flash", contextWindow: 256_000, maxOutputTokens: 16_000 },
  },
};
const parse = (input: Record<string, unknown> = settings) => resolveConfig(parseSettings(input, "config.json"));
const instructions = { text: "", sources: [] };
const noTools: [] = [];

afterEach(() => vi.unstubAllGlobals());

it("resolves fast default, pro override, base null, and missing tier fallbacks", () => {
  const config = parse();
  expect(config.model).toBe("fast-model");
  expect(config.modelSelection?.tier).toBe("fast");
  expect(config.modelSelection?.reasoningEffort).toBe("high");
  expect(config.modelSelection?.inputLimit).toBe(220_446);
  expect(describeModel(config)).toBe("Fast · Daily Flash (fast-model)");

  const pro = selectModelTier(config, "pro");
  expect(pro.model).toBe("pro-model");
  expect(pro.modelSelection?.reasoningEffort).toBe("high");
  expect(describeModel(pro)).toBe("Pro (pro-model)");

  expect(describeModel(selectModelTier(config, "fast"))).toBe("Fast · Daily Flash (fast-model)");
  expect(describeModel(selectModelTier({ ...config, modelTiers: { ...config.modelTiers!, entries: {} } }, "pro")))
    .toBe("Pro (fallback: base-model)");
  expect(selectModelTier(config, null).modelSelection?.tier).toBeNull();
  expect(selectModelTier(config, null).model).toBe("base-model");
  expect(parse({ ...settings, defaultTier: "pro" }).model).toBe("pro-model");
  expect(parse({ ...settings, modelTiers: { pro: settings.modelTiers.pro } }).model).toBe("base-model");
  expect(parse({ ...settings, modelTiers: {} }).modelSelection?.tier).toBeNull();
  expect(parse({ ...settings, modelTiers: {} }).model).toBe("base-model");

  expect(parseArgs(["--tier=fast", "-p", "test"]).tier).toBe("fast");
  expect(parseArgs(["--tier", "pro", "-p", "test"]).tier).toBe("pro");
  expect(() => parseArgs(["--tier", "sera"])).toThrow("Use fast, pro");
  expect(() => parseArgs(["--tier", "unknown"])).toThrow("Use fast, pro");
});

it("ignores retired modelTiers keys and defaultTier with warnings without guessing mappings", () => {
  const loaded = parseSettings({
    ...settings,
    modelTiers: {
      sera: { model: "legacy-sera" },
      cher: { model: "legacy-cher" },
      thr: { model: "legacy-thr" },
      pro: { model: "pro-kept" },
    },
    defaultTier: "cher",
  }, "config.json");
  expect(loaded.warnings.some((w) => w.includes("modelTiers.sera") && w.includes("retired"))).toBe(true);
  expect(loaded.warnings.some((w) => w.includes("defaultTier \"cher\"") && w.includes("retired"))).toBe(true);

  const config = resolveConfig(loaded, { showReasoning: false });
  expect(config.settingsWarnings.some((w) => w.includes("modelTiers.cher"))).toBe(true);
  // defaultTier "cher" was removed and "fast" is not configured -> fallback base-model.
  expect(config.model).toBe("base-model");
  expect(selectModelTier(config, "pro").model).toBe("pro-kept");

  const onlyProDefault = parse({
    ...settings,
    modelTiers: { pro: { model: "pro-only" }, sera: { model: "legacy-sera" } },
    defaultTier: "pro",
  });
  expect(onlyProDefault.model).toBe("pro-only");
});

it("drops the 256K floor, validates output < window, and defaults effort with safe fallback", () => {
  const smallWindow = parse({
    ...settings,
    context: { window: 128_000 },
    modelTiers: { fast: { model: "m-fast", contextWindow: 128_000, maxOutputTokens: 8_000 } },
  });
  expect(smallWindow.context.window).toBe(128_000);
  expect(smallWindow.model).toBe("m-fast");
  // Fallback window also < 256K works.
  expect(smallWindow.modelTiers?.fallback.contextWindow).toBe(128_000);

  expect(() => parse({ ...settings, modelTiers: { fast: { model: "m", contextWindow: 32_768, maxOutputTokens: 32_768 } } }))
    .toThrow(/maxOutputTokens.*less than/);
  expect(() => parse({ ...settings, modelTiers: { proo: {} } })).toThrow(/modelTiers/);
  expect(() => parse({ ...settings, modelTiers: { fast: {} } })).toThrow(/modelTiers.fast.model/);
  expect(() => parse({ ...settings, modelTiers: { fast: { model: "m", apiKey: "override" } } })).toThrow(/modelTiers.fast/);
  expect(() => parse({ ...settings, modelTiers: { fast: { model: "m", reasoningEffort: "bogus" } } }))
    .toThrow(/reasoningEffort/);

  // Explicit unsupported effort still fails hard at config load.
  expect(() => parse({
    ...settings, protocol: "anthropic-messages", baseURL: "https://api.anthropic.com",
    modelTiers: { fast: { model: "claude-sonnet-4-6", reasoningEffort: "none" } },
  })).toThrow(/reasoningEffort/);

  // Default "high" on an older Anthropic model that rejects effort falls back with a warning.
  const olderClaude = parse({
    ...settings, protocol: "anthropic-messages", baseURL: "https://api.anthropic.com",
    context: { window: 200_000 },
    modelTiers: { fast: { model: "claude-3-5-sonnet-latest" } },
  });
  expect(olderClaude.modelSelection?.reasoningEffort).toBeUndefined();
  expect(olderClaude.settingsWarnings.some((w) => w.includes("reasoningEffort default"))).toBe(true);
});

describe("tier and auxiliary wire parameters", () => {
  it.each([
    ["openai-chat", { reasoning_effort: "high", max_completion_tokens: 16_000 },
      { reasoning_effort: "low", max_completion_tokens: 4_096 }],
    ["openai-responses", { reasoning: { summary: "auto", effort: "high" }, max_output_tokens: 16_000 },
      { reasoning: { effort: "low" }, max_output_tokens: 4_096 }],
    ["anthropic-messages", { output_config: { effort: "high" }, max_tokens: 16_000 },
      { output_config: { effort: "low" }, max_tokens: 4_096 }],
  ] as const)("sends tier high effort on main turns and explicit low budget on purpose requests over %s", async (protocol, mainExpected, auxExpected) => {
    const config = parse({ ...settings, protocol, showReasoning: true });
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      new Response(JSON.stringify({ error: { message: "Unsupported request parameter", param: "test" } }), {
        status: 400, headers: { "Content-Type": "application/json" },
      }));
    vi.stubGlobal("fetch", fetch);
    const provider = createProvider(config);
    const run = async (body: Record<string, unknown>) => {
      await expect(async () => {
        for await (const _event of provider.stream({ messages: [{ role: "user", content: "test" }], tools: [], ...body } as never)) {
          // Consume the stream to send the request.
        }
      }).rejects.toThrow();
    };

    // 1. Main conversation turn: uses tier modelOptions (high effort, tier output cap).
    await run({ model: config.model });
    // 2. Same-model summary request: explicit low effort + explicit cap wins over modelOptions.
    await run({ model: config.model, purpose: "summary", reasoningEffort: "low", maxOutputTokens: 4_096 });
    // 3. Different-model review request: explicit params and NO showReasoning summary leak.
    await run({ model: "review-model", purpose: "review", reasoningEffort: "low", maxOutputTokens: 4_096 });

    const body = (index: number) => JSON.parse(String(fetch.mock.calls[index]?.[1]?.body)) as Record<string, any>;
    expect(body(0)).toMatchObject({ model: "fast-model", ...mainExpected });
    expect(body(1)).toMatchObject({ model: "fast-model", ...auxExpected });
    expect(body(2)).toMatchObject({ model: "review-model", ...auxExpected });
    expect(body(1).reasoning?.summary).toBeUndefined();
    expect(body(2).reasoning?.summary).toBeUndefined();
    if (protocol === "anthropic-messages") {
      // Auxiliary requests never force summarized display; adaptive models only think at explicit effort.
      expect(body(1).thinking?.display).toBeUndefined();
    }
  });

  it("explicit review effort override on createAutoReviewer reaches wire and defaults stay low", async () => {
    const requests: import("@cooper/core").ChatRequest[] = [];
    const fakeProvider: Provider = {
      async *stream(request) {
        requests.push(request);
        yield { type: "done" as const, finishReason: "stop", message: { content: '{"decision":"allow","reason":"ok"}', toolCalls: [] } };
      },
    };
    const { createAutoReviewer, execAction } = await import("@cooper/core");
    const reviewer = createAutoReviewer(fakeProvider, "review-model", { workspace: "/w", network: false, isolation: "none" });
    await reviewer({
      callId: "c1", toolName: "shell", summary: "s", input: { command: "ls" },
      action: execAction("ls", "/w", { analyzable: true, segments: ["ls"] }),
      messages: [], context: { root: "/w" },
    });
    expect(requests[0]).toMatchObject({
      model: "review-model", purpose: "review", reasoningEffort: "low", maxOutputTokens: 4_096, tools: [],
    });
  });
});

const history: Message[] = [
  { role: "user", content: "a".repeat(540_000) },
  { role: "assistant", content: "Prior work" },
  { role: "user", content: "b".repeat(540_000) },
  { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: "{}" }] },
  { role: "tool", toolCallId: "call-1", content: "source text" },
  { role: "assistant", content: "Last visible reply" },
];

it("keeps the final visible group on an irreducible transition", async () => {
  const config = parse();
  const messages: Message[] = [
    { role: "user", content: "x".repeat(1_080_000) },
    { role: "user", content: "mode notice", runtime: "permission-mode" },
  ];
  const provider: Provider = { async *stream() { throw new Error("summary unavailable"); } };
  const budget = modelBudget(config, messages, noTools, provider);
  await expect(compactForModel(config, provider, messages, budget, new AbortController().signal))
    .rejects.toThrow("Context exceeds");
  expect(messages[0]?.content).toHaveLength(1_080_000);
});

it("recovers the last complete tier and transcript after an interrupted checkpoint append", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-model-checkpoint-"));
  try {
    const small = parse().modelSelection!;
    const large = selectModelTier(parse(), "pro").modelSelection!;
    const session = createSession({ cwd: root, model: large.model, home: root });
    expect(session.appendModelSelection(large)).toBeNull();
    expect(session.appendMessage({ role: "user", content: "Before" })).toBeNull();
    fs.appendFileSync(session.file, '{"type":"checkpoint","action":"model-switch","messages":[');
    const loaded = loadSession(session.file);
    expect(loaded.modelSelection?.tier).toBe("pro");
    expect(loaded.messages).toEqual([{ role: "user", content: "Before" }]);
    expect(loaded.integrity.cutTail).toMatchObject({ kind: "torn-tail" });
    const writer = SessionWriter.from(loaded);
    expect(writer.recover(loaded)).toBeNull();
    expect(writer.appendCheckpoint("model-switch", [{ role: "user", content: "After" }], undefined, small)).toBeNull();
    expect(loadSession(session.file)).toMatchObject({
      modelSelection: { tier: "fast", model: "fast-model" }, messages: [{ role: "user", content: "After" }],
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("session JSONL modelSelection compatibility", () => {
  // Exact schema shape used by pre-fast/pro binaries (non-strict z.object, sera/cher/thr enum).
  const legacySelectionSchema = z.object({
    tier: z.enum(["sera", "cher", "thr"]).nullable(),
    model: z.string().min(1),
    reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
    contextWindow: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive().optional(),
    inputLimit: z.number().int().nonnegative(),
    imageInput: z.boolean().optional(),
  });

  it("writes tier:null + tierId so old schema validation accepts records without dropping checkpoints", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-model-storage-"));
    try {
      const writer = SessionWriter.create({ cwd: root, home: root, model: "fast-model", version: 3 });
      writer.close();
      const reopened = SessionWriter.from(loadSession(writer.file), { writeV2: true });
      const fast = parse().modelSelection!;
      const pro = selectModelTier(parse(), "pro").modelSelection!;
      expect(reopened.appendModelSelection(fast)).toBeNull();
      reopened.appendMessage({ role: "user", content: "keep me" });
      expect(reopened.appendCheckpoint("model-switch", [{ role: "user", content: "keep me" }], undefined, pro)).toBeNull();
      reopened.close();

      const lines = fs.readFileSync(writer.file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      const modelRow = lines.find((l) => l.type === "model-selection")!;
      const checkpointRow = lines.filter((l) => l.type === "checkpoint").at(-1)!;

      expect(modelRow.selection).toMatchObject({ tier: null, tierId: "fast", model: "fast-model" });
      expect((checkpointRow.modelSelection as Record<string, unknown>)).toMatchObject({ tier: null, tierId: "pro", model: "pro-model" });
      expect(legacySelectionSchema.safeParse(modelRow.selection).success).toBe(true);
      expect(legacySelectionSchema.safeParse(checkpointRow.modelSelection).success).toBe(true);

      const loaded = loadSession(writer.file);
      expect(loaded.modelSelection).toMatchObject({ tier: "pro", model: "pro-model" });
      expect(loaded.integrity.skippedRecords).toBe(0);
      expect(loaded.messages.map((m) => m.content)).toEqual(["keep me"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("restores legacy sera/cher snapshots from session JSONL without dropping checkpoint or guessing fast/pro", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-model-legacy-"));
    try {
      const writer = SessionWriter.create({ cwd: root, home: root, model: "legacy-base", version: 3 });
      writer.close();
      // Append raw records exactly as a pre-two-tier binary would have written them.
      const rawRows = [
        { type: "message", at: new Date().toISOString(), message: { role: "user", content: "before switch" } },
        {
          type: "checkpoint", at: new Date().toISOString(), action: "model-switch",
          messages: [{ role: "user", content: "checkpoint body" }],
          modelSelection: { tier: "cher", model: "legacy-small", reasoningEffort: "low", contextWindow: 128_000, maxOutputTokens: 8_000, inputLimit: 95_000 },
        },
        { type: "message", at: new Date().toISOString(), message: { role: "user", content: "after switch" } },
      ];
      fs.appendFileSync(writer.file, rawRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

      const loaded = loadSession(writer.file);
      expect(loaded.integrity.skippedRecords).toBe(0);
      expect(loaded.messages.map((m) => m.content)).toEqual(["checkpoint body", "after switch"]);
      expect(loaded.modelSelection).toMatchObject({ tier: "cher", model: "legacy-small", contextWindow: 128_000 });

      // Restore with snapshot: model/window/output/effort all come from the saved snapshot, not fast/pro.
      const restored = selectModelTier(parse(), loaded.modelSelection!.tier, loaded.modelSelection);
      expect(restored.model).toBe("legacy-small");
      expect(restored.context.window).toBe(128_000);
      expect(restored.modelSelection).toMatchObject({
        model: "legacy-small", contextWindow: 128_000, maxOutputTokens: 8_000, reasoningEffort: "low", tier: "cher",
      });
      expect(restored.modelSnapshot).toBe(true);

      // Saving selection back writes legacy-safe tier:null + tierId for the snapshot label,
      // so old binaries strip tierId and new binaries keep resolving the snapshot label.
      const w = SessionWriter.from(loaded, { writeV2: true });
      expect(w.appendModelSelection(restored.modelSelection!)).toBeNull();
      w.close();
      const after = loadSession(writer.file);
      expect(after.integrity.skippedRecords).toBe(0);
      expect(after.modelSelection).toMatchObject({ tier: "cher", model: "legacy-small" });
      const lastLine = JSON.parse(fs.readFileSync(writer.file, "utf8").trim().split("\n").at(-1)!) as { selection: Record<string, unknown> };
      expect(lastLine.selection).toMatchObject({ tier: null, tierId: "cher", model: "legacy-small" });
      expect(legacySelectionSchema.safeParse(lastLine.selection).success).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a legacy sera snapshot model across repeated persist and resume cycles instead of fallback", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-model-legacy-cycle-"));
    try {
      const configured = parse({
        ...settings,
        model: "configured-fallback",
        context: { window: 64_000 },
      });
      const snapshot = {
        tier: "sera", model: "legacy-sera-model", reasoningEffort: "medium" as const,
        contextWindow: 96_000, maxOutputTokens: 6_000, inputLimit: 70_000, imageInput: true,
      };
      const writer = SessionWriter.create({ cwd: root, home: root, model: "configured-fallback", version: 3 });
      writer.close();
      // Seed as an older binary would: raw legacy `tier` without `tierId`.
      fs.appendFileSync(writer.file, JSON.stringify({
        type: "model-selection", at: new Date().toISOString(), selection: snapshot,
      }) + "\n");

      const { inputLimit: _seedInputLimit, ...expectedFields } = snapshot;
      let resumed = loadSession(writer.file);
      expect(resumed.modelSelection).toMatchObject(snapshot);
      let stableInputLimit: number | undefined;
      for (let cycle = 1; cycle <= 4; cycle++) {
        expect(resumed.integrity.skippedRecords).toBe(0);
        expect(resumed.modelSelection).toMatchObject(expectedFields);
        const restored = selectModelTier(configured, resumed.modelSelection!.tier, resumed.modelSelection);
        expect(restored.modelSnapshot).toBe(true);
        expect(restored.model).toBe("legacy-sera-model");
        expect(restored.context.window).toBe(96_000);
        expect(restored.modelSelection).toMatchObject(expectedFields);
        stableInputLimit ??= restored.modelSelection!.inputLimit;
        expect(restored.modelSelection!.inputLimit).toBe(stableInputLimit);
        if (cycle > 1) expect(resumed.modelSelection!.inputLimit).toBe(stableInputLimit);
        expect(restored.model).not.toBe(configured.modelTiers!.fallback.model);

        // Persist back through the real SessionWriter (same path as flushModelSelection).
        const rw = SessionWriter.from(resumed, { writeV2: true });
        expect(rw.appendModelSelection(restored.modelSelection!)).toBeNull();
        rw.close();
        resumed = loadSession(writer.file);
      }
      expect(resumed.modelSelection?.model).toBe("legacy-sera-model");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to saved snapshot when configured fast/pro tier is missing", () => {
    const saved = { tier: "pro", model: "saved-pro", contextWindow: 256_000, maxOutputTokens: 8_000, inputLimit: 100_000 };
    const noTiers = parse({ ...settings, modelTiers: { fast: settings.modelTiers.fast }, defaultTier: undefined });
    const restored = selectModelTier(noTiers, "pro", saved);
    expect(restored.model).toBe("saved-pro");
    expect(restored.modelSelection).toMatchObject({ model: "saved-pro", maxOutputTokens: 8_000, tier: "pro" });
    expect(restored.tierFallback).toBe(true);
    // Explicit override to another tier does not reuse an unrelated saved snapshot.
    expect(selectModelTier(noTiers, "fast", saved).model).toBe("fast-model");
  });
});

it("headless declines an over-budget resume into a small window tier before changing the session", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-model-headless-"));
  try {
    const large = selectModelTier(parse(), "pro");
    const session = createSession({ cwd: root, model: large.model, home: root });
    session.appendModelSelection(large.modelSelection!);
    for (const message of history) session.appendMessage(message);
    const resumed = loadSession(session.file);
    const original = fs.readFileSync(session.file, "utf8");
    const stream = vi.fn<Provider["stream"]>();
    let stderr = "";
    const out = { write: vi.fn() };
    const code = await runHeadless({
      config: parse(), root, prompt: "Continue", mode: "plan", provider: { stream },
      instructions, tools: noTools, session, resumed, showReasoning: false, out,
      err: { write: (chunk) => { stderr += chunk; } },
    });
    expect(code).toBe(1);
    expect(stderr).toContain("220,446 input tokens");
    expect(stderr).toContain("approve compaction");
    expect(stream).not.toHaveBeenCalled();
    expect(out.write).not.toHaveBeenCalled();
    expect(fs.readFileSync(session.file, "utf8")).toBe(original);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("switches via /fast and /pro with budget confirmation and retires /sera /cher /thr", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-model-tui-"));
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 6 });
  let output = "";
  stdout.on("data", (chunk) => { output += String(chunk); });
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "No summary" } }), {
    status: 400, headers: { "Content-Type": "application/json" },
  }));
  const config = selectModelTier(parse(), "pro");
  const writer = createSession({ cwd: root, model: config.model, home: root });
  writer.appendModelSelection(config.modelSelection!);
  for (const message of history) writer.appendMessage(message);
  const resumed = loadSession(writer.file);
  const app = render(<App
    autoTitle={false}
    systemLocale="en-US"
    root={root} config={config} mode="ask" modeSource="default" instructions={instructions}
    showReasoningFlag={false} provider={createProvider(config)} tools={noTools}
    mcp={{ sources: [], statuses: [], warnings: [] }} session={writer} resumed={resumed}
  />, { stdin, stdout, debug: true, patchConsole: false });
  const press = async (key: string, expected: string) => {
    const start = output.length;
    stdin.write(key);
    await vi.waitFor(() => expect(output.slice(start)).toContain(expected), { timeout: 20_000 });
  };
  const switchToFast = async () => {
    await press("/fast", "/fast");
    await press("\r", "Compact and switch");
  };
  try {
    await vi.waitFor(() => expect(stdin.setRawMode).toHaveBeenCalledWith(true), { timeout: 15_000 });
    await vi.waitFor(
      () => expect(fs.readFileSync(writer.file, "utf8")).toContain('"permission-mode"'),
      { timeout: 15_000 },
    );
    const before = fs.readFileSync(writer.file, "utf8");

    // Retired slash commands produce a migration notice and never switch models.
    await press("/sera", "/sera");
    await press("\r", "/sera has been retired. Use /fast or /pro instead.");
    expect(loadSession(writer.file).modelSelection?.model).toBe("pro-model");

    await switchToFast();
    await press("2", "Ask Cooper");
    expect(fs.readFileSync(writer.file, "utf8")).toBe(before);
    await switchToFast();
    await press("\x1b[B", "> 1 Compact and switch");
    await press("\r", "Context compacted for the selected model");
    const loaded = loadSession(writer.file);
    expect(loaded.modelSelection?.tier).toBe("fast");
    expect(loaded.modelSelection?.model).toBe("fast-model");
    expect(loaded.messages.some((message) => message.content === "Last visible reply")).toBe(true);
    const rows = fs.readFileSync(writer.file, "utf8").trimEnd().split("\n").map((row) => JSON.parse(row) as Record<string, unknown>);
    expect(rows.at(-1)).toMatchObject({
      type: "checkpoint", action: "model-switch", modelSelection: { tier: null, tierId: "fast", model: "fast-model" },
    });
    const toolGroup = loaded.messages.findIndex((message) => message.role === "assistant" && message.toolCalls?.length);
    expect(toolGroup).toBeGreaterThanOrEqual(0);
    expect(loaded.messages[toolGroup + 1]).toMatchObject({ role: "tool", toolCallId: "call-1" });

    await press("/pro", "/pro");
    await press("\r", "Model · Pro");
    expect(loadSession(writer.file).modelSelection?.tier).toBe("pro");
  } finally {
    app.unmount();
    await app.waitUntilExit();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
