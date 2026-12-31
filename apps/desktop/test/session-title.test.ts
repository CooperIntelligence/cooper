import { existsSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadSession, readSessionTitle, sessionTitleFile, sessionsDir, listSessions, type AssistantMessage, type ChatRequest, type ProviderEvent } from "@cooper/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DraftStore } from "../src/drafts.js";
import type { DesktopEvent } from "../src/ipc.js";
import { DesktopRuntime } from "../src/runtime.js";

let replies: AssistantMessage[] = [];
let mainRequests: ChatRequest[] = [];

vi.mock("@cooper/host", async (importOriginal) => {
  const host = await importOriginal<typeof import("@cooper/host")>();
  return {
    ...host,
    createProvider: () => ({
      async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
        mainRequests.push({ ...request, messages: request.messages.slice() });
        const message = replies.shift();
        if (!message) throw new Error("No response scripted");
        yield { type: "done", message, finishReason: "stop" };
      },
    }),
  };
});

let directory: string;
let root: string;
let home: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "cooper-desktop-title-"));
  root = path.join(directory, "project");
  home = path.join(directory, ".cooper");
  await mkdir(root, { recursive: true });
  await mkdir(home, { recursive: true });
  replies = [];
  mainRequests = [];
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

function chatSse(text: string): string {
  return (
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
    "data: [DONE]\n\n"
  );
}

async function startTitleServer(onRequest?: () => Promise<string>): Promise<{
  url: string; calls: { body: Record<string, unknown>; auth?: string }[]; close: () => Promise<void>;
}> {
  const calls: { body: Record<string, unknown>; auth?: string }[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      calls.push({ body: JSON.parse(raw || "{}"), auth: req.headers.authorization });
      void (async () => {
        const text = onRequest ? await onRequest() : "修复登录重定向问题";
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(chatSse(text));
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

it("generates experimental title via auxiliary connection without blocking main turns, emits session-title and pins /rename", async () => {
  const server = await startTitleServer();
  const events: DesktopEvent[] = [];
  const runtime = new DesktopRuntime(
    (event) => { events.push(event); },
    new DraftStore(path.join(directory, "drafts")),
    home,
    undefined,
    undefined,
    { systemLocale: () => "en-US", autoTitle: true },
  );

  try {
    await writeFile(path.join(home, "config.json"), JSON.stringify({
      protocol: "openai-chat", model: "main-model", baseURL: "http://127.0.0.1:1/v1", apiKey: "main-key",
      auxiliary: {
        connections: { mimo: { protocol: "openai-chat", baseURL: server.url, apiKey: "mimo-desktop-key" } },
        model: { connection: "mimo", model: "mimo-flash" },
      },
    }));
    await runtime.openWorkspace(root);
    const done: AssistantMessage = { content: "Main turn reply.", toolCalls: [] };
    replies = [done];
    const first = await runtime.send("请帮我修复登录页在 token 过期后的跳转问题");
    expect(first.messages.at(-1)?.text).toBe("Main turn reply."); // main turn did not wait for title
    expect(first.sessions[0]?.title).toContain("请帮我修复登录页"); // preview before title lands

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "session-title" && e.title === "修复登录重定向问题")).toBe(true);
    }, { timeout: 15_000 });
    expect(server.calls).toHaveLength(1);
    expect(server.calls[0]!.auth).toBe("Bearer mimo-desktop-key");
    expect(server.calls[0]!.body).toMatchObject({ model: "mimo-flash", max_completion_tokens: 1024 });

    // Main model history contains no title prompt and no extra main model call.
    expect(mainRequests).toHaveLength(1);
    expect(mainRequests.every((r) => r.purpose === undefined)).toBe(true);

    const updated = runtime.getState()!;
    expect(updated.sessions[0]?.title).toBe("修复登录重定向问题");

    // Sidecar exists, .jsonl contains no title row and no skipped records.
    const jsonl = listSessions(sessionsDir(root, home))[0]!.file;
    expect(existsSync(sessionTitleFile(jsonl))).toBe(true);
    expect(readSessionTitle(jsonl)?.source).toBe("model");
    expect(loadSession(jsonl).integrity.skippedRecords).toBe(0);

    // /rename pins user title and prevents further automatic title calls.
    const renamed = await runtime.submit(updated.draft.key, "/rename 手动指定标题");
    expect(renamed.kind).toBe("command");
    if (renamed.kind !== "command") throw new Error("expected command result");
    expect(renamed.state.sessions[0]?.title).toBe("手动指定标题");

    replies = [done];
    await runtime.send("第二条消息");
    await new Promise((r) => setTimeout(r, 200));
    expect(server.calls).toHaveLength(1); // still just 1 title call total

    // Empty /rename and /rename on a fresh unsaved chat report command errors without writing sidecars.
    const emptyRename = await runtime.submit(renamed.state.draft.key, "/rename   ");
    expect(emptyRename).toMatchObject({ kind: "command-error", message: expect.stringContaining("Usage: /rename") });

    const fresh = await runtime.newChat();
    const freshRename = await runtime.submit(fresh!.draft.key, "/rename too-early");
    expect(freshRename).toMatchObject({
      kind: "command-error",
      message: expect.stringContaining("no saved session file"),
    });
  } finally {
    await runtime.dispose();
    await server.close();
  }
}, 30_000);

it("falls back to preview when title provider fails and /rename before any message writes no sidecar", async () => {
  // Endpoint returns 500 -> title fails once -> preview fallback.
  const server = http.createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(502); res.end("bad gateway"); }); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  let hits = 0;
  server.on("request", () => { hits += 1; });

  const runtime = new DesktopRuntime(
    () => {}, new DraftStore(path.join(directory, "drafts")), home, undefined, undefined,
    { systemLocale: () => "en-US", autoTitle: true },
  );
  try {
    await writeFile(path.join(home, "config.json"), JSON.stringify({
      protocol: "openai-chat", model: "main-model", baseURL: "http://127.0.0.1:1/v1", apiKey: "main-key",
      auxiliary: {
        connections: { mimo: { protocol: "openai-chat", baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: "k" } },
        model: { connection: "mimo", model: "mimo-flash" },
      },
    }));
    const opened = await runtime.openWorkspace(root);
    const pre = await runtime.submit(opened.draft.key, "/rename too-early");
    expect(pre.kind).toBe("command-error");

    replies = [{ content: "ok", toolCalls: [] }];
    const sent = await runtime.send("First message used as preview fallback title");
    await vi.waitFor(() => expect(hits).toBeGreaterThanOrEqual(1), { timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 200));
    expect(hits).toBe(1);
    const state = runtime.getState()!;
    expect(state.sessions[0]?.title).toContain("First message used as preview");
    expect(state.sessionId).toBe(sent.sessionId);
    expect(readSessionTitle(listSessions(sessionsDir(root, home))[0]!.file)).toBeUndefined();
  } finally {
    await runtime.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 20_000);

