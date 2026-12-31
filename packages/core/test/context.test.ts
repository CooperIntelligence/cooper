import { describe, expect, it } from "vitest";
import type { Message } from "../src/types.js";
import type {
  ChatRequest,
  Provider,
  ProviderEvent,
  TokenUsage,
} from "../src/provider/types.js";
import { estimateConversationTokens } from "../src/context/estimator.js";
import {
  isRuntimeNotice,
  permissionModeNotice,
} from "../src/runtime-notice.js";
import {
  prepareContext,
  resolveContextConfig,
} from "../src/context/budget.js";
import { pruneToolOutputs } from "../src/context/prune.js";
import { chunkMessages } from "../src/context/summarize.js";
import { groupMessages } from "../src/context/groups.js";

class ScriptedProvider implements Provider {
  readonly requests: ChatRequest[] = [];

  constructor(private readonly text: string, private readonly usage?: TokenUsage) {}

  async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    yield { type: "text", delta: this.text };
    yield {
      type: "done",
      message: { content: this.text, toolCalls: [] },
      finishReason: "stop",
      ...(this.usage === undefined ? {} : { usage: this.usage }),
    };
  }
}

class FailingProvider implements Provider {
  async *stream(): AsyncIterable<ProviderEvent> {
    throw new Error("summarizer unavailable");
  }
}

const SYSTEM: Message = { role: "system", content: "You are a test agent." };

function cycle(index: number, chars: number): Message[] {
  return [
    {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: `call_${index}`,
          name: "read_file",
          arguments: JSON.stringify({ path: `src/file${index}.ts` }),
        },
      ],
    },
    {
      role: "tool",
      toolCallId: `call_${index}`,
      content: `result ${index} ${"x".repeat(chars)}`,
    },
  ];
}

function toolHistory(count: number, chars: number): Message[] {
  const messages: Message[] = [SYSTEM, { role: "user", content: "start" }];
  for (let index = 0; index < count; index += 1) {
    messages.push(...cycle(index, chars));
  }
  messages.push({ role: "assistant", content: "still working" });
  return messages;
}

function chatHistory(pairs: number, chars: number): Message[] {
  const messages: Message[] = [
    SYSTEM,
    { role: "user", content: "original goal" },
  ];
  for (let index = 0; index < pairs; index += 1) {
    messages.push({ role: "user", content: "u".repeat(chars) });
    messages.push({ role: "assistant", content: "a".repeat(chars) });
  }
  return messages;
}

describe("pruneToolOutputs", () => {
  it("stubs old results and keeps the recent ones verbatim", () => {
    const messages = toolHistory(12, 4000);
    const stats = pruneToolOutputs(messages, { keepRecent: 8 });

    expect(stats.pruned).toBe(4);
    expect(stats.reclaimedTokens).toBeGreaterThan(0);

    const results = messages.filter((message) => message.role === "tool");
    expect(results).toHaveLength(12);
    for (const message of results.slice(0, 4)) {
      expect(message.content).toContain("elided");
      expect(message.content).toContain("read_file");
    }
    for (const message of results.slice(4)) {
      expect(message.content.startsWith("result")).toBe(true);
    }
  });

  it("skips results too small to matter", () => {
    const messages = toolHistory(12, 100);
    expect(pruneToolOutputs(messages, { keepRecent: 8 }).pruned).toBe(0);
  });
});

describe("chunkMessages", () => {
  it("splits on group boundaries without separating tool calls", () => {
    const messages = toolHistory(6, 2000);
    const chunks = chunkMessages(messages, 2000);
    expect(chunks.length).toBeGreaterThan(1);

    for (const chunk of chunks) {
      const calls = new Set<string>();
      let results = 0;
      for (const message of chunk) {
        if (message.role === "assistant") {
          for (const call of message.toolCalls ?? []) calls.add(call.id);
        } else if (message.role === "tool") {
          expect(calls.has(message.toolCallId)).toBe(true);
          results += 1;
        }
      }
      expect(results).toBe(calls.size);
    }
  });
});

