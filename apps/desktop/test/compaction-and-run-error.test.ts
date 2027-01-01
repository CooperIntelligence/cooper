import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  RUN_ERROR_DETAIL_MAX_CHARS,
  SessionWriter,
  estimateContextTokens,
  hasSessionLocks,
  loadSession,
  pruneToolOutputs,
  sessionsDir,
  type AssistantMessage,
  type ChatRequest,
  type Message,
  type ProviderEvent,
} from "@cooper/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DraftStore } from "../src/drafts.js";
import type { DesktopEvent } from "../src/ipc.js";
import { DesktopRuntime } from "../src/runtime.js";

let replies: (AssistantMessage | Error)[] = [];
let requests: ChatRequest[] = [];
let events: DesktopEvent[] = [];
let directory = "";
let root = "";
let home = "";

vi.mock("@cooper/host", async (importOriginal) => {
  const host = await importOriginal<typeof import("@cooper/host")>();
  return {
    ...host,
    async prepareTools(...args: Parameters<typeof host.prepareTools>) {
      const prepared = await host.prepareTools(...args);
      return { ...prepared, tools: [] };
    },
    createProvider: () => ({
      async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
        requests.push({ ...request, messages: request.messages.slice() });
        const message = replies.shift();
        if (!message) throw new Error("No response scripted");
        if (message instanceof Error) throw message;
        yield { type: "done", message, finishReason: null };
      },
    }),
  };
});

const itWithLocks = it.skipIf(!hasSessionLocks());

beforeEach(async () => {
  directory = mkdtempSync(path.join(os.tmpdir(), "cooper-desktop-compact-err-"));
  root = path.join(directory, "project");
  home = path.join(directory, ".cooper");
  await Promise.all([mkdir(root), mkdir(home)]);
  await writeFile(path.join(home, "config.json"), JSON.stringify({
    protocol: "openai-chat", model: "test-model", baseURL: "http://127.0.0.1:1/v1", apiKey: "desktop-default-key",
    autoTitle: false,
  }));
  replies = [];
  requests = [];
  events = [];
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function multiActionHistory(): { messages: Message[]; postPruneEstimate: number } {
  const messages: Message[] = [];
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

itWithLocks("a multi-action prepareContext in Desktop writes exactly one checkpoint and one UI event with identical resume history", async () => {
  const { messages, postPruneEstimate } = multiActionHistory();
  const reserve = 100;
  const usable = Math.ceil(postPruneEstimate / 0.85);
  await writeFile(path.join(home, "config.json"), JSON.stringify({
    protocol: "openai-chat", model: "test-model", baseURL: "http://127.0.0.1:1/v1", apiKey: "desktop-default-key",
    autoTitle: false,
    context: { window: usable + reserve, reserveOutputTokens: reserve, compact: true },
  }));

  const writer = SessionWriter.create({ cwd: root, home, model: "test-model", version: 3 });
  for (const message of messages) {
    expect(writer.appendMessage(message)).toBeNull();
  }
  writer.close();

  const runtime = new DesktopRuntime(
    (event) => { events.push(event); },
    new DraftStore(path.join(directory, "drafts")),
    home,
    undefined,
    undefined,
    { autoTitle: false, systemLocale: () => "en-US" },
  );
  try {
    await runtime.openWorkspace(root);
    await runtime.newChat(writer.id);
    // Plenty of summary/final texts so multi-chunk summary + fold and the main reply all succeed.
    replies = Array.from({ length: 16 }, () => ({ content: "Condensed summary of earlier topics.", toolCalls: [] }));
    const result = await runtime.send("Final follow-up");
    expect(result.run?.status).toBe("completed");

    const compactedEvents = events.filter((event) => event.type === "context-compacted");
    expect(compactedEvents).toHaveLength(1);
    expect(compactedEvents[0]).toMatchObject({ type: "context-compacted", action: "summarize" });

    const rows = (await readFile(writer.file, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const checkpoints = rows.filter((row) => row.type === "checkpoint");
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({ action: "summarize" });

    // Main request is the last stream call, made with the compacted history.
    const mainRequest = requests.at(-1)!.messages;
    expect(mainRequest.some((message) => message.role === "user" && typeof message.content === "string" &&
      message.content.startsWith("[Earlier conversation summary"))).toBe(true);
    expect(checkpoints[0]!.messages).toEqual(mainRequest.slice(1));

    // Resume restores the exact effective history sent to the model (plus the new assistant reply).
    const saved = loadSession(writer.file);
    expect(saved.integrity.skippedRecords).toBe(0);
    expect(saved.integrity.synthesizedResults).toBe(0);
    expect(saved.messages.at(-1)?.role).toBe("assistant");
    expect(saved.messages.slice(0, -1)).toEqual(mainRequest.slice(1));
    expect(saved.messages).toEqual([...mainRequest.slice(1), saved.messages.at(-1)!]);
  } finally {
    await runtime.dispose();
  }
}, 30_000);

itWithLocks("Desktop local non-HTTP failures persist sanitized errorDetail on run-end while keeping reason provider-error", async () => {
  const apiKey = "desktop-local-secret-key-777";
  await writeFile(path.join(home, "config.json"), JSON.stringify({
    protocol: "openai-chat", model: "test-model", baseURL: "http://127.0.0.1:1/v1", apiKey,
    autoTitle: false,
  }));
  const localMessage =
    `Local budget construction failed with credential ${apiKey} (and ${apiKey})\r\nbad local state\n` +
    "q".repeat(1_000);
  replies = [new Error(localMessage)];

  const runtime = new DesktopRuntime(
    (event) => { events.push(event); },
    new DraftStore(path.join(directory, "drafts")),
    home,
    undefined,
    undefined,
    { autoTitle: false, systemLocale: () => "en-US" },
  );
  try {
    await runtime.openWorkspace(root);
    await expect(runtime.send("Trigger a local failure")).rejects.toThrow("Local budget construction failed");
    expect(runtime.getState()?.run).toMatchObject({ status: "failed", reason: "provider-error" });

    const sessionId = runtime.getState()!.sessionId!;
    const file = path.join(sessionsDir(root, home), `${sessionId}.jsonl`);
    const raw = readFileSync(file, "utf8");
    expect(raw).not.toContain(apiKey);

    const runEnds = raw.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((row) => row.type === "run-end");
    expect(runEnds).toHaveLength(1);
    const end = runEnds[0]!;
    expect(end).toMatchObject({
      status: "failed", reason: "provider-error", phase: "model", source: "observed",
    });
    const detail = end.errorDetail as string;
    expect(detail).toContain("Local budget construction failed with credential [redacted] (and [redacted])");
    expect(detail).not.toContain(apiKey);
    expect(detail).not.toMatch(/[\r\n]/);
    expect(Array.from(detail).length).toBeLessThanOrEqual(RUN_ERROR_DETAIL_MAX_CHARS);

    const loaded = loadSession(file);
    expect(loaded.integrity.skippedRecords).toBe(0);
    expect(loaded.runs.at(-1)?.end?.errorDetail).toBe(detail);
    expect(JSON.stringify(loaded.messages)).not.toContain("Local budget construction failed");
  } finally {
    await runtime.dispose();
  }
});
