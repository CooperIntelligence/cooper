import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  SessionWriter,
  estimateContextTokens,
  execAction,
  listSessions,
  loadSession,
  prepareContext,
  readSessionTitle,
  resolveContextConfig,
  runAgent,
  sessionTitleFile,
  summarizeMessages,
  writeSessionTitle,
  type ChatRequest,
  type Message,
  type Provider,
  type ProviderEvent,
  type Tool,
} from "@cooper/core";
import { z } from "zod";
import {
  createAuxiliaryReviewer,
  describeAuxiliaryTarget,
  firstUserPromptForTitle,
  parseSettings,
  resolveAuxiliaryTarget,
  resolveConfig,
  resolveSummaryTarget,
  selectModelTier,
  generateSessionTitle,
} from "@cooper/host";
import { formatStatus } from "../src/commands.js";

const PRIMARY_KEY = "primary-secret-key-AAAA";
const MIMO_KEY = "mimo-secret-key-BBBB";

function baseSettings(extra: Record<string, unknown> = {}) {
  return {
    protocol: "openai-chat",
    model: "base-model",
    baseURL: "https://primary.example/v1",
    apiKey: PRIMARY_KEY,
    context: { window: 1_000_000 },
    modelTiers: {
      fast: { model: "fast-model", reasoningEffort: "high", maxOutputTokens: 32_000, contextWindow: 1_000_000 },
      pro: { model: "pro-model", reasoningEffort: "xhigh", maxOutputTokens: 64_000, contextWindow: 1_000_000 },
    },
    ...extra,
  };
}

function configFor(extra: Record<string, unknown> = {}) {
  const loaded = parseSettings(baseSettings(extra), "config.json");
  return { loaded, config: resolveConfig(loaded) };
}

const dirs: string[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-aux-test-"));
  dirs.push(dir);
  return dir;
}

async function sseServer(responseFor: (body: Record<string, unknown>, auth: string | undefined) => string) {
  const captured: { body: Record<string, unknown>; auth: string | undefined; url: string }[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      captured.push({ body, auth: req.headers.authorization, url: req.url ?? "" });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(responseFor(body, req.headers.authorization));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, captured };
}

