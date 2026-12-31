import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRunCommandTool, hasSessionLocks, latestRuntimeNotice, SessionWriter, resumeSession, runCommandTool, sessionsDir, type AssistantMessage, type ChatRequest, type Message, type ProviderEvent, type Tool } from "@cooper/core";
import { parseSettings, readSettingsDocument, resolveConfig } from "@cooper/host";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DraftStore } from "../src/drafts.js";
import { DesktopConnection } from "../src/connection.js";
import type { DesktopEvent } from "../src/ipc.js";
import { DesktopRuntime, type CompactionConfirmRequest } from "../src/runtime.js";

let replies: (AssistantMessage | Error)[];
let reasoning: string[];
let requests: ChatRequest[];
let directory: string;
let root: string;
let home: string;
let target: string;
let runtime: DesktopRuntime;
let draftDirectory: string;
let approval: Promise<Extract<DesktopEvent, { type: "approval" }>>;
let events: DesktopEvent[];
let testTool: Tool | undefined;
const itWithLocks = it.skipIf(!hasSessionLocks());

/** Keep scripted `replies` exclusively for main-run assertions; title tests construct DesktopRuntime directly. */
class TestDesktopRuntime extends DesktopRuntime {
  constructor(
    emit: ConstructorParameters<typeof DesktopRuntime>[0],
    drafts: ConstructorParameters<typeof DesktopRuntime>[1],
    home?: string,
    useV2?: boolean,
    confirmCompaction?: ConstructorParameters<typeof DesktopRuntime>[4],
  ) {
    super(emit, drafts, home, useV2, confirmCompaction, { autoTitle: false, systemLocale: () => "en-US" });
  }
}

vi.mock("@cooper/host", async (importOriginal) => {
  const host = await importOriginal<typeof import("@cooper/host")>();
  return {
    ...host,
    async prepareTools(...args: Parameters<typeof host.prepareTools>) {
      const prepared = await host.prepareTools(...args);
      if (testTool) {
        const builtin = prepared.tools.findIndex(({ name }) => name === testTool?.name);
        if (builtin === -1) prepared.tools.push(testTool);
        else prepared.tools[builtin] = testTool;
      }
      return prepared;
    },
    createProvider: () => ({
      async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
        requests.push({ ...request, messages: request.messages.slice() });
        const message = replies.shift();
        if (!message) throw new Error("No response scripted");
        for (const delta of reasoning.splice(0)) yield { type: "reasoning", delta };
        if (message instanceof Error) throw message;
        if (message.content) yield { type: "text", delta: message.content };
        yield { type: "done", message, finishReason: null };
      },
    }),
  };
});

const read: AssistantMessage = {
  content: "", toolCalls: [{ id: "read", name: "read", arguments: '{"path":"target.txt"}' }],
};
const edit: AssistantMessage = {
  content: "", toolCalls: [{ id: "edit", name: "edit", arguments: '{"path":"target.txt","old_string":"old","new_string":"new"}' }],
};
const done: AssistantMessage = { content: "Finished.", toolCalls: [] };
const isModeNotice = (message: Message): boolean => message.role === "user" && message.runtime === "permission-mode";

async function waitUntil<T>(check: () => T | undefined, label: string): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = check();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "cooper-desktop-test-"));
  root = path.join(directory, "project");
  home = path.join(directory, ".cooper");
  target = path.join(root, "target.txt");
  draftDirectory = path.join(directory, "drafts");
  await Promise.all([mkdir(root), mkdir(home)]);
  await Promise.all([
    writeFile(target, "old\r\n"),
    writeFile(path.join(home, "config.json"), JSON.stringify({
      protocol: "openai-chat", model: "test-model", baseURL: "http://127.0.0.1:1/v1", apiKey: "desktop-test-secret",
    })),
  ]);
  events = [];
  requests = [];
  replies = [];
  reasoning = [];
  testTool = undefined;
  approval = new Promise((resolve) => {
    runtime =     new TestDesktopRuntime((event) => {
      events.push(event);
      if (event.type === "approval") resolve(event);
    }, new DraftStore(draftDirectory), home);
  });
  await runtime.openWorkspace(root);
});

afterEach(async () => {
  await runtime.dispose();
  await rm(directory, { recursive: true, force: true });
});

it("handles Desktop commands without submitting a user message", async () => {
  const { draft } = runtime.getState()!;
  runtime.saveDraft(draft.key, " /HeLP ");
  expect(await runtime.submit(draft.key, " /HeLP ")).toMatchObject({
    kind: "command", view: "help", state: { draft: { text: "", pending: false } },
  });
  for (const view of ["status", "config", "sessions"]) {
    expect(await runtime.submit(draft.key, `/${view}`)).toMatchObject({ kind: "command", view });
  }
  expect(await runtime.submit(draft.key, "/plan")).toMatchObject({ kind: "command", state: { mode: "plan" } });
  expect(await runtime.submit(draft.key, "/ask")).toMatchObject({ kind: "command", state: { mode: "ask" } });
  expect(requests).toEqual([]);
  expect(events).toEqual([]);
  expect(runtime.getState()).toMatchObject({ sessions: [], messages: [] });

  replies = [done];
  expect(await runtime.submit(draft.key, "What does /plan do?")).toMatchObject({ kind: "message" });
  expect(events).toContainEqual(expect.objectContaining({
    type: "accepted", message: { role: "user", text: "What does /plan do?" },
  }));
});

it("keeps failed commands and newer edits in the draft", async () => {
  const { draft } = runtime.getState()!;
  for (const [input, error] of [
    ["/compact", "Unknown command /compact"],
    ["/resume", "Usage: /resume <id>"],
    ["/resume missing", "No session matching"],
    ["/ask extra", "Usage: /ask"],
  ] as const) {
    runtime.saveDraft(draft.key, input);
    expect(await runtime.submit(draft.key, input)).toMatchObject({
      kind: "command-error", message: expect.stringContaining(error),
    });
    expect(runtime.getState()?.draft.text).toBe(input);
  }
  runtime.saveDraft(draft.key, "New edit");
  expect(await runtime.submit(draft.key, "/help")).toMatchObject({ state: { draft: { text: "New edit" } } });
  expect(requests).toEqual([]);
});

