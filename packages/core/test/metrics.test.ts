import { describe, expect, it } from "vitest";
import { RunMetricsCollector } from "../src/metrics.js";

describe("RunMetricsCollector", () => {
  it("keeps token buckets disjoint and computes weighted cache pressure", () => {
    const collector = new RunMetricsCollector({
      runId: "run-1",
      sessionId: "session-1",
      model: "test-model",
      protocol: "openai-chat",
      mode: "ask",
      startedAt: new Date(0),
      now: () => 1_000,
    });

    collector.record({ type: "turn-start", turn: 1 });
    collector.record({
      type: "assistant-done",
      content: "done",
      toolCalls: [],
      finishReason: "stop",
      durationMs: 800,
      ttftMs: 120,
      attempt: 1,
      usage: {
        inputTokens: 10,
        cacheReadTokens: 30,
        cacheWriteTokens: 20,
        outputTokens: 5,
        reasoningTokens: 2,
        totalTokens: 65,
      },
    });

    const summary = collector.finish("completed", null, 0, 1_500);
    expect(summary.tokens).toEqual({
      inputTokens: 10,
      cacheReadTokens: 30,
      cacheWriteTokens: 20,
      outputTokens: 5,
      reasoningTokens: 2,
      promptTokens: 60,
      totalTokens: 65,
    });
    expect(summary.cacheHitRate).toBe(0.5);
    expect(summary.timing.ttftMs).toBe(120);
    expect(summary.timing.ttftSamples).toBe(1);
    expect(summary.timing.modelMs).toBe(800);
    expect(summary.timing.outputTokensPerSecond).toBe(6.25);
    expect(summary.modelAttempts).toBe(0);
    expect(summary.requests).toBe(1);
  });

  it("counts failed attempts, tool outcomes, approvals, and compactions", () => {
    let now = 1_000;
    const collector = new RunMetricsCollector({
      runId: "run-2",
      model: "test-model",
      mode: "auto",
      startedAt: new Date(0),
      now: () => now,
    });

    collector.record({ type: "turn-start", turn: 1 });
    collector.record({ type: "model-attempt", turn: 1, attempt: 1, estimatedInputTokens: 100 });
    now = 1_100;
    collector.record({ type: "retry-wait", attempt: 2, maxAttempts: 3, delayMs: 200 });
    collector.record({ type: "model-attempt", turn: 1, attempt: 2, estimatedInputTokens: 100 });
    now = 1_300;
    collector.record({
      type: "assistant-done",
      content: "",
      toolCalls: [{ id: "call-1", name: "read", arguments: '{"path":"a.ts"}' }],
      finishReason: "tool_calls",
      durationMs: 700,
      attempt: 2,
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
    });
    collector.record({
      type: "tool-start",
      call: { id: "call-1", name: "read", arguments: '{"path":"a.ts"}' },
      summary: "read a.ts",
      actionKind: "fs.read",
      mutable: false,
    });
    collector.record({
      type: "tool-approval",
      call: { id: "call-1", name: "read", arguments: '{"path":"a.ts"}' },
      summary: "read a.ts",
      outcome: "allow",
    });
    now = 1_350;
    collector.record({
      type: "tool-end",
      call: { id: "call-1", name: "read", arguments: '{"path":"a.ts"}' },
      summary: "read a.ts",
      result: { content: "contents" },
      isError: false,
      denied: false,
      durationMs: 50,
      actionKind: "fs.read",
      mutable: false,
      approvalWaitMs: 250,
    });
    collector.record({
      type: "context-compacted",
      action: "summarize",
      before: 1_000,
      after: 400,
      usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
    });

    const summary = collector.finish("completed", null, 0, 2_000);
    expect(summary.modelAttempts).toBe(2);
    expect(summary.requests).toBe(1);
    expect(summary.retries).toBe(1);
    expect(summary.toolCalls).toBe(1);
    expect(summary.approvals).toBe(1);
    expect(summary.compactions).toBe(1);
    expect(summary.tokens).toMatchObject({
      inputTokens: 140,
      outputTokens: 20,
      promptTokens: 140,
      totalTokens: 160,
    });
    expect(summary.toolDetails[0]).toMatchObject({
      callId: "call-1",
      name: "read",
      actionKind: "fs.read",
      mutable: false,
      status: "ok",
      approval: "allow",
      approvalWaitMs: 250,
      outputChars: 8,
    });
    expect(summary.toolBreakdown).toEqual([
      { name: "read", calls: 1, errors: 0, denied: 0, durationMs: 50 },
    ]);
    expect(summary.timing).toMatchObject({
      modelMs: 700,
      toolMs: 50,
      approvalWaitMs: 250,
      wallMs: 2_000,
    });
    expect(summary.compactionDetails[0]).toMatchObject({ saved: 600 });
    expect(summary.toolDetails[0]?.durationMs).toBe(50);
  });

  it("records a denied tool without charging its policy wait to tool time", () => {
    const collector = new RunMetricsCollector({
      runId: "run-3",
      model: "test-model",
      mode: "plan",
      startedAt: new Date(0),
      now: () => 100,
    });
    collector.record({ type: "turn-start", turn: 1 });
    collector.record({
      type: "tool-end",
      call: { id: "call-d", name: "write", arguments: "{}" },
      summary: "write a.ts",
      result: { content: "Permission denied", isError: true },
      isError: true,
      denied: true,
      durationMs: 5,
      actionKind: "fs.write",
      mutable: true,
    });
    const summary = collector.finish("completed", null, 2, 200);
    expect(summary.toolDenied).toBe(1);
    expect(summary.toolErrors).toBe(0);
    expect(summary.timing.toolMs).toBe(0);
    expect(summary.exitCode).toBe(2);
  });

  it("bills Auto reviewer calls in the run total and as a separate breakdown", () => {
    let now = 1_000;
    const collector = new RunMetricsCollector({
      runId: "run-4",
      model: "test-model",
      mode: "auto",
      startedAt: new Date(0),
      now: () => now,
    });
    collector.record({ type: "turn-start", turn: 1 });
    now = 1_100;
    collector.record({
      type: "review-completed",
      call: { id: "call-1", name: "shell", arguments: "{}" },
      toolName: "shell",
      review: {
        decision: "allow",
        reason: "routine",
        call: {
          model: "review-model",
          durationMs: 400,
          usage: {
            inputTokens: 40,
            cacheReadTokens: 10,
            outputTokens: 5,
            totalTokens: 55,
          },
        },
      },
    });
    now = 1_200;
    collector.record({
      type: "tool-end",
      call: { id: "call-1", name: "shell", arguments: "{}" },
      summary: "run git status",
      result: { content: "clean" },
      isError: false,
      denied: false,
      durationMs: 50,
      actionKind: "exec",
      mutable: true,
      approvalWaitMs: 400,
    });

    const summary = collector.finish("completed", null, 0, 2_000);
    expect(summary.reviewer).toEqual({
      calls: 1,
      allow: 1,
      deny: 0,
      ask: 0,
      usageCalls: 1,
      durationMs: 400,
      tokens: {
        inputTokens: 40,
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
        outputTokens: 5,
        reasoningTokens: 0,
        promptTokens: 50,
        totalTokens: 55,
      },
    });
    expect(summary.tokens).toMatchObject({
      inputTokens: 40,
      cacheReadTokens: 10,
      outputTokens: 5,
      promptTokens: 50,
      totalTokens: 55,
    });
    expect(summary.reviewDetails[0]).toMatchObject({
      callId: "call-1",
      name: "shell",
      model: "review-model",
      decision: "allow",
      durationMs: 400,
    });
    expect(summary.timing.reviewerMs).toBe(400);
    expect(summary.timing.modelMs).toBe(400);
    expect(summary.timing.approvalWaitMs).toBe(400);
  });

  it("records provider-reported cost as an observation without summing it", () => {
    const collector = new RunMetricsCollector({
      runId: "run-cost",
      model: "test-model",
      mode: "ask",
      startedAt: new Date(0),
      now: () => 1_000,
    });
    const cost = { amount: 0.42, unit: "credits", source: "usage.cost" };
    collector.record({ type: "turn-start", turn: 1 });

    const request = collector.record({
      type: "assistant-done",
      content: "ok",
      toolCalls: [],
      finishReason: "stop",
      durationMs: 100,
      attempt: 1,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      cost,
    });
    expect(request).toMatchObject({ type: "request.completed", cost });

    const review = collector.record({
      type: "review-completed",
      call: { id: "call-1", name: "shell", arguments: "{}" },
      toolName: "shell",
      review: {
        decision: "allow",
        reason: "routine",
        call: { model: "review-model", durationMs: 5, cost },
      },
    });
    expect(review).toMatchObject({ type: "reviewer.completed", cost });

    const compaction = collector.record({
      type: "context-compacted",
      action: "summarize",
      before: 100,
      after: 40,
      cost,
    });
    expect(compaction).toMatchObject({ type: "context.compacted", cost });

    const summary = collector.finish("completed", null, 0, 1_000);
    expect(summary.requestDetails[0]?.cost).toEqual(cost);
    expect(summary.reviewDetails[0]?.cost).toEqual(cost);
    expect(summary.compactionDetails[0]?.cost).toEqual(cost);
    // The run summary never gains a money total of its own.
    expect(summary).not.toHaveProperty("cost");
    expect(summary).not.toHaveProperty("totalCost");
  });
});
