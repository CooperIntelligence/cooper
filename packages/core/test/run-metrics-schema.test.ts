import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  RunMetricsCollector,
  estimateContextTokens,
  pruneToolOutputs,
  runAgent,
  type Message,
  type Provider,
  type ProviderCost,
  type RunMetricsSummary,
} from "../src/index.js";

// `ajv` is NOT a declared dependency of any workspace package.json, so this guard
// checks real collector output against docs/run-metrics.schema.json directly
// (strict additionalProperties:false key sets, enums and field types) without
// importing undeclared packages.
const schemaPath = fileURLToPath(new URL("../../../docs/run-metrics.schema.json", import.meta.url));
const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as {
  required: string[];
  $defs: Record<string, Record<string, any>>;
};

function history(): Message[] {
  const messages: Message[] = [{ role: "system", content: "You are a test agent." }];
  for (let i = 0; i < 30; i += 1) {
    messages.push({ role: "user", content: `Topic ${i} ` + "u".repeat(4_000) });
    messages.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "read", arguments: "{}" }] });
    messages.push({ role: "tool", toolCallId: `c${i}`, content: "t".repeat(1_800) });
  }
  messages.push({ role: "user", content: "Latest question" });
  return messages;
}

async function runCollector(mode: "prune-only" | "cost-string" | "cost-null"): Promise<RunMetricsSummary> {
  const base = history();
  const copy = base.map((message) => ({ ...message }));
  pruneToolOutputs(copy, { keepRecent: 2 });
  const postPrune = estimateContextTokens(copy, []);
  const cost: ProviderCost = mode === "cost-string"
    ? { amount: 0.0125, unit: "USD", source: "usage.cost" }
    : { amount: 3, unit: null, source: "usage.cost" };
  const main: Provider = {
    estimateInputTokens(request) {
      return estimateContextTokens(request.messages, request.tools);
    },
    async *stream() {
      yield { type: "done", finishReason: "stop", message: { role: "assistant", content: "Main answer", toolCalls: [] } };
    },
  };
  const sum: Provider = {
    async *stream() {
      yield {
        type: "done",
        finishReason: "stop",
        usage: { inputTokens: 120, outputTokens: 20, totalTokens: 140 },
        ...(mode === "prune-only" ? {} : { cost }),
        message: { role: "assistant", content: "Short summary of prior topics.", toolCalls: [] },
      };
    },
  };
  const window = mode === "prune-only" ? postPrune + 4_000 : Math.ceil(postPrune / 0.85);
  const summarizer = mode === "prune-only" ? null : { provider: sum, model: "summary-model" };
  const collector = new RunMetricsCollector({ runId: `run-${mode}`, model: "test-model", mode: "ask", protocol: "anthropic-messages" });
  for await (const event of runAgent({
    provider: main, model: "test-model", tools: [], messages: history(), context: { root: process.cwd() },
    mode: "ask", contextBudget: { window, reserveOutputTokens: 0 }, summarizer, useProviderEstimate: true,
  })) {
    collector.record(event);
  }
  return collector.finish("completed", null, 0, 5_000);
}