it("opens a new conversation and restores a saved one by command with independent drafts", async () => {
  replies = [done];
  const saved = await runtime.send("Save this conversation");
  expect(saved.sessionId).toBeTruthy();
  runtime.setMode("plan");
  runtime.saveDraft(saved.draft.key, "/new");
  const fresh = await runtime.submit(saved.draft.key, "/new");
  if (fresh.kind !== "command") throw new Error("Expected a new conversation command result");
  expect(fresh).toMatchObject({
    kind: "command", resetConversation: true,
    state: { sessionId: null, mode: "plan", draft: { text: "" }, messages: [], sessions: [{ id: saved.sessionId }] },
  });

  await expect(runtime.submit(saved.draft.key, "/clear")).rejects.toThrow("draft is no longer open");
  const resume = "/resume " + saved.sessionId!.slice(0, -2);
  runtime.saveDraft(fresh.state.draft.key, resume);
  const restored = await runtime.submit(fresh.state.draft.key, resume);
  expect(restored).toMatchObject({
    kind: "command", resetConversation: true,
    state: { sessionId: saved.sessionId, mode: "plan", draft: { text: "" }, messages: saved.messages },
  });
  runtime.saveDraft(saved.draft.key, "Draft for the saved conversation");
  const next = (await runtime.newChat())!;
  expect(next.draft.text).toBe("");
  expect(await runtime.submit(next.draft.key, "/resume " + saved.sessionId)).toMatchObject({
    state: { draft: { text: "Draft for the saved conversation" } },
  });
  expect(requests).toHaveLength(1);
});

it("applies saved connection settings to the next message without replacing the conversation or draft", async () => {
  replies = [done, done];
  const previous = await runtime.send("First message");
  runtime.saveDraft(previous.draft.key, "Second message");
  const connection = new DesktopConnection(home);
  const status = connection.read();
  if (status.kind !== "ready") throw new Error("Expected valid configuration");
  const { config, document, values } = connection.prepare(status.revision, {
    ...status.fields, model: "new-model",
  });

  const state = await runtime.saveConnection(config, document, values);
  expect(state).toMatchObject({ sessionId: previous.sessionId, model: "new-model", draft: { text: "Second message" } });
  expect(state?.messages).toEqual(previous.messages);
  await runtime.send("Second message");
  expect(requests.map(({ model }) => model)).toEqual(["test-model", "new-model"]);
});

it("uses default web search and applies an explicit opt-out to an open workspace", async () => {
  replies = [done, done];
  await runtime.send("First message");
  expect(requests[0]?.tools.map((tool) => tool.name)).toContain("web_search");

  const document = readSettingsDocument(home);
  const values = { ...document.raw, webSearch: false };
  const config = resolveConfig(parseSettings(values, document.file), { home });
  await runtime.saveConnection(config, document, values);
  await runtime.send("Second message");
  expect(requests[1]?.tools.map((tool) => tool.name)).not.toContain("web_search");
});

it.each(hasSessionLocks() ? ([1, 2, 3] as const) : ([1] as const))("restores the tool results in a v%i conversation", async (version) => {
  const seeded = SessionWriter.create({ cwd: root, home, model: "test-model", version });
  const seededId = seeded.id;
  seeded.close();
  expect((await runtime.newChat(seededId))!.sessionId).toBe(seededId);
  replies = [read, edit, done];
  const sending = runtime.send("Update the file");
  const pending = await approval;
  await expect(runtime.submit(runtime.getState()!.draft.key, "/help")).rejects.toThrow("current operation");
  expect(events[0]?.type).toBe("accepted");
  expect(pending.preview).toContain("-old");
  expect(pending.preview).toContain("+new");
  expect(pending.previewKind).toBe("diff");
  expect(pending.diffLines).toContainEqual(expect.objectContaining({ kind: "remove", text: "old", oldLine: 1 }));
  expect(pending.diffLines).toContainEqual(expect.objectContaining({ kind: "add", text: "new", newLine: 1 }));
  await expect(readFile(target, "utf8")).resolves.toBe("old\r\n");
  runtime.approve(pending.id, "allow");

  const state = await sending;
  expect(resumeSession({ cwd: root, home, id: state.sessionId! }).header.version).toBe(version);
  await expect(readFile(target, "utf8")).resolves.toBe("new\r\n");
  expect(requests[1]?.messages).toContainEqual({ role: "tool", toolCallId: "read", content: "1 | old\n2 | " });
  expect(events).toContainEqual({ type: "text", delta: "Finished." });
  expect(JSON.stringify(events)).not.toContain("desktop-test-secret");
  expect(state.sessionId).toBeTruthy();
  expect(events.flatMap((event) => event.type === "tool-start" ? [event.callId] : [])).toEqual(["read", "edit"]);
  const toolRows = events.flatMap((event) => event.type === "tool"
    ? [{ role: "tool", toolName: event.toolName, summary: event.summary, text: event.content, isError: event.isError, durationMs: event.durationMs }] : []);
  expect(toolRows).toHaveLength(2);
  const transcript = [
    { role: "user", text: "Update the file" },
    ...toolRows,
    { role: "assistant", text: "Finished." },
  ];
  expect(state.messages).toEqual(transcript);

  await runtime.dispose();
  runtime =     new TestDesktopRuntime(() => {}, new DraftStore(draftDirectory), home);
  const reopened = await runtime.openWorkspace(root);
  expect(reopened.sessions).toContainEqual({ id: state.sessionId, title: "Update the file", updatedAt: expect.any(String) });
  expect((await runtime.newChat(state.sessionId!))!.messages).toEqual(transcript);
  runtime.setMode("plan");
  // Switching conversations in one window keeps the window mode; it never
  // restores the mode recorded in the session's notices.
  expect((await runtime.newChat(state.sessionId!))!.mode).toBe("plan");
});

it("asks only once for identical writes approved for the session", async () => {
  runtime.setMode("ask");
  const write = { name: "write", arguments: '{"path":"target.txt","content":"new\\n"}' };
  replies = [
    { content: "", toolCalls: [{ ...write, id: "first-write" }] },
    { content: "", toolCalls: [{ ...write, id: "second-write" }] },
    done,
  ];

  const sending = runtime.send("Write the same content twice");
  const pending = await approval;
  runtime.approve(pending.id, "allow-session");
  await sending;

  expect(events.filter(({ type }) => type === "approval")).toEqual([pending]);
  expect(events.filter(({ type }) => type === "tool")).toMatchObject([
    { callId: "first-write", isError: false },
    { callId: "second-write", isError: false },
  ]);
  await expect(readFile(target, "utf8")).resolves.toBe("new\n");
});

it("restores a legacy tool result without display metadata", async () => {
  const session = SessionWriter.create({ cwd: root, home, model: "test-model", version: 1 });
  expect(session.appendMessage({ role: "user", content: "Show the file" })).toBeNull();
  expect(session.appendMessage({ role: "assistant", ...read })).toBeNull();
  expect(session.appendMessage({ role: "tool", toolCallId: "read", content: "Legacy output", isError: true })).toBeNull();
  expect((await runtime.newChat(session.id))!.messages).toEqual([
    { role: "user", text: "Show the file" },
    { role: "tool", toolName: "read", summary: "read", text: "Legacy output", isError: true },
  ]);
});

