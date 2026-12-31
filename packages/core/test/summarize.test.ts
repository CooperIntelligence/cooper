import { describe, expect, it } from "vitest";
import type { Message } from "../src/types.js";
import type { ChatRequest, Provider } from "../src/provider/types.js";
import { summarizeMessages, chunkMessages } from "../src/context/summarize.js";

const SYSTEM: Message = { role: "system", content: "sys" };

function transcriptOf(request: ChatRequest): string {
  return request.messages.find((m) => m.role === "user")?.content ?? "";
}

describe("summarizeMessages", () => {
  it("passes every partial summary untruncated into the fold requests", async () => {
    const foldInputs: string[] = [];
    let chunkCounter = 0;
    const provider: Provider = {
      async *stream(request) {
        const input = transcriptOf(request);
        // Source chunks contain USER: lines; fold batches contain PART i: blocks.
        if (input.includes("PART ")) {
          foldInputs.push(input);
          yield { type: "done", finishReason: "stop", message: { content: "Final merged summary.", toolCalls: [] } };
          return;
        }
        chunkCounter += 1;
        const text = `Summary of chunk ${chunkCounter}: ` + `${"note ".repeat(450)}` + `ChunkEnd_${chunkCounter}`;
        yield { type: "done", finishReason: "stop", message: { content: text, toolCalls: [] } };
      },
    };

    const messages: Message[] = [SYSTEM];
    for (let index = 0; index < 6; index += 1) {
      messages.push({ role: "user", content: `Topic ${index} ` + "u".repeat(2_000) });
    }

    const summary = await summarizeMessages({
      provider,
      model: "summary-model",
      messages,
      chunkTokens: 400,
      budgetTokens: 1_200,
    });

    expect(chunkCounter).toBeGreaterThan(2);
    expect(foldInputs.length).toBeGreaterThan(0);
    expect(summary).toBe("Final merged summary.");

    const allFoldText = foldInputs.join("\n");
    for (let id = 1; id <= chunkCounter; id += 1) {
      expect(allFoldText).toContain(`ChunkEnd_${id}`);
    }
    // A fold carrying two full partials exceeds MAX_MESSAGE_CHARS (1,200), proving
    // partials were not pushed through renderMessage's per-message truncation.
    expect(foldInputs.some((input) => input.length > 1_200)).toBe(true);
  });

  it("rejects summarizer responses truncated by output or context limits", async () => {
    for (const finishReason of [
      "length",
      "max_tokens",
      "model_context_window_exceeded",
      "content_filter",
      "refusal",
      "pause_turn",
    ]) {
      const provider: Provider = {
        async *stream() {
          yield { type: "text", delta: "half a summary" };
          yield { type: "done", finishReason, message: { content: "half a summary", toolCalls: [] } };
        },
      };
      await expect(summarizeMessages({
        provider, model: "m", messages: [{ role: "user", content: "hello" }],
      })).rejects.toThrow(finishReason);
    }
  });

  it("rejects a stream that ends without a done event", async () => {
    const provider: Provider = {
      async *stream() {
        yield { type: "text", delta: "partial text before drop" };
      },
    };
    await expect(summarizeMessages({
      provider, model: "m", messages: [{ role: "user", content: "hello" }],
    })).rejects.toThrow(/before summary completion/);
  });

  it("sizes chunks by rendered transcript rather than continuation payloads", () => {
    const messages: Message[] = [];
    for (let index = 0; index < 20; index += 1) {
      messages.push({
        role: "assistant",
        content: `short reply ${index}`,
        continuation: {
          protocol: "openai-chat",
          endpoint: "e",
          model: "m",
          scope: "message",
          messageAnchor: "a",
          payload: { reasoningContent: "x".repeat(60_000) },
        },
      });
    }
    const chunks = chunkMessages(messages, 4_000);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toHaveLength(20);
  });
});
