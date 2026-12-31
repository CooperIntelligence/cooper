import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionWriter, type AssistantMessage, type ChatRequest, type ProviderEvent } from "@cooper/core";
import { en, t, zh } from "@cooper/host/i18n";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { approvalBadges } from "../src/approval-presentation.js";
import { DraftStore } from "../src/drafts.js";
import type { DesktopEvent } from "../src/ipc.js";
import { groupSessionsByDate, formatRelativeTime } from "../src/tool-presentation.js";
import { UI_TEXT_BINDINGS } from "../src/ui-strings.js";
import { DesktopRuntime } from "../src/runtime.js";

let replies: AssistantMessage[] = [];
let requests: ChatRequest[] = [];

vi.mock("@cooper/host", async (importOriginal) => {
  const host = await importOriginal<typeof import("@cooper/host")>();
  return {
    ...host,
    createProvider: () => ({
      async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
        requests.push({ ...request, messages: request.messages.slice(), tools: request.tools.slice() });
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
  directory = await mkdtemp(path.join(os.tmpdir(), "cooper-i18n-desktop-"));
  root = path.join(directory, "project");
  home = path.join(directory, ".cooper");
  await Promise.all([mkdir(root, { recursive: true }), mkdir(home, { recursive: true })]);
  await writeFile(path.join(home, "config.json"), JSON.stringify({
    protocol: "openai-chat",
    model: "test-model",
    baseURL: "http://127.0.0.1:1/v1",
    apiKey: "desktop-test-secret",
    showReasoning: true,
  }));
  replies = [];
  requests = [];
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it("binds only existing element ids and valid dictionary keys in index.html", () => {
  const html = readFileSync(path.resolve(import.meta.dirname, "../src/index.html"), "utf8");
  const ids = new Set(Array.from(html.matchAll(/id="([^"]+)"/g), (m) => m[1]!));
  for (const binding of UI_TEXT_BINDINGS) {
    expect(ids.has(binding.id), `missing #${binding.id}`).toBe(true);
    expect(en[binding.key]).toBeTruthy();
    expect(zh[binding.key]).toBeTruthy();
  }
});

it("binds starter chips and conversation landmarks to their localized labels", () => {
  const html = readFileSync(path.resolve(import.meta.dirname, "../src/index.html"), "utf8");
  const expected = [
    { id: "starter-explain", prop: "textContent", key: "ui.starterExplain" },
    { id: "starter-tests", prop: "textContent", key: "ui.starterTests" },
    { id: "starter-review", prop: "textContent", key: "ui.starterReview" },
    { id: "conversation", prop: "aria-label", key: "ui.conversationAria" },
    { id: "messages", prop: "aria-label", key: "ui.messagesAria" },
  ];
  expect(UI_TEXT_BINDINGS).toEqual(expect.arrayContaining(expected));
  for (const { id } of expected) expect(html).toContain(`id="${id}"`);
});

it("localizes pure approval badges and date groups without breaking English defaults", () => {
  const badgesInput = {
    previewKind: "command",
    commandPreview: { shell: "bash", cwd: "/tmp", outbound: true, command: "ls", purpose: "list" },
  };
  expect(approvalBadges(badgesInput)).toContainEqual({ text: "Outbound network", tone: "warning" });
  expect(approvalBadges(badgesInput, "zh")).toContainEqual({ text: "出站网络", tone: "warning" });

  const now = new Date("2026-12-31T12:00:00").getTime();
  const items = [{ updatedAt: new Date("2026-12-31T11:00:00").toISOString() }];
  expect(groupSessionsByDate(items, now)[0]?.label).toBe("Today");
  expect(groupSessionsByDate(items, now, "zh")[0]?.label).toBe("今天");
  expect(formatRelativeTime(items[0]!.updatedAt, now)).toBe("1h");
  expect(formatRelativeTime(items[0]!.updatedAt, now, "zh")).toBe("1时");
  expect(t("zh", "language.invalid", { value: "fr" })).toContain("fr");
});

it("switches Desktop language via /language and dropdown method without touching model context", async () => {
  const reply: AssistantMessage = { content: "Done.", toolCalls: [] };
  const events: DesktopEvent[] = [];
  const runtime = new DesktopRuntime(
    (event) => { events.push(event); },
    new DraftStore(path.join(directory, "drafts")),
    home,
    undefined,
    undefined,
    { systemLocale: () => "zh-CN", autoTitle: false },
  );
  try {
    const opened = await runtime.openWorkspace(root);
    expect(opened.language).toBe("auto");
    expect(opened.locale).toBe("zh");
    expect(JSON.stringify(opened)).not.toContain("desktop-test-secret");

    replies = [reply];
    const first = await runtime.send("hello one");
    expect(first.locale).toBe("zh");
    const draftKey = first.draft.key;
    const noArgs = await runtime.submit(draftKey, "/language");
    expect(noArgs.kind).toBe("command");
    if (noArgs.kind === "command") {
      expect(noArgs.view).toBe("language");
      expect(noArgs.state.locale).toBe("zh");
    }

    const switched = await runtime.submit(draftKey, "/language en");
    expect(switched.kind).toBe("command");
    if (switched.kind !== "command") throw new Error("Expected command result");
    expect(switched.state.locale).toBe("en");
    expect(switched.state.language).toBe("en");
    expect(switched.state.draft.text).toBe("");

    replies = [reply];
    await runtime.send("hello two");
    expect(requests.length).toBe(2);
    const [r1, r2] = requests as [ChatRequest, ChatRequest];
    // System prompt and tool declarations are byte-identical across a UI language switch.
    expect(r2.messages[0]).toEqual(r1.messages[0]);
    expect(r2.tools).toEqual(r1.tools);
    // Only the second user turn was appended — /language never enters model history.
    expect(r2.messages.length).toBeGreaterThan(r1.messages.length);
    expect(r2.messages.filter((m) => m.role === "user" && !m.runtime).map((m) => m.content)).toEqual(["hello one", "hello two"]);
    expect(r2.messages.some((m) => m.content.includes("language") && m.content.includes("/language"))).toBe(false);

    const saved = JSON.parse(await readFile(path.join(home, "config.json"), "utf8"));
    expect(saved.language).toBe("en");
    expect(saved.apiKey).toBe("desktop-test-secret");
    expect(saved.showReasoning).toBe(true);

    // Invalid values fail closed and do not rewrite config.json.
    const beforeInvalid = await readFile(path.join(home, "config.json"), "utf8");
    expect(() => runtime.setLanguage("fr")).toThrow(/Invalid language/);
    expect(await readFile(path.join(home, "config.json"), "utf8")).toBe(beforeInvalid);

    // Dropdown method works too and locale() reflects the setting.
    const viaApi = runtime.setLanguage("zh");
    expect(viaApi.locale).toBe("zh");
    expect(runtime.locale()).toBe("zh");
    expect(existsSync(path.join(home, "config.json"))).toBe(true);
  } finally {
    await runtime.dispose();
  }
});

it("localizes Desktop command errors and context note labels without changing stub bodies", async () => {
  const drafts = new DraftStore(path.join(directory, "drafts-zh"));
  const runtime = new DesktopRuntime(
    () => {},
    drafts,
    home,
    undefined,
    undefined,
    { systemLocale: () => "zh-CN", autoTitle: false },
  );
  try {
    await expect(runtime.send("hello")).rejects.toThrow("请先打开一个工作区。");
    const opened = await runtime.openWorkspace(root);
    await expect(runtime.send("   ")).rejects.toThrow("请先输入消息。");

    const unknown = await runtime.submit(opened.draft.key, "/bogus");
    expect(unknown).toEqual({ kind: "command-error", message: "未知命令 /bogus。输入 /help 查看命令列表。" });
    const resumeUsage = await runtime.submit(opened.draft.key, "/resume");
    expect(resumeUsage).toEqual({ kind: "command-error", message: "用法：/resume <id>。用 /sessions 查看对话。" });

    drafts.write(opened.draft.key, { text: "/help", pending: true });
    expect(await runtime.submit(opened.draft.key, "/help")).toEqual({
      kind: "command-error", message: "请先确认上次未发送完成的草稿，再执行命令。",
    });
    await expect(runtime.send("again")).rejects.toThrow("请先确认草稿内容，再重新发送。");
    drafts.write(opened.draft.key, { text: "", pending: false });

    const summaryBody = "[Earlier conversation summary — the original messages were compacted to save context.]\n\nDetails";
    const dropBody = "[10 earlier messages were dropped because the conversation exceeded the context window.]";
    const writer = SessionWriter.create({ cwd: root, home, model: "test-model", version: 3 });
    expect(writer.appendCheckpoint("truncate", [
      { role: "user", content: summaryBody },
      { role: "user", content: dropBody },
    ])).toBeNull();
    writer.close();

    const reopened = (await runtime.newChat(writer.id))!;
    const zhNotes = reopened.messages.filter((message) => message.role === "context-note");
    expect(zhNotes.map((message) => message.summary)).toEqual([
      zh["context.earlierSummary"],
      zh["context.earlierDropped"],
    ]);
    expect(zhNotes.map((message) => message.text)).toEqual([summaryBody, dropBody]);

    runtime.setLanguage("en");
    const enNotes = runtime.getState()!.messages.filter((message) => message.role === "context-note");
    expect(enNotes.map((message) => message.summary)).toEqual([
      en["context.earlierSummary"],
      en["context.earlierDropped"],
    ]);
    expect(enNotes.map((message) => message.text)).toEqual([summaryBody, dropBody]);
  } finally {
    await runtime.dispose();
  }
});