it("shows the shell description with the command before approval", async () => {
  const input = {
    command: "echo ready > result.txt",
    description: "Write the readiness marker to result.txt.",
  };
  replies = [{ content: "", toolCalls: [{ id: "shell-call", name: "shell", arguments: JSON.stringify(input) }] }, done];
  const sending = runtime.send("Write a readiness marker");
  const pending = await approval;
  try {
    expect(pending.title).toBe("Run command");
    expect(pending.preview).toContain(`Purpose: ${input.description}`);
    expect(pending.preview).toContain(input.command);
    expect(pending.previewKind).toBe("command");
    expect(pending.commandPreview).toMatchObject({ purpose: input.description, command: input.command, outbound: false });
  } finally {
    runtime.approve(pending.id, "deny");
    await sending;
  }
});

it("auto mode reviews a command instead of asking the user", async () => {
  await runtime.dispose();
  testTool = createRunCommandTool({ kind: "powershell", executable: process.execPath });
  runtime =     new TestDesktopRuntime((event) => events.push(event), new DraftStore(draftDirectory), home);
  await expect(runtime.openWorkspace(root)).resolves.toMatchObject({ mode: "ask" });
  expect(runtime.setMode("auto").mode).toBe("auto");

  replies = [
    { content: "", toolCalls: [{ id: "command", name: "shell",
      arguments: '{"command":"Write-Output \'hello\'","description":"Print a marker"}' }] },
    { content: '{"decision":"deny","reason":"Outside the requested task."}', toolCalls: [] },
    done,
  ];
  const state = await runtime.send("Print a marker");
  expect(events.some(({ type }) => type === "approval")).toBe(false);
  expect(requests).toHaveLength(3);
  expect(requests[1]?.tools).toEqual([]);
  expect(requests[2]?.messages).toContainEqual(expect.objectContaining({
    role: "tool", toolCallId: "command", content: expect.stringContaining("Permission denied"),
  }));
  expect(state.mode).toBe("auto");
});

it("persists mode notices and keeps the first request as an exact prefix of the next turn", async () => {
  replies = [done, { content: "Second answer.", toolCalls: [] }, done];
  const first = await runtime.send("first question");
  const req1 = requests[0]!.messages;
  const firstSaved = resumeSession({ cwd: root, home, id: first.sessionId! });
  expect(isModeNotice(firstSaved.messages[0]!)).toBe(true);
  expect(firstSaved.messages.filter(isModeNotice)).toHaveLength(1);
  expect(isModeNotice(req1[1]!)).toBe(true);

  await runtime.send("second question");
  const req2 = requests[1]!.messages;
  expect(req2.slice(0, req1.length)).toEqual(req1);
  expect(req2.at(-1)).toMatchObject({ role: "user", content: "second question" });
  const secondSaved = resumeSession({ cwd: root, home, id: first.sessionId! });
  expect(secondSaved.messages.filter(isModeNotice)).toHaveLength(1);
  expect(secondSaved.messages.slice(0, -1)).toEqual(req2.slice(1));

  const reopenedRuntime =     new TestDesktopRuntime(() => {}, new DraftStore(draftDirectory), home);
  try {
    await reopenedRuntime.openWorkspace(root);
    expect((await reopenedRuntime.newChat(first.sessionId!))!.messages.map(({ text }) => text)).toEqual([
      "first question", "Finished.", "second question", "Second answer.",
    ]);
  } finally {
    await reopenedRuntime.dispose();
  }
});

it("flushes multiple mode switches in append order and preserves them across reopen", async () => {
  replies = [done, done, done];
  const first = await runtime.send("first turn");
  const req1 = requests[0]!.messages;
  runtime.setMode("plan");
  runtime.setMode("acceptEdits");
  await runtime.send("second turn");
  const req2 = requests[1]!.messages;
  expect(req2.slice(0, req1.length)).toEqual(req1);
  const addedNotices = req2.slice(req1.length).filter(isModeNotice);
  expect(addedNotices.map(({ content }) => content)).toEqual([
    expect.stringContaining('mode="plan"'),
    expect.stringContaining('mode="acceptEdits"'),
  ]);
  const lastModeIndex = req2.findLastIndex(isModeNotice);
  expect(req2[lastModeIndex + 1]).toMatchObject({ role: "user", content: "second turn" });

  const reopenedRuntime =     new TestDesktopRuntime(() => {}, new DraftStore(draftDirectory), home);
  try {
    await reopenedRuntime.openWorkspace(root);
    await reopenedRuntime.newChat(first.sessionId!);
    const savedBefore = resumeSession({ cwd: root, home, id: first.sessionId! });
    replies = [done];
    await reopenedRuntime.send("third turn");
    const lastRequest = requests.at(-1)!.messages;
    expect(lastRequest.slice(1, 1 + savedBefore.messages.length)).toEqual(savedBefore.messages);
    const disk = resumeSession({ cwd: root, home, id: first.sessionId! });
    expect(disk.messages.slice(0, -1)).toEqual(lastRequest.slice(1));
  } finally {
    await reopenedRuntime.dispose();
  }
});

it("writes only the unsaved notices on retry after a partial notice write failure", async () => {
  const original = SessionWriter.prototype.appendMessage;
  let failed = false;
  const spy = vi.spyOn(SessionWriter.prototype, "appendMessage").mockImplementation(function (this: SessionWriter, message, ...rest) {
    if (!failed && message.role === "user" && message.runtime === "permission-mode" && message.content.includes('mode="plan"')) {
      failed = true;
      return new Error("Notice write interrupted");
    }
    return original.call(this, message, ...rest);
  });
  try {
    runtime.setMode("plan");
    await expect(runtime.send("after partial failure")).rejects.toThrow("Notice write interrupted");
  } finally {
    spy.mockRestore();
  }
  expect(runtime.getState()?.draft.pending).toBe(false);

  replies = [done];
  const state = await runtime.send("after partial failure");
  expect(requests).toHaveLength(1);
  const saved = resumeSession({ cwd: root, home, id: state.sessionId! });
  const notices = saved.messages.filter(isModeNotice);
  expect(notices.map(({ content }) => content)).toEqual([
    expect.stringContaining('mode="ask"'),
    expect.stringContaining('mode="plan"'),
  ]);
  expect(requests[0]!.messages.slice(1)).toEqual(saved.messages.slice(0, -1));
});

it("writes real v1 sessions and reuses their writer across turns when durable runs are disabled", async () => {
  await runtime.dispose();
  runtime =     new TestDesktopRuntime(() => {}, new DraftStore(draftDirectory), home, false);
  await runtime.openWorkspace(root);
  replies = [done, done];
  const first = await runtime.send("v1 first");
  const second = await runtime.send("v1 second");
  const saved = resumeSession({ cwd: root, home, id: first.sessionId! });
  expect(saved.header.version).toBe(1);
  expect(saved.submissions.size).toBe(0);
  expect(saved.messages.filter(isModeNotice)).toHaveLength(1);
  expect(second.messages.map(({ text }) => text)).toEqual(["v1 first", "Finished.", "v1 second", "Finished."]);
  expect(requests).toHaveLength(2);
  expect(requests[1]!.messages.slice(0, requests[0]!.messages.length)).toEqual(requests[0]!.messages);
});

