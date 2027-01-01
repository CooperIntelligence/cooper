import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  RunMetricsCollector,
  SessionWriter,
  contextCompactedEvent,
  createSession,
  estimateContextTokens,
  loadSession,
  prepareContext,
  pruneToolOutputs,
  resolveContextConfig,
  runAgent,
  type AgentEvent,
  type ContextAction,
  type Message,
  type Provider,
} from "../src/index.js";

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

function makeWorkspace(): { root: string; home: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-compact-events-"));
  roots.push(root);
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  return { root, home };
}

/**
 * Calibrated so step 1 (`prune`) commits a reduction but the post-prune estimate
 * still exceeds `summarizeLimit` (and optionally `hardLimit`), forcing a second
 * distinct action kind in the very same `prepareContext` pass.
 */
function multiActionHistory(): { messages: Message[]; postPruneEstimate: number } {
  const messages: Message[] = [{ role: "system", content: "You are a test agent." }];
  for (let i = 0; i < 30; i += 1) {
    messages.push({ role: "user", content: `Topic ${i} ` + "u".repeat(4_000) });
    messages.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "read", arguments: "{}" }] });
    messages.push({ role: "tool", toolCallId: `c${i}`, content: "t".repeat(1_800) });
  }
  messages.push({ role: "user", content: "Latest question" });
  const copy = messages.map((message) => ({ ...message }));
  pruneToolOutputs(copy, { keepRecent: 2 });
  return { messages, postPruneEstimate: estimateContextTokens(copy, []) };
}