function chatSse(text: string, model = "m"): string {
  return (
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
    "data: [DONE]\n\n"
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("auxiliary configuration parsing and validation", () => {
  it("accepts custom named connections without unknown-setting warnings and rejects typos without leaking secrets", () => {
    const good = configFor({
      auxiliary: {
        connections: {
          mimo: { protocol: "openai-chat", baseURL: "https://mimo.example/v1", apiKey: MIMO_KEY },
          "team-2": { protocol: "anthropic-messages", baseURL: "https://anthro.example", apiKey: "anthro-key" },
        },
        model: { connection: "mimo", model: "mimo-flash" },
        tasks: {
          title: { model: "auxiliary" },
          summary: { model: "primary" },
          review: { model: "primary" },
        },
      },
    });
    expect(good.loaded.warnings.filter((w) => w.includes("unknown setting"))).toEqual([]);
    expect(good.config.settingsWarnings.join("\n")).not.toContain(MIMO_KEY);

    for (const mutate of [
      (raw: Record<string, unknown>) => {
        const aux = raw.auxiliary as Record<string, unknown>;
        (aux.tasks as Record<string, unknown>).review = { model: "primary", bogusField: 1 };
      },
      (raw: Record<string, unknown>) => {
        const aux = raw.auxiliary as Record<string, unknown>;
        (aux.connections as Record<string, unknown>).mimo = {
          protocol: "openai-chat", baseURL: "https://mimo.example/v1", apiKey: MIMO_KEY, unexpected: true,
        };
      },
      (raw: Record<string, unknown>) => {
        raw.auxiliary = { connections: {}, bogusTop: 1 };
      },
    ]) {
      const raw = baseSettings({
        auxiliary: {
          connections: { mimo: { protocol: "openai-chat", baseURL: "https://mimo.example/v1", apiKey: MIMO_KEY } },
          tasks: { review: { model: "primary" } },
        },
      });
      mutate(raw);
      let error = "";
      try { parseSettings(raw, "config.json"); } catch (e) { error = (e as Error).message; }
      expect(error).toContain("Invalid settings in config.json");
      expect(error).toContain("auxiliary");
      expect(error).not.toContain(MIMO_KEY);
      expect(error).not.toContain(PRIMARY_KEY);
    }
  });

  it("rejects unknown connection references at field paths without falling back or leaking apiKey", () => {
    for (const [aux, field] of [
      [{ connections: {}, model: { connection: "missing", model: "m" } }, "auxiliary.model.connection"],
      [{ connections: {}, tasks: { title: { model: { connection: "ghost", model: "m" } } } }, "auxiliary.tasks.title.model.connection"],
      [{ tasks: { review: { model: "auxiliary" } } }, "auxiliary.tasks.review.model"],
      [{ connections: { primary: { protocol: "openai-chat", baseURL: "https://x.example", apiKey: MIMO_KEY } } }, "auxiliary.connections.primary"],
      [{ connections: { bad: { protocol: "openai-chat", baseURL: "not-a-url", apiKey: MIMO_KEY } } }, "auxiliary.connections.bad.baseURL"],
    ] as const) {
      expect(() => parseSettings(baseSettings({ auxiliary: aux }), "config.json")).toThrow(field);
      let message = "";
      try { parseSettings(baseSettings({ auxiliary: aux }), "config.json"); } catch (e) { message = (e as Error).message; }
      expect(message).not.toContain(MIMO_KEY);
    }

    // auxiliary.model self-reference is not allowed by schema.
    expect(() => parseSettings(baseSettings({ auxiliary: { model: "auxiliary" } }), "config.json")).toThrow(/auxiliary/);

    // resolveConfig also validates callers passing hand-built Settings directly.
    const direct = parseSettings(baseSettings(), "config.json");
    const badSettings = {
      ...direct.settings!,
      auxiliary: { connections: {}, tasks: { summary: { model: { connection: "nope", model: "m" } } } },
    };
    expect(() => resolveConfig({ ...direct, settings: badSettings })).toThrow("auxiliary.tasks.summary.model.connection");
  });

  it("rejects unsupported explicit task reasoningEffort at config load with field path, never leaking keys", () => {
    let message = "";
    try {
      resolveConfig(parseSettings(baseSettings({
        protocol: "anthropic-messages",
        baseURL: "https://api.anthropic.com",
        model: "claude-sonnet-4-6",
        modelTiers: undefined,
        auxiliary: {
          connections: { mimo: { protocol: "anthropic-messages", baseURL: "https://api.anthropic.com", apiKey: MIMO_KEY } },
          tasks: { title: { model: { connection: "mimo", model: "claude-sonnet-4-6" }, reasoningEffort: "none" } },
        },
      }), "config.json"));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("auxiliary.tasks.title.reasoningEffort");
    expect(message).not.toContain(MIMO_KEY);
  });
});

describe("legacy reviewModel / summaryModel migration", () => {
  it("migrates legacy overrides to primary-connection task targets with warnings and new keys win", () => {
    const { config, loaded } = configFor({
      reviewModel: "legacy-reviewer",
      context: { window: 1_000_000, summaryModel: "legacy-summarizer" },
      auxiliary: {
        model: { connection: "mimo", model: "mimo-flash" },
        connections: { mimo: { protocol: "openai-chat", baseURL: "https://mimo.example/v1", apiKey: MIMO_KEY } },
      },
    });
    expect(loaded.warnings.some((w) => w.includes("reviewModel") && w.includes("auxiliary.tasks.review.model"))).toBe(true);
    expect(loaded.warnings.some((w) => w.includes("context.summaryModel") && w.includes("auxiliary.tasks.summary.model"))).toBe(true);
    expect(loaded.warnings.join("\n")).not.toContain(PRIMARY_KEY);
    expect(loaded.warnings.join("\n")).not.toContain(MIMO_KEY);

    const review = resolveAuxiliaryTarget(config, "review");
    expect(review.model).toBe("legacy-reviewer");
    expect(review.connection).toBe("primary");
    expect(review.baseURL).toBe("https://primary.example/v1");

    const summary = resolveAuxiliaryTarget(config, "summary");
    expect(summary.model).toBe("legacy-summarizer");
    expect(summary.baseURL).toBe("https://primary.example/v1");

    // Explicit new keys override legacy keys and warn about ignoring legacy.
    const both = configFor({
      reviewModel: "legacy-reviewer",
      context: { window: 1_000_000, summaryModel: "legacy-summarizer" },
      auxiliary: { tasks: { review: { model: { model: "new-reviewer" } }, summary: { model: { model: "new-summary" } } } },
    });
    expect(both.loaded.warnings.filter((w) => w.includes("is ignored because auxiliary.tasks")).length).toBe(2);
    expect(resolveAuxiliaryTarget(both.config, "review").model).toBe("new-reviewer");
    expect(resolveAuxiliaryTarget(both.config, "summary").model).toBe("new-summary");
  });
});

describe("task defaults, tier independence and caching", () => {
  it("follows the default table: title=auxiliary (fallback primary), summary=primary, review=primary", () => {
    // No auxiliary.model configured: title falls back to session model.
    const noShared = configFor();
    expect(resolveAuxiliaryTarget(noShared.config, "title").model).toBe("fast-model");
    expect(resolveAuxiliaryTarget(noShared.config, "summary").model).toBe("fast-model");
    expect(resolveAuxiliaryTarget(noShared.config, "review").model).toBe("fast-model");

    // Shared auxiliary configured: title uses auxiliary, summary and review STILL use primary.
    const withShared = configFor({
      auxiliary: {
        connections: { mimo: { protocol: "openai-chat", baseURL: "https://mimo.example/v1", apiKey: MIMO_KEY } },
        model: { connection: "mimo", model: "mimo-flash" },
      },
    }).config;

    const title = resolveAuxiliaryTarget(withShared, "title");
    expect(title).toMatchObject({ model: "mimo-flash", connection: "mimo", host: "mimo.example", reasoningEffort: "none", maxOutputTokens: 1_024 });

    // Review defaults to primary even with shared auxiliary set (security discipline).
    expect(resolveAuxiliaryTarget(withShared, "review")).toMatchObject({ model: "fast-model", connection: "primary" });
    expect(resolveAuxiliaryTarget(withShared, "summary")).toMatchObject({ model: "fast-model", connection: "primary" });

    // Switching tiers changes primary-bound tasks' model to the new session model, never effort.
    const pro = selectModelTier(withShared, "pro");
    expect(pro.modelSelection?.reasoningEffort).toBe("xhigh");
    const reviewOnPro = resolveAuxiliaryTarget(pro, "review");
    expect(reviewOnPro).toMatchObject({ model: "pro-model", reasoningEffort: "low", maxOutputTokens: 4_096, connection: "primary" });
    expect(resolveAuxiliaryTarget(pro, "summary")).toMatchObject({ model: "pro-model", reasoningEffort: "low" });
    expect(resolveAuxiliaryTarget(pro, "title").model).toBe("mimo-flash");

    // User explicitly opting review into auxiliary:
    withShared.auxiliary = { ...withShared.auxiliary, tasks: { review: { model: "auxiliary" } } };
    expect(resolveAuxiliaryTarget(withShared, "review")).toMatchObject({ model: "mimo-flash", connection: "mimo" });

    // Adaptive Anthropic models accept "low"; non-adaptive ones on api.anthropic.com
    // (claude-haiku-4-5) support no explicit effort at all and must omit it.
    const anthro = configFor({
      protocol: "anthropic-messages", baseURL: "https://api.anthropic.com", model: "claude-sonnet-4-6", modelTiers: undefined,
      auxiliary: {
        connections: { anthro2: { protocol: "anthropic-messages", baseURL: "https://api.anthropic.com", apiKey: MIMO_KEY } },
        model: { connection: "anthro2", model: "claude-sonnet-4-6" },
      },
    }).config;
    expect(resolveAuxiliaryTarget(anthro, "title")).toMatchObject({ reasoningEffort: "low", maxOutputTokens: 1_024 });
    anthro.auxiliary = {
      ...anthro.auxiliary,
      model: { connection: "anthro2", model: "claude-haiku-4-5" },
    };
    expect(resolveAuxiliaryTarget(anthro, "title").reasoningEffort).toBeNull();

    // Model with "none" disallowed on api.openai.com falls to "minimal".
    const astra = configFor({
      baseURL: "https://api.openai.com/v1",
      auxiliary: {
        connections: { oai: { protocol: "openai-responses", baseURL: "https://api.openai.com/v1", apiKey: MIMO_KEY } },
        model: { connection: "oai", model: "gpt-6-astra" },
      },
    }).config;
    expect(resolveAuxiliaryTarget(astra, "title").reasoningEffort).toBe("minimal");
  });

  it("caches auxiliary Provider instances by connection tuple across calls and tier switches", () => {
    const config = configFor({
      auxiliary: {
        connections: { mimo: { protocol: "openai-chat", baseURL: "https://mimo.example/v1", apiKey: MIMO_KEY } },
        model: { connection: "mimo", model: "mimo-flash" },
        tasks: { title: { model: "auxiliary" }, review: { model: { connection: "mimo", model: "mimo-review" } } },
      },
    }).config;

    const t1 = resolveAuxiliaryTarget(config, "title");
    const r1 = resolveAuxiliaryTarget(config, "review");
    expect(r1.provider).toBe(t1.provider); // same connection tuple -> shared provider instance

    const pro = selectModelTier(config, "pro");
    const t2 = resolveAuxiliaryTarget(pro, "title");
    expect(t2.provider).toBe(t1.provider);
    expect(pro.auxiliaryRuntime).toBe(config.auxiliaryRuntime);
    expect(JSON.stringify(config)).not.toContain(MIMO_KEY);
    expect(JSON.stringify(config.auxiliary)).not.toContain(MIMO_KEY);
    expect(t1.provider).toBeDefined();
  });
});

describe("cross-provider wire behavior, fail-closed review and summary chunk sizing", () => {
  it("sends review to named connection with its own key, low effort and budget independent of primary xhigh tier", async () => {
    const mimo = await sseServer(() => chatSse(JSON.stringify({ decision: "allow", reason: "ok" })));
    const { config } = configFor({
      modelTiers: {
        fast: { model: "fast-model", reasoningEffort: "xhigh", maxOutputTokens: 64_000, contextWindow: 1_000_000 },
      },
      auxiliary: {
        connections: { mimo: { protocol: "openai-chat", baseURL: mimo.url, apiKey: MIMO_KEY } },
        tasks: { review: { model: { connection: "mimo", model: "mimo-review-model" } } },
      },
    });
    const reviewer = createAuxiliaryReviewer(config, { workspace: "/w", network: true, isolation: "none" }, { model: "fast-model" });
    const review = await reviewer({
      callId: "c1", toolName: "run_command", summary: "run echo", input: { command: "echo hi" },
      action: execAction("echo hi", "/w", { analyzable: true, segments: ["echo hi"] }),
      messages: [{ role: "user", content: "print hi" }], context: { root: "/w" },
    });
    expect(review.decision).toBe("allow");
    expect(review.call?.model).toBe("mimo-review-model");
    expect(mimo.captured).toHaveLength(1);
    const captured = mimo.captured[0]!;
    expect(captured.auth).toBe(`Bearer ${MIMO_KEY}`);
    expect(captured.body.model).toBe("mimo-review-model");
    expect(captured.body.reasoning_effort).toBe("low");
    expect(captured.body.max_completion_tokens).toBe(4_096);
    expect(captured.body.tools).toBeUndefined();
    expect(JSON.stringify(captured.body.messages)).not.toContain(PRIMARY_KEY);
  });

  it("fails closed to deny without any model call or human prompt when reviewer target resolution fails, and never prompts on reviewer failure", async () => {
    // Pre-dispatch resolution failure: explicit effort invalid for target protocol.
    const { config } = configFor({
      protocol: "anthropic-messages", baseURL: "https://api.anthropic.com", model: "claude-sonnet-4-6", modelTiers: undefined,
    });
    config.auxiliary = { tasks: { review: { reasoningEffort: "none" } } };
    const reviewer = createAuxiliaryReviewer(config, { workspace: "/w", network: false, isolation: "none" });
    const verdict = await reviewer({
      callId: "c1", toolName: "run_command", summary: "rm", input: { command: "rm -rf /" },
      action: execAction("rm -rf /", "/w", { analyzable: true, segments: ["rm"] }),
      messages: [], context: { root: "/w" },
    });
    expect(verdict.decision).toBe("deny");

    // Runtime failure inside reviewer: full runAgent in auto mode must never call human approve,
    // and must not retry the reviewer on another model or connection.
    const primaryConfig = configFor().config;
    let humanPrompts = 0;
    let reviewCalls = 0;
    let mainTurns = 0;
    const countingProvider: Provider = {
      async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
        if (request.purpose === "review") {
          reviewCalls += 1;
          throw new Error("upstream 502");
        }
        mainTurns += 1;
        if (mainTurns === 1) {
          yield {
            type: "done", finishReason: "stop",
            message: { content: "", toolCalls: [{ id: "call-1", name: "run_command", arguments: JSON.stringify({ command: "echo hi", description: "say hi" }) }] },
          };
        } else {
          yield { type: "done", finishReason: "stop", message: { content: "Final.", toolCalls: [] } };
        }
      },
    };
    const shellLikeTool: Tool = {
      name: "run_command",
      description: "run",
      inputSchema: z.object({ command: z.string(), description: z.string().optional() }),
      capabilities: ["execute"],
      actionOf: (input) => execAction(String((input as { command?: string }).command ?? ""), process.cwd(), { analyzable: true, segments: ["echo"] }),
      summarize: () => "run command",
      async execute() { return { content: "SHOULD NOT EXECUTE", isError: true }; },
    };
    const messages: Message[] = [{ role: "system", content: "sys" }, { role: "user", content: "go" }];
    for await (const _event of runAgent({
      provider: countingProvider,
      model: primaryConfig.model,
      tools: [shellLikeTool],
      messages,
      context: { root: process.cwd() },
      mode: "auto",
      resolveAsk: createAuxiliaryReviewer(primaryConfig, { workspace: process.cwd(), network: true, isolation: "none" },
        { model: primaryConfig.model, contextWindow: primaryConfig.context.window, provider: countingProvider }),
      approve: () => { humanPrompts += 1; return "allow"; },
      maxTurns: 5,
    })) {
      // drain
    }
    expect(reviewCalls).toBe(1);
    expect(humanPrompts).toBe(0);
    const toolMsg = messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("Permission denied by the automatic reviewer");
  });

  it("sizes summary chunks to the target summary model window and attributes model/usage separately", async () => {
    const summaryRequests: ChatRequest[] = [];
    const mainRequests: ChatRequest[] = [];
    const smallSummaryProvider: Provider = {
      async *stream(request) {
        summaryRequests.push(request);
        yield { type: "done", finishReason: "stop", usage: { inputTokens: 500, outputTokens: 80 }, message: { content: `Summary part ${summaryRequests.length}: earlier context summarized concisely for later steps.`, toolCalls: [] } };
      },
    };
    const mainProvider: Provider = {
      async *stream(request) {
        mainRequests.push(request);
        yield { type: "done", finishReason: "stop", message: { content: "main", toolCalls: [] } };
      },
    };
    const messages: Message[] = [{ role: "system", content: "sys" }];
    // chunkMessages prices rendered text (each message capped at 1,200 chars by
    // renderMessage); 80 pairs leave a rendered prefix well above the 32K target's chunkTokens.
    for (let i = 0; i < 80; i += 1) {
      messages.push({ role: "user", content: `Turn ${i}: ` + "details ".repeat(2_000) });
      messages.push({ role: "assistant", content: `Answer ${i}: ` + "reply ".repeat(1_500) });
    }
    const originalTokens = estimateContextTokens(messages);
    const summarizer = resolveSummaryTarget(
      configFor({
        auxiliary: {
          connections: { small: { protocol: "openai-chat", baseURL: "https://small.example/v1", apiKey: MIMO_KEY } },
          tasks: { summary: { model: { connection: "small", model: "tiny-summary-model" }, reasoningEffort: "low" } },
        },
      }).config,
    );
    // Override contextWindow to simulate a small-window summary target (32K) on a 1M primary window.
    const tinySummarizer = { ...summarizer!, provider: smallSummaryProvider, contextWindow: 32_000 };

    const actions = await prepareContext({
      messages, tools: [], provider: mainProvider, model: "pro-model",
      config: resolveContextConfig({ window: 200_000, reserveOutputTokens: 16_384 }),
      summarizer: tinySummarizer,
    });

    expect(summaryRequests.length).toBeGreaterThan(1);
    expect(mainRequests).toHaveLength(0); // every summary call went to the target summarizer, not main provider
    expect(summaryRequests.every((r) => r.model === "tiny-summary-model" && r.purpose === "summary")).toBe(true);
    expect(summaryRequests.every((r) => r.reasoningEffort === "low" && r.maxOutputTokens === 4_096 && r.tools.length === 0)).toBe(true);
    expect(summaryRequests.every((r) => r.messages.every((m) => (m as { continuation?: unknown }).continuation === undefined))).toBe(true);
    // Each request stays well inside the 32K target window's input budget (not primary 60K chunks).
    for (const request of summaryRequests) {
      const approxTokens = estimateContextTokens(request.messages, request.tools);
      expect(approxTokens).toBeLessThan(28_000);
    }
    const summarizeAction = actions.find((a) => a.action === "summarize")!;
    expect(summarizeAction).toBeDefined();
    expect(summarizeAction.model).toBe("tiny-summary-model");
    expect(summarizeAction.usage?.inputTokens).toBeGreaterThan(0);
    expect(originalTokens).toBeGreaterThan(estimateContextTokens(messages));

    // summarizer: null skips model summary and uses local compaction above the hard limit without model summary calls.
    const beforeCount = summaryRequests.length;
    const big2: Message[] = [{ role: "system", content: "sys" }];
    for (let i = 0; i < 40; i += 1) big2.push({ role: "user", content: `U${i}: ` + "word ".repeat(5_000) });
    await prepareContext({
      messages: big2, tools: [], provider: mainProvider, model: "pro-model",
      config: resolveContextConfig({ window: 20_000, reserveOutputTokens: 2_000 }),
      summarizer: null,
    });
    expect(summaryRequests.length).toBe(beforeCount);
    expect(big2.some((m) => m.content.includes("were dropped because"))).toBe(true);
  });
});

describe("generateSessionTitle failure, race and pin semantics", () => {
  function makeSessionFile() {
    const dir = tempDir();
    const writer = SessionWriter.create({ cwd: dir, home: dir, model: "main-model", version: 3 });
    writer.appendMessage({ role: "user", content: "修复登录页在 token 过期时错误跳转到首页的问题，堆栈如下..." });
    writer.close();
    return writer.file;
  }

  function titleTarget(stream: Provider["stream"]) {
    return { provider: { stream }, model: "title-model", reasoningEffort: "low" as const, maxOutputTokens: 1_024 };
  }

  it("never calls provider when already titled or user-pinned before dispatch", async () => {
    const file = makeSessionFile();
    writeSessionTitle(file, { title: "用户标题", source: "user" });
    let calls = 0;
    const outcome = await generateSessionTitle(titleTarget(async function* () { calls += 1; }), file, "首条消息");
    expect(outcome).toMatchObject({ status: "fallback", reason: "already-titled" });
    expect(calls).toBe(0);
  });

  it("discards late model result when user renames while request is in flight", async () => {
    const file = makeSessionFile();
    const gate = deferred<void>();
    const stream: Provider["stream"] = async function* () {
      await gate.promise;
      yield { type: "done", finishReason: "stop", message: { content: "模型生成的迟到标题", toolCalls: [] } };
    };
    const running = generateSessionTitle(titleTarget(stream), file, "首条消息");
    // User runs /rename while provider is still working.
    writeSessionTitle(file, { title: "用户手动标题", source: "user" });
    gate.resolve();
    const outcome = await running;
    expect(outcome.status).toBe("fallback");
    expect(readSessionTitle(file)).toMatchObject({ title: "用户手动标题", source: "user" });
    expect(listSessions(path.dirname(file))[0]!.title).toBe("用户手动标题");
  });

  it("drops result when .jsonl is deleted while in flight and never writes orphan sidecar", async () => {
    const file = makeSessionFile();
    const gate = deferred<void>();
    const stream: Provider["stream"] = async function* () {
      await gate.promise;
      yield { type: "done", finishReason: "stop", message: { content: "迟到标题", toolCalls: [] } };
    };
    const running = generateSessionTitle(titleTarget(stream), file, "首条消息");
    fs.unlinkSync(file);
    gate.resolve();
    const outcome = await running;
    expect(outcome).toMatchObject({ status: "fallback", reason: "session-missing" });
    expect(fs.existsSync(sessionTitleFile(file))).toBe(false);
  });

  it("times out / fails / returns empty ONCE without retrying another model or provider, keeping preview", async () => {
    const file = makeSessionFile();
    const previewBefore = listSessions(path.dirname(file))[0]!.preview;

    // 1. Timeout: stream hangs until aborted.
    let timeoutCalls = 0;
    const hanging: Provider["stream"] = async function* (_req) {
      timeoutCalls += 1;
      await new Promise<void>((resolve, reject) => {
        const req = _req as ChatRequest;
        req.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        if (req.signal?.aborted) reject(new DOMException("Aborted", "AbortError"));
      });
    };
    const timeoutOutcome = await generateSessionTitle(titleTarget(hanging), file, "首条消息", { timeoutMs: 60 });
    expect(timeoutOutcome.status).toBe("fallback");
    expect(timeoutCalls).toBe(1);
    expect(fs.existsSync(sessionTitleFile(file))).toBe(false);
    expect(listSessions(path.dirname(file))[0]!.title).toBe(previewBefore);

    // 2. Provider error.
    let errCalls = 0;
    const failing: Provider["stream"] = async function* () {
      errCalls += 1;
      throw new Error("502 Bad Gateway");
    };
    expect((await generateSessionTitle(titleTarget(failing), file, "首条消息")).status).toBe("fallback");
    expect(errCalls).toBe(1);

    // 3. Incomplete length finish with empty body or think-only body.
    let lenCalls = 0;
    const incomplete: Provider["stream"] = async function* () {
      lenCalls += 1;
      yield { type: "reasoning", delta: "thinking..." };
      yield { type: "done", finishReason: "length", message: { content: "<think>unfinished reasoning", toolCalls: [] } };
    };
    expect((await generateSessionTitle(titleTarget(incomplete), file, "首条消息")).status).toBe("fallback");
    expect(lenCalls).toBe(1);
    expect(fs.existsSync(sessionTitleFile(file))).toBe(false);
    expect(loadSession(file).integrity.skippedRecords).toBe(0);
  });

  it("writes usage/cost on sidecar only on success and never enters model conversation messages", async () => {
    const file = makeSessionFile();
    const seen: ChatRequest[] = [];
    const stream: Provider["stream"] = async function* (request) {
      seen.push(request);
      yield { type: "reasoning", delta: "internal chain" };
      yield {
        type: "done", finishReason: "stop",
        usage: { inputTokens: 60, outputTokens: 8 },
        cost: { amount: 0.0001, unit: "USD", source: "usage.cost" },
        message: { content: "<think>隐藏思考</think>\n\"修复登录页过期跳转\"", toolCalls: [] },
      };
    };
    const outcome = await generateSessionTitle(titleTarget(stream), file, "中文首条消息内容");
    expect(outcome.status).toBe("written");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      model: "title-model", purpose: "title", tools: [], reasoningEffort: "low", maxOutputTokens: 1_024,
    });
    expect(seen[0]!.messages.every((m) => (m as { continuation?: unknown }).continuation === undefined)).toBe(true);
    expect(seen[0]!.messages[1]!.content).toContain("中文首条消息内容");
    const record = readSessionTitle(file)!;
    expect(record).toMatchObject({
      source: "model", title: "修复登录页过期跳转", model: "title-model",
      usage: { inputTokens: 60, outputTokens: 8 },
    });
    expect(record.cost?.amount).toBe(0.0001);
    // JSONL untouched: no title request or title record in conversation history.
    expect(loadSession(file).messages.some((m) => m.content.includes("修复登录页过期跳转") && m.role !== "user")).toBe(false);
  });
});