it("persists model selections so a resumed session keeps its tier after the default changes", async () => {
  const configPath = path.join(home, "config.json");
  const base = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
  const withDefaultTier = (defaultTier: string) => JSON.stringify({
    ...base,
    defaultTier,
    context: { window: 300_000 },
    modelTiers: {
      fast: { model: "model-fast", contextWindow: 300_000, maxOutputTokens: 4_096 },
      pro: { model: "model-pro", contextWindow: 300_000, maxOutputTokens: 4_096 },
    },
  });
  await writeFile(configPath, withDefaultTier("fast"));
  await runtime.openWorkspace(root);
  replies = [done];
  const first = await runtime.send("use fast");
  expect(requests.at(-1)?.model).toBe("model-fast");
  const saved = resumeSession({ cwd: root, home, id: first.sessionId! });
  expect(saved.modelSelection?.tier).toBe("fast");
  expect(saved.modelSelection?.model).toBe("model-fast");

  await writeFile(configPath, withDefaultTier("pro"));
  await runtime.dispose();
  runtime =     new TestDesktopRuntime(() => {}, new DraftStore(draftDirectory), home);
  await runtime.openWorkspace(root);
  replies = [done, done];
  await runtime.send("new chat uses new default");
  expect(requests.at(-1)?.model).toBe("model-pro");

  expect((await runtime.newChat(first.sessionId!))!.model).toBe("model-fast");
  await runtime.send("resumed chat keeps fast");
  expect(requests.at(-1)?.model).toBe("model-fast");
  expect(resumeSession({ cwd: root, home, id: first.sessionId! }).modelSelection?.tier).toBe("fast");
});

it("flushes queued mode notices during continueTurn after recovery and before the recovery instruction", async () => {
  const writer = SessionWriter.create({ cwd: root, home, model: "test-model", version: 3 });
  const turnId = "turn-pending-notice";
  expect(writer.appendMessage({ role: "user", content: "Original prompt" }, undefined, undefined,
    { kind: "submission", requestId: "request-pending-notice", turnId })).toBeNull();
  writer.close();

  expect((await runtime.newChat(writer.id))!.run).toMatchObject({ status: "pending", continuable: true });
  runtime.setMode("plan");
  replies = [done];
  await runtime.continueTurn(turnId);

  const lastRequest = requests.at(-1)!.messages;
  const saved = resumeSession({ cwd: root, home, id: writer.id });
  expect(lastRequest.slice(1)).toEqual(saved.messages.slice(0, -1));
  expect(saved.messages[0]).toMatchObject({ role: "user", content: "Original prompt" });
  const lastNoticeIndex = saved.messages.findLastIndex(isModeNotice);
  const recoveryIndex = saved.messages.findIndex((message) => message.role === "user" && message.runtime === "recovery");
  expect(saved.messages[lastNoticeIndex]?.content).toContain('mode="plan"');
  expect(lastNoticeIndex).toBeGreaterThan(0);
  expect(recoveryIndex).toBe(lastNoticeIndex + 1);
});