describe("prepareContext", () => {
  it("does nothing while the conversation fits", async () => {
    const messages = chatHistory(2, 200);
    const provider = new ScriptedProvider("unused");
    const actions = await prepareContext({
      messages,
      tools: [],
      provider,
      model: "test",
      config: resolveContextConfig({ window: 200_000 }),
    });

    expect(actions).toEqual([]);
    expect(provider.requests).toHaveLength(0);
  });

  it("prunes before it spends a summarization call", async () => {
    const messages = toolHistory(12, 4000);
    const provider = new ScriptedProvider("unused");
    const before = estimateConversationTokens(messages);

    const actions = await prepareContext({
      messages,
      tools: [],
      provider,
      model: "test",
      config: resolveContextConfig({ window: 20_000, reserveOutputTokens: 0 }),
    });

    expect(actions.map((action) => action.action)).toEqual(["prune"]);
    expect(provider.requests).toHaveLength(0);
    expect(estimateConversationTokens(messages)).toBeLessThan(before);
  });

  it("summarizes the prefix and keeps the recent tail", async () => {
    const messages = chatHistory(40, 2000);
    const provider = new ScriptedProvider("Summary: the goal was X.", {
      inputTokens: 7,
      outputTokens: 3,
      totalTokens: 10,
    });
    const before = estimateConversationTokens(messages);
    const originalLength = messages.length;

    const actions = await prepareContext({
      messages,
      tools: [],
      provider,
      model: "test",
      config: resolveContextConfig({ window: 30_000, reserveOutputTokens: 0 }),
    });

    expect(actions.map((action) => action.action)).toEqual(["summarize"]);
    // Long prefixes are summarized in chunks, so one summarize action can mean
    // several provider calls.
    expect(provider.requests.length).toBeGreaterThan(0);
    expect(actions[0]?.usage?.inputTokens).toBe(7 * provider.requests.length);
    expect(actions[0]?.usage?.outputTokens).toBe(3 * provider.requests.length);
    for (const request of provider.requests) {
      expect(request.tools).toEqual([]);
    }

    expect(messages[0]?.role).toBe("system");
    const replacement = messages[1];
    expect(replacement?.role).toBe("user");
    expect(replacement?.content).toContain("Earlier conversation summary");
    expect(replacement?.content).toContain("Summary: the goal was X.");

    expect(messages.length).toBeLessThan(originalLength);
    expect(estimateConversationTokens(messages)).toBeLessThan(before);
  });

  it("keeps the latest runtime notice after compaction", async () => {
    const notice = permissionModeNotice("plan");
    const messages = chatHistory(40, 2000);
    messages.splice(1, 0, notice);

    const actions = await prepareContext({
      messages,
      tools: [],
      provider: new ScriptedProvider("Summary: the goal was X."),
      model: "test",
      config: resolveContextConfig({ window: 30_000, reserveOutputTokens: 0 }),
    });

    expect(actions.length).toBeGreaterThan(0);
    expect(messages.filter(isRuntimeNotice)).toEqual([notice]);
    expect(messages.at(-1)).toBe(notice);
  });

  it("falls back to truncation when summarization fails", async () => {
    const messages = chatHistory(40, 2000);
    const before = estimateConversationTokens(messages);

    const actions = await prepareContext({
      messages,
      tools: [],
      provider: new FailingProvider(),
      model: "test",
      config: resolveContextConfig({ window: 30_000, reserveOutputTokens: 0 }),
    });

    expect(actions.map((action) => action.action)).toEqual(["truncate"]);
    expect(messages[0]?.role).toBe("system");
    expect(messages[1]?.content).toContain("were dropped");
    expect(estimateConversationTokens(messages)).toBeLessThan(before);
  });

  it("drops whole groups, never half a tool exchange", async () => {
    // Large tool-call arguments with tiny tool outputs cannot be reclaimed by
    // pruneToolOutputs, so group dropping is what brings this under the limit.
    const messages: Message[] = [SYSTEM, { role: "user", content: "start" }];
    for (let index = 0; index < 5; index += 1) {
      const id = `call_${index}`;
      messages.push({
        role: "assistant",
        content: "",
        toolCalls: [{ id, name: "write_file", arguments: JSON.stringify({ content: "y".repeat(35_000) }) }],
      });
      messages.push({ role: "tool", toolCallId: id, content: "ok" });
    }

    const actions = await prepareContext({
      messages,
      tools: [],
      provider: new FailingProvider(),
      model: "test",
      config: resolveContextConfig({
        window: 30_000,
        reserveOutputTokens: 0,
        keepRecentToolResults: 8,
      }),
    });

    expect(actions.some((action) => action.action === "truncate")).toBe(true);
    expect(messages[0]?.role).toBe("system");
    expect(estimateConversationTokens(messages)).toBeLessThanOrEqual(30_000 * 0.92);
    expect(messages.some((m) => m.role === "assistant" && m.toolCalls?.some((c) => c.id === "call_4"))).toBe(true);
    for (const { messages: [first, ...rest] } of groupMessages(messages)) {
      expect(first?.role).not.toBe("tool");
      if (first?.role !== "assistant") continue;
      const expectedIds = first.toolCalls?.map((call) => call.id) ?? [];
      expect(rest.map((message) => message.role === "tool" ? message.toolCallId : null).sort())
        .toEqual(expectedIds.sort());
    }
  });

  it("stubs an oversized recent result and keeps its tool-call group intact", async () => {
    const messages: Message[] = [
      SYSTEM,
      { role: "user", content: "read this" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c", name: "read_file", arguments: "{}" }],
      },
      { role: "tool", toolCallId: "c", content: "x".repeat(20_000) },
    ];
    const provider = new ScriptedProvider("summary");

    const actions = await prepareContext({
      messages,
      tools: [],
      provider,
      model: "test",
      config: resolveContextConfig({ window: 6000, reserveOutputTokens: 0 }),
    });

    expect(actions.map((action) => action.action)).toContain("prune");
    expect(provider.requests).toHaveLength(0);
    expect(estimateConversationTokens(messages)).toBeLessThanOrEqual(6000 * 0.92);
    expect(messages).toEqual([
      SYSTEM,
      { role: "user", content: "read this" },
      { role: "assistant", content: "", toolCalls: [{ id: "c", name: "read_file", arguments: "{}" }] },
      { role: "tool", toolCallId: "c", content: expect.stringContaining("elided") },
    ]);
  });

  it("never vetoes an irreducible oversized prompt locally by default", async () => {
    const latest: Message = { role: "user", content: "word ".repeat(8000) };
    const messages: Message[] = [SYSTEM, { role: "user", content: "prior" }, latest];
    const provider = new ScriptedProvider("summary");

    const actions = await prepareContext({
      messages,
      tools: [],
      provider,
      model: "test",
      config: resolveContextConfig({ window: 2048, reserveOutputTokens: 0 }),
    });

    // Local best-effort compaction may keep its reductions or return [], but
    // the latest user request is never truncated and prepareContext never throws.
    expect(Array.isArray(actions)).toBe(true);
    expect(messages.at(-1)).toEqual(latest);
    expect(messages[0]).toEqual(SYSTEM);
    expect(provider.requests).toHaveLength(0);
  });

  it("rejects an irreducible prompt without committing when requireFit is set", async () => {
    const messages: Message[] = [SYSTEM, { role: "user", content: "prior" }, { role: "user", content: "word ".repeat(8000) }];
    const original = structuredClone(messages);
    const provider = new ScriptedProvider("summary");

    await expect(prepareContext({
      messages,
      tools: [],
      provider,
      model: "test",
      config: resolveContextConfig({ window: 2048, reserveOutputTokens: 0 }),
      requireFit: true,
    })).rejects.toThrow(/Context exceeds/);
    expect(messages).toEqual(original);
    expect(provider.requests).toHaveLength(0);
  });

  it("can be disabled entirely", async () => {
    const messages = chatHistory(40, 2000);
    const actions = await prepareContext({
      messages,
      tools: [],
      provider: new ScriptedProvider("unused"),
      model: "test",
      useProviderEstimate: true,
      config: resolveContextConfig({
        window: 30_000,
        reserveOutputTokens: 0,
        enabled: false,
      }),
    });

    expect(actions).toEqual([]);
    expect(messages).toHaveLength(82);
  });
});