describe("run-metrics.schema.json compaction definition drift guard", () => {
  it("covers every real compactionDetails shape under strict additionalProperties:false and matches docs field list", async () => {
    const compaction = schema.$defs.compaction!;
    const tokensDef = schema.$defs.tokens!;
    expect(compaction.additionalProperties).toBe(false);
    expect(tokensDef.additionalProperties).toBe(false);

    const declaredKeys = Object.keys(compaction.properties);
    expect(compaction.properties.actions).toEqual({
      type: "array",
      items: { enum: ["prune", "summarize", "truncate"] },
    });
    expect(compaction.properties.model).toEqual({ type: "string" });
    expect(compaction.properties.cost.additionalProperties).toBe(false);

    // Also run one real multi-action prune+summarize event carrying explicit cost/usage/model via collector.record.
    const extraCollector = new RunMetricsCollector({ runId: "direct", model: "test-model", mode: "ask" });
    extraCollector.record({
      type: "context-compacted",
      action: "summarize",
      before: 50_000,
      after: 12_000,
      actions: [
        { action: "prune", before: 50_000, after: 36_000 },
        { action: "summarize", before: 36_000, after: 12_000 },
      ],
      model: "summary-model",
      usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 },
      cost: { amount: 0.01, unit: "credits", source: "usage.cost" },
    });
    const summaries = [
      await runCollector("prune-only"),
      await runCollector("cost-string"),
      await runCollector("cost-null"),
      extraCollector.finish("completed", null, 0, 1_000),
    ];

    let sawPurePrune = false;
    let sawMultiActions = false;
    let sawStringCost = false;
    let sawNullUnitCost = false;
    for (const summary of summaries) {
      for (const key of schema.required) expect(summary).toHaveProperty(key);
      expect(summary.compactionDetails.length).toBeGreaterThan(0);
      for (const item of summary.compactionDetails) {
        // Strict additionalProperties: false -> emitted keys must all be declared in $defs.compaction.properties.
        expect(Object.keys(item).every((key) => declaredKeys.includes(key))).toBe(true);
        expect(Object.keys(compaction.properties).length).toBe(declaredKeys.length);
        for (const required of compaction.required) expect(item).toHaveProperty(required);

        expect(typeof item.at).toBe("string");
        expect(["prune", "summarize", "truncate"]).toContain(item.action);
        expect(typeof item.before).toBe("number");
        expect(typeof item.after).toBe("number");
        expect(typeof item.saved).toBe("number");

        // actions is an array of string enums (NOT objects).
        expect(item.actions).toBeDefined();
        expect(Array.isArray(item.actions)).toBe(true);
        for (const step of item.actions!) {
          expect(typeof step).toBe("string");
          expect(compaction.properties.actions.items.enum).toContain(step);
        }
        if (item.actions!.length === 1 && item.action === "prune") sawPurePrune = true;
        if (item.actions!.length > 1) sawMultiActions = true;

        if (item.model !== undefined) {
          expect(compaction.properties.model.type).toBe("string");
          expect(typeof item.model).toBe("string");
        }
        if (item.usage !== undefined) {
          expect(compaction.properties.usage.type).toBe("object");
          expect(typeof item.usage).toBe("object");
        }
        if (item.tokens !== undefined) {
          expect(Object.keys(item.tokens).every((key) => Object.keys(tokensDef.properties).includes(key))).toBe(true);
          for (const required of tokensDef.required) expect(item.tokens).toHaveProperty(required);
        }
        if (item.cost !== undefined) {
          const costSchema = compaction.properties.cost;
          expect(costSchema.additionalProperties).toBe(false);
          expect(Object.keys(item.cost).every((key) => Object.keys(costSchema.properties).includes(key))).toBe(true);
          for (const required of costSchema.required) expect(item.cost).toHaveProperty(required);
          expect(costSchema.properties.amount.type).toBe("number");
          expect(typeof item.cost.amount).toBe("number");
          expect(costSchema.properties.unit.type).toEqual(["string", "null"]);
          expect(item.cost.unit === null || typeof item.cost.unit === "string").toBe(true);
          expect(costSchema.properties.source.type).toBe("string");
          expect(typeof item.cost.source).toBe("string");
          if (item.cost.unit === null) sawNullUnitCost = true;
          else if (typeof item.cost.unit === "string") sawStringCost = true;
        }
      }
    }
    expect(sawPurePrune).toBe(true);
    expect(sawMultiActions).toBe(true);
    expect(sawStringCost).toBe(true);
    expect(sawNullUnitCost).toBe(true);

    // Field list in docs/run-metrics.md stays in sync with the declared property set.
    const docPath = fileURLToPath(new URL("../../../docs/run-metrics.md", import.meta.url));
    const markdown = fs.readFileSync(docPath, "utf8");
    const compactionSection = markdown.slice(
      markdown.indexOf("### 压缩"),
      markdown.indexOf("### run.finished"),
    );
    expect(compactionSection.length).toBeGreaterThan(0);
    for (const key of declaredKeys) {
      expect(compactionSection).toContain(`\`${key}\``);
    }
  });
});