it("emits compaction events and renders summary and truncation stubs as context notes", async () => {
  const configPath = path.join(home, "config.json");
  const base = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
  await writeFile(configPath, JSON.stringify({
    ...base,
    context: { window: 11_500, reserveOutputTokens: 1_500, compact: true },
  }));
  await runtime.openWorkspace(root);

  const writer = SessionWriter.create({ cwd: root, home, model: "test-model", version: 3 });
  const body = "x".repeat(1_200);
  for (let index = 0; index < 28; index += 1) {
    expect(writer.appendMessage({ role: "user", content: `${index}: ${body}` })).toBeNull();
  }
  writer.close();
  await runtime.newChat(writer.id);

  replies = [{ content: "Compacted earlier notes.", toolCalls: [] }, done];
  const result = await runtime.send("final question");
  expect(result.run?.status).toBe("completed");
  expect(requests).toHaveLength(2);
  expect(events).toContainEqual(expect.objectContaining({ type: "context-compacted", action: "summarize" }));

  const mainRequest = requests[1]!.messages;
  expect(mainRequest[1]?.content).toMatch(/^\[Earlier conversation summary/);
  expect(mainRequest.some(isModeNotice)).toBe(true);
  const saved = resumeSession({ cwd: root, home, id: writer.id });
  expect(saved.messages.slice(0, -1)).toEqual(mainRequest.slice(1));

  const reopened = (await runtime.newChat(writer.id))!;
  const contextNotes = reopened.messages.filter((message) => message.role === "context-note");
  expect(contextNotes).toHaveLength(1);
  expect(contextNotes[0]).toMatchObject({
    role: "context-note",
    summary: "Earlier conversation summary (compacted context)",
    text: expect.stringMatching(/^\[Earlier conversation summary/),
  });
  expect(reopened.messages.some((message) => message.role === "user" && message.text.startsWith("[Earlier conversation summary"))).toBe(false);

  const projectionWriter = SessionWriter.create({ cwd: root, home, model: "test-model", version: 3 });
  const dropStub = "[10 earlier messages were dropped because the conversation exceeded the context window.]";
  expect(projectionWriter.appendCheckpoint("truncate", [
    { role: "user", content: "[Earlier conversation summary — the original messages were compacted to save context.]\n\nDetails" },
    { role: "user", content: dropStub },
  ])).toBeNull();
  projectionWriter.close();
  const projected = (await runtime.newChat(projectionWriter.id))!.messages;
  expect(projected).toHaveLength(2);
  expect(projected.map((message) => message.role)).toEqual(["context-note", "context-note"]);
  expect(projected.map((message) => message.text)).toEqual([
    "[Earlier conversation summary — the original messages were compacted to save context.]\n\nDetails",
    dropStub,
  ]);
});

it("exposes a running approved tool until its matching result is written", async () => {
  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const released = new Promise<void>((resolve) => { finish = resolve; });
  testTool = {
    name: "slow_task", description: "A controlled test tool", capabilities: ["execute"],
    inputSchema: runCommandTool.inputSchema, summarize: () => "Run slow task",
    actionOf: () => ({ kind: "exec", command: "slow task" }),
    async execute() {
      entered();
      await released;
      return { content: "Tool output" };
    },
  };
  await runtime.openWorkspace(root);
  replies = [{ content: "", toolCalls: [{
    id: "slow-call", name: testTool.name, arguments: '{"command":"test","description":"Run the controlled test task."}',
  }] }, done];
  const sending = runtime.send("Run the slow task");
  try {
    const pending = await approval;
    expect(runtime.getState()?.activeTool).toBeUndefined();
    runtime.approve(pending.id, "allow");
    await started;
    const start = events.find(({ type }) => type === "tool-start");
    expect(start).toMatchObject({ callId: "slow-call", summary: "Run slow task", startedAt: expect.any(Number) });
    expect(runtime.getState()).toMatchObject({ running: true, activeTool: {
      callId: "slow-call", summary: "Run slow task", startedAt: expect.any(Number),
    } });
    expect(events.some(({ type }) => type === "tool")).toBe(false);
  } finally {
    finish();
    await sending;
  }
  expect(events.find(({ type }) => type === "tool")).toMatchObject({
    callId: "slow-call", content: "Tool output", durationMs: expect.any(Number),
  });
  expect(runtime.getState()?.activeTool).toBeUndefined();
});

it("isolates drafts by session and workspace and flushes them on close", async () => {
  const fresh = (await runtime.newChat())!;
  const text = "  unsent\nnotes  \n";
  runtime.saveDraft(fresh.draft.key, text);
  replies = [done];
  const first = await runtime.send("First conversation");
  expect((await runtime.newChat())!.draft.text).toBe("");
  runtime.saveDraft(fresh.draft.key, text);
  await runtime.newChat(first.sessionId!);
  runtime.saveDraft(fresh.draft.key, "stale renderer event");
  runtime.saveDraft(first.draft.key, "First conversation draft");

  const otherRoot = path.join(directory, "other");
  await mkdir(otherRoot);
  const other = await runtime.openWorkspace(otherRoot);
  expect(other.draft.text).toBe("");
  runtime.saveDraft(other.draft.key, "Other workspace draft");
  await runtime.dispose();

  runtime =     new TestDesktopRuntime(() => {}, new DraftStore(draftDirectory), home);
  expect((await runtime.openWorkspace(root)).draft.text).toBe(text);
  expect((await runtime.newChat(first.sessionId!))!.draft.text).toBe("First conversation draft");
  expect((await runtime.openWorkspace(otherRoot)).draft.text).toBe("Other workspace draft");
});

it("retains the original draft when session creation fails before submission", async () => {
  const state = (await runtime.newChat())!;
  const dir = sessionsDir(root, home);
  await mkdir(path.dirname(dir), { recursive: true });
  await writeFile(dir, "Blocks session directory creation");
  const text = "  keep this\n exactly  ";
  await expect(runtime.send(text)).rejects.toThrow();
  expect(new DraftStore(draftDirectory).read(state.draft.key)).toMatchObject({ text, pending: false });
  expect(events.filter(({ type }) => type !== "run-settled")).toEqual([]);
  expect(requests).toEqual([]);
});

it("acknowledges the persisted user message even when the provider fails", async () => {
  const draft = (await runtime.newChat())!.draft;
  await expect(runtime.send("  adopted once  ")).rejects.toThrow("No response scripted");
  const accepted = events.find((event) => event.type === "accepted");
  expect(accepted?.message).toEqual({ role: "user", text: "adopted once" });
  expect(accepted?.draft).toMatchObject({ text: "", pending: false });
  expect(new DraftStore(draftDirectory).read(draft.key)).toEqual({ text: "", pending: false });
  expect((await runtime.newChat(accepted!.sessionId))!.messages).toEqual([{ role: "user", text: "adopted once" }]);
});

it("persists completed display reasoning for transcript replay and restores it inline", async () => {
  reasoning = ["Inspect the environment.", " Check the tool versions."];
  replies = [read, done];
  const state = await runtime.send("Check the installation");
  expect(state.expandReasoning).toBe(false);
  expect(events.filter((event) => event.type === "reasoning")).toEqual([
    { type: "reasoning", delta: "Inspect the environment." },
    { type: "reasoning", delta: " Check the tool versions." },
  ]);
  const fullReasoning = "Inspect the environment. Check the tool versions.";
  const saved = resumeSession({ cwd: root, home, id: state.sessionId! });
  expect(saved.messages.find((message) => message.role === "assistant")).toMatchObject({
    content: "", displayReasoning: fullReasoning,
  });
  const reopened = (await runtime.newChat(state.sessionId!))!;
  expect(reopened.messages.map((message) => message.role)).toEqual(["user", "reasoning", "tool", "assistant"]);
  expect(reopened.messages[1]).toEqual({ role: "reasoning", text: fullReasoning });

  await runtime.dispose();
  runtime =     new TestDesktopRuntime(() => {}, new DraftStore(draftDirectory), home);
  await runtime.openWorkspace(root);
  expect(((await runtime.newChat(state.sessionId!))!).messages.some((message) => message.role === "reasoning")).toBe(true);
});

it("preserves an unconfirmed v1 submission after reopening and waits for explicit editing", async () => {
  await runtime.dispose();
  runtime =     new TestDesktopRuntime((event) => events.push(event), new DraftStore(draftDirectory), home, false);
  await runtime.openWorkspace(root);
  const draft = (await runtime.newChat())!.draft;
  const appendMessage = SessionWriter.prototype.appendMessage;
  const append = vi.spyOn(SessionWriter.prototype, "appendMessage").mockImplementation(function (this: SessionWriter, message, ...rest) {
    const error = appendMessage.call(this, message, ...rest);
    return error ?? (message.role === "user" && !message.runtime ? new Error("Append result lost") : null);
  });
  const text = "  check before resending \n";
  try {
    await expect(runtime.send(text)).rejects.toThrow("Append result lost");
  } finally {
    append.mockRestore();
  }
  expect(events).toContainEqual({ type: "draft-pending", key: draft.key });
  await runtime.dispose();

  runtime =     new TestDesktopRuntime(() => {}, new DraftStore(draftDirectory), home);
  const reopened = await runtime.openWorkspace(root);
  expect(reopened.draft).toEqual({ key: draft.key, text, pending: true });
  expect(reopened.sessions).toHaveLength(1);
  expect(resumeSession({ cwd: root, home, id: reopened.sessions[0]!.id }).header.version).toBe(1);
  runtime.saveDraft(draft.key, "late autosave");
  await expect(runtime.send(text)).rejects.toThrow("Check the pending draft");
  expect(requests).toEqual([]);
  expect(runtime.keepEditingDraft(draft.key).draft).toEqual({ key: draft.key, text, pending: false });
  expect((await runtime.newChat(reopened.sessions[0]!.id))!.messages).toEqual([{ role: "user", text: text.trim() }]);
});

it.each(["deny", "stop"])("keeps the file intact when the approval is closed with %s", async (action) => {
  replies = [edit, done];
  const sending = runtime.send("Update the file");
  const pending = await approval;
  if (action === "stop") runtime.stop();
  else runtime.approve(pending.id, "deny");
  const result = await sending;

  await expect(readFile(target, "utf8")).resolves.toBe("old\r\n");
  expect(events).toContainEqual({ type: "approval-closed", id: pending.id });
  expect(events.some(({ type }) => type === "tool-start")).toBe(false);
  expect(() => runtime.approve(pending.id, "allow")).toThrow("no longer active");
  const saved = resumeSession({ cwd: root, home, id: result.sessionId! });
  if (saved.header.version === 1) return;
  if (action === "stop") {
    expect(saved.runs[0]).toMatchObject({ stopRequested: "user-stop", end: { status: "stopped", phase: "approval" } });
    expect([...saved.toolUi.values()][0]?.recovery).toBe("not-started");
  } else {
    expect(saved.runs[0]?.end?.status).toBe("completed");
    expect([...saved.toolUi.values()][0]).toMatchObject({ denied: true });
  }
});

itWithLocks("reattaches to a live approval and keeps a second runtime from recovering it", async () => {
  replies = [edit];
  const sending = runtime.send("Update the file");
  const pending = await approval;
  const attached = runtime.getState()!;
  expect(attached).toMatchObject({ running: true, approval: pending, run: { status: "running" } });
  expect(attached.messages.map(({ role }) => role)).toEqual(["user"]);
  const other =     new TestDesktopRuntime(() => {}, new DraftStore(draftDirectory), home);
  try {
    await other.openWorkspace(root);
    const viewing = (await other.newChat(attached.sessionId!))!;
    expect(viewing.run).toMatchObject({ status: "in-use", continuable: false });
    await expect(other.send("Cannot run concurrently")).rejects.toThrow("in use");
  } finally {
    await other.dispose();
    runtime.stop(attached.run?.runId);
    await sending;
  }
});

itWithLocks("reconciles an acknowledged-on-disk v2 submission after the original reply is lost", async () => {
  const draft = (await runtime.newChat())!.draft;
  const appendMessage = SessionWriter.prototype.appendMessage;
  const append = vi.spyOn(SessionWriter.prototype, "appendMessage").mockImplementation(function (this: SessionWriter, message, ...rest) {
    const error = appendMessage.call(this, message, ...rest);
    return error ?? (rest[2]?.kind === "submission" ? new Error("Lost receipt") : null);
  });
  try {
    await expect(runtime.send("Save exactly once")).rejects.toThrow("Lost receipt");
  } finally {
    append.mockRestore();
  }
  expect(new DraftStore(draftDirectory).read(draft.key).pending).toBe(true);
  await runtime.dispose();
  runtime =     new TestDesktopRuntime(() => {}, new DraftStore(draftDirectory), home);
  const reopened = await runtime.openWorkspace(root);
  expect(reopened.draft).toMatchObject({ text: "", pending: false });
  expect(reopened.sessionId).toBe(reopened.sessions[0]!.id);
  const state = (await runtime.newChat(reopened.sessions[0]!.id))!;
  expect(state.run).toMatchObject({ status: "pending", continuable: true });
  expect(state.messages).toEqual([{ role: "user", text: "Save exactly once" }]);
  expect(requests).toEqual([]);
  replies = [done];
  const continued = await runtime.continueTurn(state.run!.turnId);
  expect(continued.run?.status).toBe("completed");
  expect(continued.messages.filter(({ role }) => role === "user")).toEqual(state.messages);
});

itWithLocks("continues an interrupted turn with outcome-unknown tool results and normal permission checks", async () => {
  const writer = SessionWriter.create({ cwd: root, home, model: "test-model", version: 2 });
  try {
    expect(writer.appendMessage({ role: "user", content: "Update" }, undefined, undefined,
      { kind: "submission", requestId: "request", turnId: "turn" })).toBeNull();
    writer.startRun("turn");
    expect(writer.recordEvent({ type: "assistant-done", ...edit }, [])).toBeNull();
    writer.beforeTool(edit.toolCalls![0]!, true);
  } finally {
    writer.close();
  }
  const beforeOpen = await readFile(path.join(sessionsDir(root, home), `${writer.id}.jsonl`));
  const opened = (await runtime.newChat(writer.id))!;
  expect(opened.run).toMatchObject({ status: "interrupted", continuable: true });
  expect(opened.recoveryNotice).toContain("outcome-unverified");
  expect(await readFile(path.join(sessionsDir(root, home), `${writer.id}.jsonl`))).toEqual(beforeOpen);

  replies = [done];
  const continued = await runtime.continueTurn("turn");
  expect(continued.run).toMatchObject({ status: "completed" });
  const continueRequest = requests.at(-1)!.messages;
  const synthTool = continueRequest.find((m) => m.role === "tool");
  expect(synthTool).toMatchObject({ role: "tool", isError: true });
  expect(synthTool?.content).toContain("Do not assume it succeeded");
  expect(events.some(({ type }) => type === "approval")).toBe(false);
  await expect(readFile(target, "utf8")).resolves.toBe("old\r\n");

  replies = [edit, done];
  const continuing = runtime.send("Verify and finish");
  const pending = await approval;
  runtime.approve(pending.id, "allow");
  expect((await continuing).run).toMatchObject({ status: "completed" });
  await expect(readFile(target, "utf8")).resolves.toBe("new\r\n");
});

itWithLocks("truncates a torn log tail on write with a .bak backup and non-blocking notice", async () => {
  replies = [done];
  const first = await runtime.send("First turn");
  const file = path.join(sessionsDir(root, home), `${first.sessionId}.jsonl`);
  const intact = await readFile(file);
  const tornOriginal = Buffer.concat([intact, Buffer.from('{"type":"message","message":{"role":"user","content":"cut-off')]);
  await appendFile(file, '{"type":"message","message":{"role":"user","content":"cut-off');

  const opened = (await runtime.newChat(first.sessionId!))!;
  expect(opened.recoveryNotice).toContain("unfinished trailing line");
  expect(await readFile(file)).toEqual(tornOriginal);

  replies = [done];
  const after = await runtime.send("Second turn after torn write");
  expect(after.run?.status).toBe("completed");
  expect(existsSync(`${file}.bak`)).toBe(true);
  expect(await readFile(`${file}.bak`)).toEqual(tornOriginal);
  expect(after.recoveryNotice).toContain(".bak");
  expect(after.messages.filter(({ role }) => role === "user").map(({ text }) => (text as string).includes("First turn") || (text as string).includes("Second turn"))).toEqual([true, true]);
});

itWithLocks("retries a disconnected follow-up request without dispatching the prior tool again", async () => {
  replies = [read, Object.assign(new Error("disconnected"), { code: "ECONNRESET" }), done];
  const state = await runtime.send("Check the file");
  expect(state.run?.status).toBe("completed");
  expect(requests).toHaveLength(3);
  expect(requests[1]?.messages).toEqual(requests[2]?.messages);
  expect(events.filter(({ type }) => type === "tool")).toHaveLength(1);
  expect(events).toContainEqual({ type: "retry", attempt: 2, maxAttempts: 3, delayMs: 1000 });
});

itWithLocks("reports disconnection after display reasoning without replaying the request", async () => {
  reasoning = ["Inspecting…"];
  replies = [Object.assign(new Error("disconnected"), { code: "ECONNRESET" }), done];
  await expect(runtime.send("Check the file")).rejects.toThrow("disconnected");
  expect(requests).toHaveLength(1);
  expect(runtime.getState()?.run).toMatchObject({ status: "failed", reason: "provider-error" });
});

itWithLocks("cancels pending model backoff when the user stops", async () => {
  await runtime.dispose();
  let waiting!: () => void;
  const retrying = new Promise<void>((resolve) => { waiting = resolve; });
  runtime =     new TestDesktopRuntime((event) => { if (event.type === "retry") waiting(); }, new DraftStore(draftDirectory), home);
  await runtime.openWorkspace(root);
  replies = [Object.assign(new Error("overloaded"), { status: 503, headers: new Headers({ "retry-after": "5" }) }), done];
  const pending = runtime.send("Check the file");
  await retrying;
  runtime.stop();
  const state = await pending;
  expect(requests).toHaveLength(1);
  expect(state.run).toMatchObject({ status: "stopped", reason: "user-stop" });
});

itWithLocks("stops after an approved edit when its result cannot be written", async () => {
  replies = [edit, done];
  const recordEvent = SessionWriter.prototype.recordEvent;
  const record = vi.spyOn(SessionWriter.prototype, "recordEvent").mockImplementation(function (this: SessionWriter, event, ...rest) {
    return event.type === "tool-end" ? new Error("Could not save tool result") : recordEvent.call(this, event, ...rest);
  });
  try {
    const sending = runtime.send("Update the file");
    runtime.approve((await approval).id, "allow");
    await expect(sending).rejects.toThrow("Could not save tool result");
    expect(requests).toHaveLength(1);
    await expect(readFile(target, "utf8")).resolves.toBe("new\r\n");
    expect(runtime.getState()).toMatchObject({ run: { status: "failed", reason: "storage-error" } });
    expect(events).toContainEqual({ type: "tool-interrupted", callId: "edit" });
    expect(runtime.getState()?.activeTool).toBeUndefined();
  } finally {
    record.mockRestore();
  }
});

it("keeps window mode on switches while a fresh window uses startup default instead of saved mode", async () => {
  replies = [done];
  const first = await runtime.send("first in ask");
  runtime.setMode("plan");
  expect((await runtime.newChat(first.sessionId!))!.mode).toBe("plan");
  expect((await runtime.newChat())!.mode).toBe("plan");
  expect(await runtime.submit(runtime.getState()!.draft.key, "/resume " + first.sessionId!)).toMatchObject({
    kind: "command", state: { mode: "plan" },
  });
  replies = [done];
  const planRun = await runtime.send("second in plan");
  expect(latestRuntimeNotice(resumeSession({ cwd: root, home, id: planRun.sessionId! }).messages)?.content)
    .toContain('mode="plan"');

  await runtime.dispose();
  runtime =     new TestDesktopRuntime(() => {}, new DraftStore(draftDirectory), home);
  await runtime.openWorkspace(root);
  expect((await runtime.newChat(planRun.sessionId!))!.mode).toBe("ask");
});

it("switches model tiers by selector and slash command and saves tier model edits", async () => {
  const configPath = path.join(home, "config.json");
  const base = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
  await writeFile(configPath, JSON.stringify({
    ...base,
    model: "base-model",
    defaultTier: "fast",
    context: { window: 300_000 },
    modelTiers: {
      fast: { model: "model-fast", contextWindow: 300_000, maxOutputTokens: 4_096 },
      pro: { model: "model-pro", contextWindow: 300_000, maxOutputTokens: 4_096 },
    },
  }));
  await runtime.openWorkspace(root);

  const switched = (await runtime.setModelTier("pro"))!;
  expect(switched).toMatchObject({ model: "model-pro", modelTier: "pro" });
  // Only configured fast/pro options, never an extra duplicate "base" option.
  expect(switched.modelTierOptions.map((o) => o.value)).toEqual(["fast", "pro"]);
  expect(await runtime.submit(switched.draft.key, "/fast")).toMatchObject({
    kind: "command", state: { model: "model-fast", modelTier: "fast" },
  });
  expect(await runtime.submit(switched.draft.key, "/fast extra")).toMatchObject({
    kind: "command-error", message: expect.stringContaining("Usage: /fast"),
  });
  // Retired /sera /cher /thr are rejected with a migration message, not a model switch.
  for (const retired of ["/sera", "/cher", "/thr"]) {
    expect(await runtime.submit(switched.draft.key, retired)).toMatchObject({
      kind: "command-error", message: expect.stringMatching(/retired|已废弃/),
    });
  }
  expect(runtime.getState()?.model).toBe("model-fast");

  const connection = new DesktopConnection(home);
  const status = connection.read("fast");
  if (status.kind !== "ready") throw new Error("Expected ready connection");
  const { config, document, values, tier } = connection.prepare(status.revision, {
    protocol: status.fields.protocol!, baseURL: status.fields.baseURL!, model: "fast-edited", tier: "fast",
  });
  const saved = (await runtime.saveConnection(config, document, values, tier))!;
  expect(saved).toMatchObject({ model: "fast-edited", modelTier: "fast" });
  const onDisk = JSON.parse(await readFile(configPath, "utf8")) as { model: string; modelTiers: { fast: { model: string } } };
  expect(onDisk.model).toBe("base-model");
  expect(onDisk.modelTiers.fast.model).toBe("fast-edited");

  replies = [done];
  await runtime.send("use edited fast");
  expect(requests.at(-1)?.model).toBe("fast-edited");
});

it("confirms and compacts an over-budget tier switch and leaves everything unchanged on cancel", async () => {
  const configPath = path.join(home, "config.json");
  const base = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
  await writeFile(configPath, JSON.stringify({
    ...base,
    model: "base-model",
    defaultTier: "fast",
    context: { window: 300_000 },
    modelTiers: {
      fast: { model: "model-fast", contextWindow: 300_000, maxOutputTokens: 4_096 },
      pro: { model: "pro-small", contextWindow: 128_000, maxOutputTokens: 100_000 },
    },
  }));
  await runtime.dispose();
  let confirmAnswer = false;
  const confirmations: CompactionConfirmRequest[] = [];
  runtime =     new TestDesktopRuntime((event) => events.push(event), new DraftStore(draftDirectory), home, undefined,
    async (request) => { confirmations.push(request); return confirmAnswer; });
  await runtime.openWorkspace(root);

  replies = [done];
  const before = await runtime.send("history ".repeat(27_500));
  expect(confirmations).toHaveLength(0);
  expect(before.run?.status).toBe("completed");
  const configBefore = await readFile(configPath, "utf8");

  expect(await runtime.setModelTier("pro")).toBeNull();
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0]!).toMatchObject({ kind: "tier", estimated: expect.any(Number), limit: expect.any(Number) });
  expect(confirmations[0]!.estimated).toBeGreaterThan(confirmations[0]!.limit);
  expect(runtime.getState()).toMatchObject({ model: "model-fast", modelTier: "fast", sessionId: before.sessionId });
  expect(runtime.getState()!.messages).toEqual(before.messages);
  expect(await readFile(configPath, "utf8")).toBe(configBefore);

  confirmAnswer = true;
  replies = Array.from({ length: 12 }, () => ({ content: "Compacted background.", toolCalls: [] }));
  const switched = (await runtime.setModelTier("pro"))!;
  expect(switched).toMatchObject({ model: "pro-small", modelTier: "pro" });
  expect(switched.messages.some((message) => message.role === "context-note")).toBe(true);
  expect(resumeSession({ cwd: root, home, id: before.sessionId! }).modelSelection?.tier).toBe("pro");

  const after = await runtime.send("continue after confirmed switch");
  expect(after.run?.status).toBe("completed");
  expect(requests.at(-1)?.model).toBe("pro-small");
  expect(requests.at(-1)?.messages.some((message) => message.content.startsWith("[Earlier conversation summary"))).toBe(true);
});

