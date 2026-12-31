import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AnthropicProvider } from "../src/provider/anthropic.js";
import { OpenAICompatibleProvider } from "../src/provider/openai-compatible.js";
import { OpenAIResponsesProvider } from "../src/provider/openai-responses.js";
import type { Provider } from "../src/provider/types.js";
import { createAutoReviewer } from "../src/reviewer.js";
import { execAction } from "../src/permission/action.js";
import type { AskResolverInput } from "../src/permission/ask.js";
import { summarizeMessages } from "../src/context/summarize.js";

type Captured = { url: string; body: Record<string, unknown> };

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
});

async function mockProviderServer(kind: "chat" | "responses" | "anthropic") {
  const captured: Captured[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      captured.push({ url: req.url ?? "", body: JSON.parse(raw || "{}") as Record<string, unknown> });
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (kind === "chat") {
        res.end(
          'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n' +
          'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
          "data: [DONE]\n\n",
        );
      } else if (kind === "responses") {
        res.end(
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","object":"response","created_at":1,"status":"completed","model":"m","output":[{"type":"message","id":"msg1","status":"completed","role":"assistant","content":[{"type":"output_text","text":"ok","annotations":[]}]}],"parallel_tool_calls":true,"tool_choice":"auto","tools":[],"top_p":1,"metadata":{}}}\n\n',
        );
      } else {
        res.end(
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg1","type":"message","role":"assistant","content":[],"model":"m","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":5,"output_tokens":1}}}\n\n' +
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n' +
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}\n\n' +
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        );
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { baseURL, captured };
}

async function drain(provider: Provider, request: Parameters<Provider["stream"]>[0]): Promise<void> {
  for await (const _event of provider.stream(request)) {
    // consume
  }
}

describe("auxiliary ChatRequest parameters over the wire", () => {
  it("openai-chat ignores constructor modelOptions on purpose requests and keeps main turns unchanged", async () => {
    const { baseURL, captured } = await mockProviderServer("chat");
    const provider = new OpenAICompatibleProvider({
      apiKey: "k", baseURL,
      modelOptions: { model: "m", reasoningEffort: "xhigh", maxOutputTokens: 64_000 },
    });
    const base = { model: "m", messages: [{ role: "user" as const, content: "hi" }], tools: [] };
    await drain(provider, { ...base });
    await drain(provider, { ...base, purpose: "summary", reasoningEffort: "low", maxOutputTokens: 4_096 });
    await drain(provider, { ...base, model: "mimo-flash", purpose: "review", reasoningEffort: "low", maxOutputTokens: 4_096 });
    // Auxiliary request without explicit effort/budget does not silently reuse main 64K budget.
    await drain(provider, { ...base, purpose: "summary" });

    expect(captured[0]?.body).toMatchObject({ model: "m", reasoning_effort: "xhigh", max_completion_tokens: 64_000 });
    expect(captured[1]?.body).toMatchObject({ model: "m", reasoning_effort: "low", max_completion_tokens: 4_096 });
    expect(captured[2]?.body).toMatchObject({ model: "mimo-flash", reasoning_effort: "low", max_completion_tokens: 4_096 });
    expect(captured[3]?.body?.reasoning_effort).toBeUndefined();
    expect(captured[3]?.body?.max_completion_tokens).toBeUndefined();
  });

  it("openai-responses omits showReasoning summary and constructor max tokens on auxiliary requests", async () => {
    const { baseURL, captured } = await mockProviderServer("responses");
    const provider = new OpenAIResponsesProvider({
      apiKey: "k", baseURL, maxOutputTokens: 64_000, requestReasoningSummary: true,
      modelOptions: { model: "m", reasoningEffort: "xhigh", maxOutputTokens: 64_000 },
    });
    const base = { model: "m", messages: [{ role: "user" as const, content: "hi" }], tools: [] };
    await drain(provider, { ...base });
    await drain(provider, { ...base, purpose: "review", reasoningEffort: "low", maxOutputTokens: 4_096 });
    await drain(provider, { ...base, purpose: "summary", maxOutputTokens: 4_096 });

    expect(captured[0]?.body).toMatchObject({
      model: "m", max_output_tokens: 64_000, reasoning: { summary: "auto", effort: "xhigh" },
    });
    expect(captured[1]?.body).toMatchObject({ model: "m", max_output_tokens: 4_096, reasoning: { effort: "low" } });
    expect(captured[1]?.body?.reasoning).not.toHaveProperty("summary");
    expect(captured[2]?.body?.max_output_tokens).toBe(4_096);
    expect(captured[2]?.body?.reasoning).toBeUndefined();
  });

  it("anthropic-messages only adds summarized adaptive thinking on main turns and respects explicit low effort", async () => {
    const { baseURL, captured } = await mockProviderServer("anthropic");
    const provider = new AnthropicProvider({
      apiKey: "k", baseURL, maxTokens: 64_000,
      modelOptions: { model: "claude-opus-4-6", reasoningEffort: "high", maxOutputTokens: 64_000 },
    });
    await drain(provider, { model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }], tools: [] });
    await drain(provider, {
      model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }], tools: [],
      purpose: "summary", reasoningEffort: "low", maxOutputTokens: 4_096,
    });
    await drain(provider, {
      model: "claude-3-5-sonnet-latest", messages: [{ role: "user", content: "hi" }], tools: [],
      purpose: "summary", reasoningEffort: "low", maxOutputTokens: 4_096,
    });
    // Auxiliary "minimal"/"none" on adaptive model maps to lowest supported effort "low".
    await drain(provider, {
      model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }], tools: [],
      purpose: "title", reasoningEffort: "none", maxOutputTokens: 1_024,
    });

    expect(captured[0]?.body).toMatchObject({
      max_tokens: 64_000, thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "high" },
    });
    expect(captured[1]?.body?.max_tokens).toBe(4_096);
    expect(captured[1]?.body?.output_config).toEqual({ effort: "low" });
    expect(captured[1]?.body?.thinking).toEqual({ type: "adaptive" });

    expect(captured[2]?.body?.max_tokens).toBe(4_096);
    expect(captured[2]?.body?.thinking).toBeUndefined();
    expect(captured[2]?.body?.output_config).toEqual({ effort: "low" });

    expect(captured[3]?.body?.max_tokens).toBe(1_024);
    expect(captured[3]?.body?.output_config).toEqual({ effort: "low" });
  });

  it("createAutoReviewer sends purpose review with its own low effort and output cap", async () => {
    const { baseURL, captured } = await mockProviderServer("chat");
    // Wrap chat mock to return JSON verdict as content.
    servers.pop();
    // Simpler: use a tiny provider that forwards through OpenAICompatibleProvider but intercepts HTTP? Use reviewer directly on chat server with custom verdict endpoint:
    const verdictServer = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        captured.push({ url: req.url ?? "", body: JSON.parse(raw || "{}") as Record<string, unknown> });
        res.writeHead(200, { "content-type": "text/event-stream" });
        const verdict = JSON.stringify({ decision: "allow", reason: "safe" });
        res.end(
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: verdict }, finish_reason: null }] })}\n\n` +
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        );
      });
    });
    servers.push(verdictServer);
    await new Promise<void>((resolve) => verdictServer.listen(0, "127.0.0.1", () => resolve()));
    const verdictBase = `http://127.0.0.1:${(verdictServer.address() as AddressInfo).port}`;
    const provider = new OpenAICompatibleProvider({
      apiKey: "k", baseURL: verdictBase,
      modelOptions: { model: "reviewer-m", reasoningEffort: "xhigh", maxOutputTokens: 64_000 },
    });
    const reviewer = createAutoReviewer(provider, "reviewer-m", { workspace: "/w", network: false, isolation: "none" });
    const input: AskResolverInput = {
      callId: "c1", toolName: "shell", summary: "ls", input: { command: "ls" },
      action: execAction("ls", "/w", { analyzable: true, segments: ["ls"] }),
      messages: [{ role: "user", content: "list files" }], context: { root: "/w" },
    };
    const review = await reviewer(input);
    expect(review.decision).toBe("allow");
    expect(captured[0]?.body).toMatchObject({
      model: "reviewer-m", reasoning_effort: "low", max_completion_tokens: 4_096,
    });
    expect(captured[0]?.body?.tools).toBeUndefined();
  });

  it("omits output_config on Anthropic wire for summary and reviewer when effort is explicitly null", async () => {
    const { baseURL, captured } = await mockProviderServer("anthropic");
    const provider = new AnthropicProvider({ apiKey: "k", baseURL });

    await summarizeMessages({
      provider,
      model: "claude-sonnet-4-5",
      messages: [{ role: "user", content: "hi" }],
      reasoningEffort: null,
      maxOutputTokens: 4_096,
    });
    const reviewer = createAutoReviewer(
      provider,
      "claude-sonnet-4-5",
      { workspace: "/w", network: false, isolation: "none" },
      { reasoningEffort: null, maxOutputTokens: 4_096 },
    );
    // Reviewer mock returns "ok" (not JSON verdict) -> fail-closed verdict, but request wire is captured.
    await reviewer({
      callId: "c1", toolName: "shell", summary: "ls", input: { command: "ls" },
      action: execAction("ls", "/w", { analyzable: true, segments: ["ls"] }),
      messages: [{ role: "user", content: "list" }], context: { root: "/w" },
    });

    expect(captured).toHaveLength(2);
    for (const entry of captured) {
      expect(entry.body.max_tokens).toBe(4_096);
      expect(entry.body.output_config).toBeUndefined();
    }
  });
});
