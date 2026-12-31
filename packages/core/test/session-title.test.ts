import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SESSION_TITLE_MAX_UTF8_BYTES,
  buildTitleMessages,
  firstUserPromptText,
  normalizeTitleLine,
  parseTitleCompletion,
  readSessionTitle,
  sessionTitleFile,
  writeSessionTitle,
} from "../src/session-title.js";
import { SessionWriter, listSessions, loadSession } from "../src/session.js";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-title-core-"));
  dirs.push(dir);
  return dir;
}

describe("session title normalization and prompt", () => {
  it("strips think blocks, fences, quotes, labels, control chars and newlines", () => {
    expect(normalizeTitleLine("<think>thinking about it</think>\n```markdown\n\"修复登录页重定向\"\n```"))
      .toBe("修复登录页重定向");
    expect(normalizeTitleLine("Title: “Fix   auth\n redirect”")).toBe("Fix auth redirect");
    expect(normalizeTitleLine("标题：重构权限模块\u0007\u200b")).toBe("重构权限模块");
    expect(normalizeTitleLine("<think>never closed")).toBe("");
    expect(normalizeTitleLine("  \n\t \"\"\"")).toBe("");
  });

  it("caps UTF-8 bytes without splitting code points and keeps under 120 bytes", () => {
    const input = "😀".repeat(50) + "中文标题".repeat(40);
    const clean = normalizeTitleLine(input);
    expect(Buffer.byteLength(clean, "utf8")).toBeLessThanOrEqual(SESSION_TITLE_MAX_UTF8_BYTES);
    expect(clean.endsWith("…")).toBe(true);
    expect(clean).not.toContain("�");
    for (const ch of Array.from(clean)) {
      expect(ch.codePointAt(0)!).toBeLessThanOrEqual(0x10ffff);
    }
  });

  it("prompt requires message language (not UI locale) and truncates input safely", () => {
    const msgs = buildTitleMessages("中文需求：" + "长".repeat(10_000));
    expect(msgs[0]!.role).toBe("system");
    expect(msgs[0]!.content).toContain("Use the language of the messages.");
    expect(msgs[0]!.content).toContain("16 to 20 Chinese characters");
    expect(msgs[0]!.content).toContain("6 to 8 words");
    expect(msgs[0]!.content).not.toMatch(/UI locale|language setting/);
    const user = msgs[1]!.content;
    expect(user.startsWith("<message>\n中文需求：")).toBe(true);
    expect(user.endsWith("\n</message>")).toBe(true);
    expect(Array.from(user).length).toBeLessThan(4_050);
    expect(user).not.toContain("�");
  });

  it("parseTitleCompletion rejects tool calls, empty, think-only and invalid length outputs", () => {
    expect(parseTitleCompletion({ content: "", finishReason: "stop" })).toBeUndefined();
    expect(parseTitleCompletion({ content: "<think>only reasoning</think>", finishReason: "length" })).toBeUndefined();
    expect(parseTitleCompletion({ content: "Valid title", finishReason: "stop", toolCallsCount: 1 })).toBeUndefined();
    expect(parseTitleCompletion({ content: "\"Fix session titles\"", finishReason: "stop" })).toBe("Fix session titles");
  });

  it("firstUserPromptText skips runtime notices and blank messages", () => {
    expect(firstUserPromptText([
      { role: "system", content: "sys" },
      { role: "user", content: "mode notice", runtime: "permission-mode" },
      { role: "user", content: "   " },
      { role: "user", content: "  first real prompt  " },
      { role: "user", content: "second" },
    ])).toBe("first real prompt");
    expect(firstUserPromptText([{ role: "user", content: "n", runtime: "recovery" }])).toBeUndefined();
  });
});