it("confirms and compacts over-budget resume and leaves current chat open on cancel", async () => {
  const configPath = path.join(home, "config.json");
  const base = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
  const bigConfig = {
    ...base,
    defaultTier: "fast",
    context: { window: 300_000 },
    modelTiers: {
      fast: { model: "model-fast", contextWindow: 300_000, maxOutputTokens: 4_096 },
    },
  };
  await writeFile(configPath, JSON.stringify(bigConfig));
  await runtime.openWorkspace(root);
  replies = [done];
  const seeded = await runtime.send("resume history ".repeat(20_000));

  await writeFile(configPath, JSON.stringify({
    ...bigConfig,
    modelTiers: { fast: { model: "model-fast", contextWindow: 128_000, maxOutputTokens: 100_000 } },
  }));
  await runtime.dispose();
  let confirmAnswer = false;
  runtime =     new TestDesktopRuntime((event) => events.push(event), new DraftStore(draftDirectory), home, undefined,
    async () => confirmAnswer);
  const fresh = await runtime.openWorkspace(root);
  expect(fresh.sessionId).toBeNull();

  expect(await runtime.newChat(seeded.sessionId!)).toBeNull();
  expect(runtime.getState()!.sessionId).toBeNull();

  confirmAnswer = true;
  replies = Array.from({ length: 12 }, () => ({ content: "Resume summary notes.", toolCalls: [] }));
  const resumed = (await runtime.newChat(seeded.sessionId!))!;
  expect(resumed.sessionId).toBe(seeded.sessionId);
  expect(resumed.messages.some((message) => message.role === "context-note")).toBe(true);
  expect(resumeSession({ cwd: root, home, id: seeded.sessionId! }).modelSelection?.tier).toBe("fast");
});