describe("compaction strategy regressions", () => {
  it("uses provider wire estimates by default and only forces heuristic on explicit false", async () => {
    const build = () => toolHistory(20, 30_000);
    const wireEstimate = 12_000;
    const summary = new ScriptedProvider("summary");
    const provider: Provider = {
      estimateInputTokens: () => wireEstimate,
      stream: (req) => summary.stream(req),
    };
    const windowConfig = resolveContextConfig({ window: 100_000, reserveOutputTokens: 0 });
    const heuristicEstimate = estimateConversationTokens(toolHistory(20, 30_000));
    expect(heuristicEstimate).toBeGreaterThan(92_000);

    const defaultMessages = build();
    const defaultSnapshot = structuredClone(defaultMessages);
    const defaultActions = await prepareContext({
      messages: defaultMessages, tools: [], provider, model: "test", config: windowConfig,
    });
    expect(defaultActions).toEqual([]);
    expect(defaultMessages).toEqual(defaultSnapshot);
    expect(summary.requests).toHaveLength(0);

    const heuristicMessages = build();
    const heuristicActions = await prepareContext({
      messages: heuristicMessages, tools: [], provider, model: "test", config: windowConfig,
      useProviderEstimate: false,
    });
    expect(heuristicActions.length).toBeGreaterThan(0);
  });

  it("does not drop groups or block requests when a summary fails in the 80-92% band", async () => {
    const messages = chatHistory(30, 1_000);
    const estimate = estimateConversationTokens(messages);
    const window = Math.ceil(estimate / 0.85);
    const before = structuredClone(messages);

    const actions = await prepareContext({
      messages,
      tools: [],
      provider: new FailingProvider(),
      model: "test",
      config: resolveContextConfig({ window, reserveOutputTokens: 0 }),
    });

    expect(actions).toEqual([]);
    expect(messages).toEqual(before);
  });

  it("pauses repeated failing summaries via summaryCircuit while still allowing local pruning", async () => {
    let summaryCalls = 0;
    const failSummaryProvider: Provider = {
      async *stream() {
        summaryCalls += 1;
        throw new Error("summary model down");
      },
    };
    const messages = chatHistory(60, 2_000);
    const window = Math.ceil(estimateConversationTokens(messages) / 0.85);
    const config = resolveContextConfig({ window, reserveOutputTokens: 0 });
    const summaryCircuit = { failures: 0, paused: false };

    for (let attempt = 0; attempt < 6; attempt += 1) {
      await prepareContext({
        messages, tools: [], provider: failSummaryProvider, model: "main", config, summaryCircuit,
      });
    }

    // History stays in the 80-92% band where failed summaries never drop
    // groups, so each unpaused call attempts one summary until the 3rd opens
    // the circuit. Later calls while paused skip model summaries entirely.
    expect(summaryCircuit.failures).toBe(3);
    expect(summaryCircuit.paused).toBe(true);
    expect(summaryCalls).toBe(3);

    const before = structuredClone(messages);
    const beforeCalls = summaryCalls;
    await prepareContext({
      messages, tools: [], provider: failSummaryProvider, model: "main", config, summaryCircuit,
    });
    expect(summaryCalls).toBe(beforeCalls);
    expect(messages).toEqual(before);
  });

  it("escalates prune keepRecent past small results that pruned nothing", async () => {
    const messages: Message[] = [SYSTEM, { role: "user", content: "start" }];
    const lengths = [
      ...Array.from({ length: 12 }, () => 12_000),
      ...Array.from({ length: 4 }, () => 500),
      ...Array.from({ length: 4 }, () => 60_000),
    ];
    lengths.forEach((chars, index) => {
      const id = `call_${index}`;
      messages.push({
        role: "assistant",
        content: "",
        toolCalls: [{ id, name: "read_file", arguments: JSON.stringify({ path: `${index}.txt` }) }],
      });
      messages.push({ role: "tool", toolCallId: id, content: (chars === 500 ? "s" : "z").repeat(chars) });
    });

    const actions = await prepareContext({
      messages,
      tools: [],
      provider: new FailingProvider(),
      model: "test",
      config: resolveContextConfig({ window: 100_000, reserveOutputTokens: 0 }),
    });

    const toolResults = messages.filter((m) => m.role === "tool");
    expect(toolResults).toHaveLength(20);
    // Old break stopped at keepRecent 4 (positions 12..15 are 500-char results
    // that pruneToolOutputs skips), never reaching keepRecent 2 to stub 16 and 17.
    expect(toolResults[16]?.content).toContain("elided");
    expect(toolResults[17]?.content).toContain("elided");
    expect(toolResults[18]?.content.startsWith("z")).toBe(true);
    expect(toolResults[19]?.content.startsWith("z")).toBe(true);
    expect(actions.some((a) => a.action === "prune")).toBe(true);
    expect(estimateConversationTokens(messages)).toBeLessThanOrEqual(65_000);
  });

  it("rolls back an inserted summary replacement if post-replacement estimation throws", async () => {
    const messages = chatHistory(60, 2_000);
    const beforeSnapshot = structuredClone(messages);
    const base = estimateConversationTokens(messages);
    const window = Math.ceil(base / 0.85);
    const config = resolveContextConfig({ window, reserveOutputTokens: 0 });
    const summaryCircuit = { failures: 0, paused: false };
    let estimateCalls = 0;
    const estimateProvider: Provider = {
      estimateInputTokens({ messages: list }) {
        estimateCalls += 1;
        // Call 1 prices the initial history; call 2 runs right after splice.
        if (estimateCalls === 2) throw new Error("transient estimator failure");
        return estimateConversationTokens(list);
      },
      async *stream() {
        yield { type: "done", finishReason: "stop", message: { content: "short summary", toolCalls: [] } };
      },
    };

    const actions = await prepareContext({
      messages,
      tools: [],
      provider: estimateProvider,
      model: "main",
      config,
      summaryCircuit,
      useProviderEstimate: true,
    });

    expect(actions).toEqual([]);
    expect(messages).toEqual(beforeSnapshot);
    expect(summaryCircuit).toEqual({ failures: 1, paused: false });
  });
});