describe("sidecar persistence and session listing", () => {
  it("writes atomically, never modifies .jsonl bytes, and listSessions prefers sidecar title", () => {
    const dir = makeDir();
    const writer = SessionWriter.create({ cwd: dir, home: dir, model: "main-model", version: 3 });
    writer.appendMessage({ role: "user", runtime: "permission-mode", content: "mode notice" });
    writer.appendMessage({ role: "user", content: "请帮我修复一个非常长的登录重定向问题，并且附带了一大段堆栈信息..." });
    writer.close();

    const file = writer.file;
    const beforeBytes = fs.readFileSync(file);
    const beforePreview = listSessions(path.dirname(file))[0]!;

    const record = writeSessionTitle(file, {
      title: "修复登录页重定向",
      source: "model",
      model: "mimo-flash",
      usage: { inputTokens: 120, outputTokens: 12 },
      cost: { amount: 0.0002, unit: "USD", source: "usage.cost" },
    })!;
    expect(record.version).toBe(1);
    expect(record.source).toBe("model");
    expect(fs.existsSync(sessionTitleFile(file))).toBe(true);

    // Sidecar must never touch the JSONL transcript or admission counters.
    expect(fs.readFileSync(file).equals(beforeBytes)).toBe(true);
    const loaded = loadSession(file);
    expect(loaded.integrity.skippedRecords).toBe(0);
    expect(loaded.messages.filter((m) => m.role === "user" && !m.runtime)).toHaveLength(1);

    const after = listSessions(path.dirname(file));
    expect(after).toHaveLength(1); // sidecar is not mistaken for a session file
    expect(after[0]!.title).toBe("修复登录页重定向");
    expect(after[0]!.preview).toBe(beforePreview.preview);
    expect(after[0]!.preview).not.toBe("修复登录页重定向");

    // Non-user writes cannot clobber an existing title.
    writeSessionTitle(file, { title: "另一个标题", source: "model" });
    expect(readSessionTitle(file)!.title).toBe("修复登录页重定向");
    writeSessionTitle(file, { title: "用户改的名字", source: "user" });
    expect(readSessionTitle(file)!.source).toBe("user");
    writeSessionTitle(file, { title: "迟到的模型标题", source: "model" });
    expect(readSessionTitle(file)!.title).toBe("用户改的名字");
    expect(listSessions(path.dirname(file))[0]!.title).toBe("用户改的名字");
  });

  it("falls back to preview on missing or corrupt sidecar and ignores orphan sidecars", () => {
    const dir = makeDir();
    const writer = SessionWriter.create({ cwd: dir, home: dir, model: "main-model", version: 3 });
    writer.appendMessage({ role: "user", content: "Original first prompt for preview fallback" });
    writer.close();
    const file = writer.file;

    expect(listSessions(path.dirname(file))[0]!.title).toContain("Original first prompt");
    fs.writeFileSync(sessionTitleFile(file), '{"version":1,"title":', "utf8");
    expect(readSessionTitle(file)).toBeUndefined();
    expect(listSessions(path.dirname(file))[0]!.title).toContain("Original first prompt");

    // Valid JSON but wrong schema / empty title -> preview.
    fs.writeFileSync(sessionTitleFile(file), JSON.stringify({ version: 2, title: "wrong" }));
    expect(listSessions(path.dirname(file))[0]!.title).toContain("Original first prompt");

    // Orphan sidecar with no .jsonl: never listed and never written to.
    const orphanJsonl = path.join(path.dirname(file), "nonexistent-session.jsonl");
    expect(writeSessionTitle(orphanJsonl, { title: "orphan", source: "model" })).toBeUndefined();
    expect(fs.existsSync(sessionTitleFile(orphanJsonl))).toBe(false);
    fs.writeFileSync(sessionTitleFile(orphanJsonl), JSON.stringify({ version: 1, title: "orphan", source: "user", updatedAt: "now" }));
    expect(listSessions(path.dirname(file)).some((s) => s.title === "orphan")).toBe(false);
  });

  it("user-pinned sidecar never degrades not-started recovery in .jsonl", () => {
    const dir = makeDir();
    const session = SessionWriter.create({ cwd: dir, home: dir, model: "main-model", version: 3 });
    session.appendMessage({ role: "user", content: "Run something" }, undefined, undefined,
      { kind: "submission", requestId: "req-1", turnId: "turn-1" });
    session.startRun("turn-1");
    session.recordEvent({
      type: "assistant-done",
      content: "",
      toolCalls: [{ id: "call-1", name: "read_file", arguments: "{\"path\":\"a\"}" }],
    }, []);
    session.stopRequested("user-stop");
    session.endRun("stopped", "user-stop", "approval");
    session.close();

    writeSessionTitle(session.file, { title: "钉住标题", source: "user" });
    const loaded = loadSession(session.file);
    expect(loaded.integrity.skippedRecords).toBe(0);
    expect([...loaded.toolUi.values()][0]?.recovery).toBe("not-started");
    expect(listSessions(path.dirname(session.file)).find((s) => s.id === session.id)?.title).toBe("钉住标题");

    // Negative control: writing an unknown record type into .jsonl (which sidecars avoid)
    // sets evidenceDowngraded and flips recovery to unconfirmed.
    fs.appendFileSync(session.file, JSON.stringify({ type: "session-title", title: "inline" }) + "\n");
    const degraded = loadSession(session.file);
    expect(degraded.integrity.skippedRecords).toBe(1);
    expect([...degraded.toolUi.values()][0]?.recovery).toBe("unconfirmed");
    expect(listSessions(path.dirname(session.file)).find((s) => s.id === session.id)?.title).toBe("钉住标题");
  });
});