it("surfaces permission rule warnings on state and events", async () => {
  await mkdir(path.join(root, ".cooper"), { recursive: true });
  await writeFile(path.join(root, ".cooper", "permissions.json"), JSON.stringify({
    permissions: [{ action: "fs.write", resource: "**", effect: "allow" }],
  }));
  replies = [done];
  const state = await runtime.send("check permission rules");
  expect(state.permissionWarnings.some((warning) => warning.includes("Ignored allow"))).toBe(true);
  expect(events).toContainEqual({ type: "permission-warnings", warnings: state.permissionWarnings });
});

it("marks re-requested approvals with previewChanged and honours allowSessionGrant", async () => {
  const write = { content: "", toolCalls: [{ id: "w1", name: "write", arguments: '{"path":"target.txt","content":"approved content\\n"}' }] };
  replies = [write, done];
  const sending = runtime.send("Edit with external interference");
  const first = await waitUntil(() => events.find((event) => event.type === "approval"), "first approval");
  if (first.type !== "approval") throw new Error("Expected approval event");
  expect(first.allowSessionGrant).toBe(true);
  expect(first.previewChanged).toBeFalsy();

  await writeFile(target, "external change before approval\n");
  runtime.approve(first.id, "allow");
  const second = await waitUntil(() => events.filter((event) => event.type === "approval")[1], "re-preview approval");
  if (second.type !== "approval") throw new Error("Expected second approval");
  expect(second.previewChanged).toBe(true);
  expect(second.preview).toContain("external change before approval");
  runtime.approve(second.id, "deny");
  await sending;
  await expect(readFile(target, "utf8")).resolves.toBe("external change before approval\n");
});