describe("context-compacted aggregation", () => {
  it("merges a multi-action list into one compatible event without dropping summary usage or cost", () => {
    const pruneAction: ContextAction = { action: "prune", before: 50_000, after: 36_000 };
    const summarizeAction: ContextAction = {
      action: "summarize",
      before: 36_000,
      after: 12_000,
      model: "summary-model",
      usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 },
      cost: { amount: 0.01, unit: "USD", source: "usage.cost" },
    };
    const input = [pruneAction, summarizeAction];
    const event = contextCompactedEvent(input);
    expect(event.type).toBe("context-compacted");
    expect(event.action).toBe("summarize");
    expect(event.before).toBe(50_000);
    expect(event.after).toBe(12_000);
    expect(event.actions).toEqual(input);
    expect(event.actions).not.toBe(input);
    expect(event.model).toBe("summary-model");
    expect(event.usage).toEqual({ inputTokens: 200, outputTokens: 30, totalTokens: 230 });
    expect(event.cost).toEqual({ amount: 0.01, unit: "USD", source: "usage.cost" });

    const noSummary = contextCompactedEvent([
      pruneAction,
      { action: "truncate", before: 36_000, after: 25_000 },
    ]);
    expect(noSummary.action).toBe("truncate");
    expect(noSummary.before).toBe(50_000);
    expect(noSummary.after).toBe(25_000);
    expect(noSummary.actions?.map((action) => action.action)).toEqual(["prune", "truncate"]);
    expect(noSummary.model).toBeUndefined();
    expect(noSummary.usage).toBeUndefined();
    expect(noSummary.cost).toBeUndefined();
  });

  it("yields one event and writes one checkpoint for a real prune+summarize pass, with identical resume history and single-counted metrics", async () => {
    const { root, home } = makeWorkspace();
    const { messages, postPruneEstimate } = multiActionHistory();
    // usable = postPrune / 0.85 => summarizeLimit = 0.8*usable < postPrune < hardLimit = 0.92*usable.
    const usable = Math.ceil(postPruneEstimate / 0.85);

    const summaryUsage = { inputTokens: 200, outputTokens: 25, totalTokens: 225 };
    let mainCalls = 0;
    let mainRequestMessages: Message[] = [];
    const mainProvider: Provider = {
      estimateInputTokens(request) {
        return estimateContextTokens(request.messages, request.tools);
      },
      async *stream(request) {
        mainCalls += 1;
        mainRequestMessages = request.messages.map((message) => structuredClone(message));
        yield { type: "done", finishReason: "stop", message: { role: "assistant", content: "Main answer", toolCalls: [] } };
      },
    };
    const summaryProvider: Provider = {
      async *stream() {
        yield {
          type: "done",
          finishReason: "stop",
          usage: summaryUsage,
          message: { role: "assistant", content: "Condensed summary of earlier topics and file reads.", toolCalls: [] },
        };
      },
    };

    const sanity = await prepareContext({
      messages: messages.map((message) => ({ ...message })),
      tools: [],
      provider: mainProvider,
      model: "test-model",
      config: resolveContextConfig({ window: usable, reserveOutputTokens: 0 }),
      useProviderEstimate: true,
      summarizer: { provider: summaryProvider, model: "summary-model" },
    });
    expect(sanity.map((action) => action.action)).toEqual(["prune", "summarize"]);

    const writer: SessionWriter = createSession({ cwd: root, home, model: "test-model" });
    try {
      for (const message of messages) {
        if (message.role !== "system") writer.appendMessage(message);
      }
      const collector = new RunMetricsCollector({ runId: "run-1", model: "test-model", mode: "ask" });
      const compactedEvents: Extract<AgentEvent, { type: "context-compacted" }>[] = [];
      let snapshotAtCompaction: Message[] = [];

      for await (const event of runAgent({
        provider: mainProvider,
        model: "test-model",
        tools: [],
        messages,
        context: { root },
        mode: "ask",
        contextBudget: { window: usable, reserveOutputTokens: 0 },
        summarizer: { provider: summaryProvider, model: "summary-model" },
        useProviderEstimate: true,
      })) {
        collector.record(event);
        if (event.type === "context-compacted") {
          compactedEvents.push(event);
          snapshotAtCompaction = messages
            .filter((message) => message.role !== "system")
            .map((message) => structuredClone(message));
        }
        expect(writer.recordEvent(event, messages)).toBeNull();
      }

      expect(mainCalls).toBe(1);
      expect(compactedEvents).toHaveLength(1);
      const event = compactedEvents[0]!;
      expect(event.action).toBe("summarize");
      expect(event.actions?.map((action) => action.action)).toEqual(["prune", "summarize"]);
      expect(event.before).toBe(event.actions![0]!.before);
      expect(event.after).toBe(event.actions!.at(-1)!.after);
      expect(event.after).toBeLessThan(event.before);
      expect(event.model).toBe("summary-model");
      expect(event.usage).toMatchObject({ inputTokens: 200, outputTokens: 25 });

      // Live model input after compaction is exactly the snapshot taken at the event.
      expect(mainRequestMessages.filter((message) => message.role !== "system")).toEqual(snapshotAtCompaction);

      const rawLines = fs.readFileSync(writer.file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      const checkpoints = rawLines.filter((row) => row.type === "checkpoint");
      expect(checkpoints).toHaveLength(1);
      expect(checkpoints[0]).toMatchObject({ action: "summarize" });
      expect(checkpoints[0].messages).toEqual(snapshotAtCompaction);

      const loaded = loadSession(writer.file);
      const liveNonSystem = messages.filter((message) => message.role !== "system");
      expect(loaded.messages).toEqual(liveNonSystem);
      expect(loaded.messages.slice(0, snapshotAtCompaction.length)).toEqual(snapshotAtCompaction);
      expect(loaded.integrity.skippedRecords).toBe(0);
      expect(loaded.integrity.synthesizedResults).toBe(0);

      const summary = collector.finish("completed", null, 0, 5_000);
      expect(summary.compactions).toBe(1);
      expect(summary.compactionDetails).toHaveLength(1);
      expect(summary.compactionDetails[0]).toMatchObject({
        action: "summarize",
        actions: ["prune", "summarize"],
        before: event.before,
        after: event.after,
        saved: event.before - event.after,
        model: "summary-model",
      });
      // Summary usage is kept once and never lost or counted per action kind.
      expect(summary.tokens).toMatchObject(summary.compactionDetails[0]!.tokens!);
      expect(summary.compactionDetails[0]!.tokens?.inputTokens).toBeGreaterThanOrEqual(200);
    } finally {
      writer.close();
    }
  });

  it("emits one prune+truncate event and one checkpoint when summarization is disabled above the hard limit", async () => {
    const { root, home } = makeWorkspace();
    const { messages, postPruneEstimate } = multiActionHistory();
    // postPruneEstimate > hardLimit (0.92 * usable) -> prune still leaves us above hardLimit, then truncate drops groups.
    const usable = Math.ceil(postPruneEstimate / 0.96);
    const mainProvider: Provider = {
      estimateInputTokens(request) {
        return estimateContextTokens(request.messages, request.tools);
      },
      async *stream() {
        yield { type: "done", finishReason: "stop", message: { role: "assistant", content: "Recovered answer", toolCalls: [] } };
      },
    };

    const writer = createSession({ cwd: root, home, model: "test-model" });
    try {
      for (const message of messages) {
        if (message.role !== "system") writer.appendMessage(message);
      }
      const compactedEvents: Extract<AgentEvent, { type: "context-compacted" }>[] = [];
      for await (const event of runAgent({
        provider: mainProvider,
        model: "test-model",
        tools: [],
        messages,
        context: { root },
        mode: "ask",
        contextBudget: { window: usable, reserveOutputTokens: 0 },
        summarizer: null,
        useProviderEstimate: true,
      })) {
        if (event.type === "context-compacted") compactedEvents.push(event);
        expect(writer.recordEvent(event, messages)).toBeNull();
      }

      expect(compactedEvents).toHaveLength(1);
      expect(compactedEvents[0]!.action).toBe("truncate");
      expect(compactedEvents[0]!.actions?.map((action) => action.action)).toEqual(["prune", "truncate"]);
      expect(compactedEvents[0]!.model).toBeUndefined();
      expect(compactedEvents[0]!.usage).toBeUndefined();

      const rawLines = fs.readFileSync(writer.file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(rawLines.filter((row) => row.type === "checkpoint")).toHaveLength(1);
      expect(loadSession(writer.file).messages).toEqual(messages.filter((message) => message.role !== "system"));
    } finally {
      writer.close();
    }
  });

  it("emits one aggregated event and one checkpoint for a forced overflow-retry compaction producing prune+truncate", async () => {
    const { root, home } = makeWorkspace();
    const { messages } = multiActionHistory();
    let mainCalls = 0;
    let retryRequestMessages: Message[] = [];
    const provider: Provider = {
      estimateInputTokens(request) {
        return estimateContextTokens(request.messages, request.tools);
      },
      async *stream(request) {
        mainCalls += 1;
        if (mainCalls === 1) {
          throw Object.assign(new Error("maximum context length exceeded"), { status: 400 });
        }
        retryRequestMessages = request.messages.map((message) => structuredClone(message));
        yield { type: "done", finishReason: "stop", message: { role: "assistant", content: "After forced compaction", toolCalls: [] } };
      },
    };
    const writer = createSession({ cwd: root, home, model: "test-model" });
    try {
      for (const message of messages) {
        if (message.role !== "system") writer.appendMessage(message);
      }
      const compactedEvents: Extract<AgentEvent, { type: "context-compacted" }>[] = [];
      for await (const event of runAgent({
        provider, model: "test-model", tools: [], messages,
        context: { root }, mode: "ask",
        // Huge normal window so turn-start compaction is a no-op; only overflow retry compacts.
        contextBudget: { window: 2_000_000, reserveOutputTokens: 0 },
        summarizer: null, retryModelRequests: false,
      })) {
        if (event.type === "context-compacted") compactedEvents.push(event);
        expect(writer.recordEvent(event, messages)).toBeNull();
      }

      expect(mainCalls).toBe(2);
      expect(compactedEvents).toHaveLength(1);
      expect(compactedEvents[0]!.actions?.map((action) => action.action)).toEqual(["prune", "truncate"]);
      expect(compactedEvents[0]!.action).toBe("truncate");

      const rows = fs.readFileSync(writer.file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(rows.filter((row) => row.type === "checkpoint")).toHaveLength(1);

      const loaded = loadSession(writer.file);
      const retryNonSystem = retryRequestMessages.filter((message) => message.role !== "system");
      expect(loaded.messages.slice(0, retryNonSystem.length)).toEqual(retryNonSystem);
      expect(loaded.messages).toEqual(messages.filter((message) => message.role !== "system"));
    } finally {
      writer.close();
    }
  });
});