describe("/status auxiliary display", () => {
  it("shows resolved connection/host/model/effort and review role without printing apiKey", () => {
    const config = configFor({
      auxiliary: {
        connections: { mimo: { protocol: "openai-chat", baseURL: "https://api.mimo.example/v1", apiKey: MIMO_KEY } },
        model: { connection: "mimo", model: "mimo-flash" },
        tasks: { review: { model: "auxiliary" } },
      },
    }).config;
    const status = formatStatus({
      config, mode: "auto", modeSource: "command", contextTokens: 100,
    });
    expect(status).toContain("auxiliary.title");
    expect(status).toContain("auxiliary.summary");
    expect(status).toContain("auxiliary.review");
    expect(status).toContain("mimo-flash");
    expect(status).toContain("api.mimo.example");
    expect(status).toContain("command, web, and MCP");
    expect(status).not.toContain(MIMO_KEY);
    expect(status).not.toContain(PRIMARY_KEY);
  });

  it("omits effort end-to-end on Anthropic models that support none and cannot be configured to send one", async () => {
    const seen: ChatRequest[] = [];
    const fakeProvider: Provider = {
      async *stream(request) {
        seen.push(request);
        const content = request.purpose === "review"
          ? JSON.stringify({ decision: "allow", reason: "safe" })
          : request.purpose === "summary"
            ? "- summary notes"
            : "Session Title";
        yield { type: "done", finishReason: "stop", message: { role: "assistant", content, toolCalls: [] } };
      },
    };
    const config = configFor({
      protocol: "anthropic-messages",
      baseURL: "https://api.anthropic.com",
      model: "claude-sonnet-4-5",
      modelTiers: undefined,
    }).config;
    const primary = { model: config.model, contextWindow: config.context.window, provider: fakeProvider };

    for (const task of ["title", "summary", "review"] as const) {
      const resolved = resolveAuxiliaryTarget(config, task, primary);
      expect(resolved.reasoningEffort).toBeNull();
      expect(describeAuxiliaryTarget(resolved)).toContain("effort=provider-default");
    }

    const summaryTarget = resolveSummaryTarget(config, primary)!;
    await summarizeMessages({
      provider: summaryTarget.provider,
      model: summaryTarget.model,
      messages: [{ role: "user", content: "hello" }],
      reasoningEffort: summaryTarget.reasoningEffort,
      maxOutputTokens: summaryTarget.maxOutputTokens,
    });

    const reviewer = createAuxiliaryReviewer(config, { workspace: "/w", network: false, isolation: "none" }, primary);
    const review = await reviewer({
      callId: "c1", toolName: "shell", summary: "ls", input: { command: "ls" },
      action: execAction("ls", "/w", { analyzable: true, segments: ["ls"] }),
      messages: [{ role: "user", content: "list files" }], context: { root: "/w" },
    });
    expect(review.decision).toBe("allow");

    const dir = tempDir();
    const sessionFile = path.join(dir, "s.jsonl");
    fs.writeFileSync(sessionFile, '{"type":"session"}\n');
    const titleOutcome = await generateSessionTitle(resolveAuxiliaryTarget(config, "title", primary), sessionFile, "hello");
    expect(titleOutcome.status).toBe("written");

    // title (default), summary, review (all resolved to primary fakeProvider above):
    const purposes = seen.map((request) => request.purpose);
    expect(purposes).toEqual(expect.arrayContaining(["summary", "review", "title"]));
    for (const request of seen) {
      expect("reasoningEffort" in request).toBe(false);
      expect(request.reasoningEffort).toBeUndefined();
      expect(request.tools).toEqual([]);
    }
  });

  it("marks shared auxiliary.model source as config and honors per-task contextWindow override without warnings", () => {
    const { loaded, config } = configFor({
      auxiliary: {
        connections: { mimo: { protocol: "openai-chat", baseURL: "https://mimo.example/v1", apiKey: MIMO_KEY } },
        model: { connection: "mimo", model: "mimo-flash" },
        tasks: { summary: { contextWindow: 32_000 } },
      },
    });
    expect(resolveAuxiliaryTarget(config, "title").source).toBe("config");
    expect(resolveSummaryTarget(config)?.contextWindow).toBe(32_000);
    expect(loaded.warnings).toEqual([]);

    expect(() => parseSettings(baseSettings({
      auxiliary: { tasks: { summary: { contextWindow: 0 } } },
    }), "config.json")).toThrow(/contextWindow/);
  });

  it("reads the original first user prompt before compaction checkpoints for auto titles", () => {
    const dir = tempDir();
    const file = path.join(dir, "title-source.jsonl");
    const rows = [
      { type: "session", id: "s1", cwd: dir, model: "m", version: 3 },
      { type: "message", message: { role: "user", runtime: "permission-mode", content: "Mode: ask" } },
      { type: "message", message: { role: "user", content: "  Original opening question  " } },
      { type: "checkpoint", messages: [{ role: "user", content: "[Earlier conversation summary — compacted]" }] },
    ];
    fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    expect(firstUserPromptForTitle(file)).toBe("Original opening question");
    expect(firstUserPromptForTitle(path.join(dir, "missing.jsonl"))).toBeUndefined();
  });
});