it("exposes active session grants and re-asks after grants are cleared", async () => {
  const write = { name: "write", arguments: '{"path":"target.txt","content":"granted\\n"}' };
  replies = [
    { content: "", toolCalls: [{ ...write, id: "grant-one" }] },
    { content: "first done", toolCalls: [] },
    { content: "", toolCalls: [{ ...write, id: "grant-two" }] },
    { content: "second done", toolCalls: [] },
  ];
  const first = runtime.send("write once with session grant");
  const firstApproval = await waitUntil(() => events.filter((event) => event.type === "approval")[0], "first grant approval");
  if (firstApproval.type !== "approval") throw new Error("Expected approval");
  runtime.approve(firstApproval.id, "allow-session");
  await first;
  expect(runtime.getState()!.sessionGrants.some((key) => key.startsWith("fs.write:"))).toBe(true);

  expect(runtime.clearGrants().sessionGrants).toEqual([]);
  expect(events).toContainEqual({ type: "session-grants", grants: [] });

  const second = runtime.send("write again after clearing grants");
  const secondApproval = await waitUntil(() => events.filter((event) => event.type === "approval")[1], "approval after clear");
  if (secondApproval.type !== "approval") throw new Error("Expected approval");
  runtime.approve(secondApproval.id, "allow");
  await second;
});

it("keeps the failure message on the run display until the next run", async () => {
  replies = [new Error("Provider quota exhausted details")];
  await expect(runtime.send("fail visibly")).rejects.toThrow("Provider quota exhausted details");
  expect(runtime.getState()?.run).toMatchObject({ status: "failed", error: "Provider quota exhausted details" });
  expect(events).toContainEqual(expect.objectContaining({ type: "run", run: expect.objectContaining({ error: "Provider quota exhausted details" }) }));

  replies = [done];
  await runtime.send("succeed after failure");
  expect(runtime.getState()?.run?.status).toBe("completed");
  expect(runtime.getState()?.run?.error).toBeUndefined();
});

it("hides header-only session stubs from the sidebar list", async () => {
  const emptySession = SessionWriter.create({ cwd: root, home, model: "test-model", version: 3 });
  emptySession.close();
  replies = [done];
  const real = await runtime.send("a real conversation");
  const ids = runtime.getState()!.sessions.map(({ id }) => id);
  expect(ids).toContain(real.sessionId);
  expect(ids).not.toContain(emptySession.id);
});

it("persists drafts typed during a run and does not overwrite them when the run settles", async () => {
  replies = [edit, done];
  const sending = runtime.send("start waiting run");
  const pending = await approval;
  const key = runtime.getState()!.draft.key;
  runtime.saveDraft(key, "pre-written next draft");
  expect(runtime.getState()!.draft.text).toBe("pre-written next draft");

  runtime.approve(pending.id, "allow");
  const settled = await sending;
  expect(settled.draft.text).toBe("pre-written next draft");
  await runtime.dispose();
  expect(new DraftStore(draftDirectory).read(key).text).toBe("pre-written next draft");
});
