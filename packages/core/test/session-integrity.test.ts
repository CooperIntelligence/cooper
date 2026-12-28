import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { formatSessionRecoveryNotice, hasSessionLocks, loadSession, SessionWriter, sessionBackupFile } from "../src/index.js";

let home: string;
let openWriters: SessionWriter[] = [];
const itWithLocks = it.skipIf(!hasSessionLocks());

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-integrity-"));
  openWriters = [];
});
afterEach(() => {
  for (const writer of openWriters.splice(0)) writer.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function makeSession(version: 1 | 2 | 3 = 1): SessionWriter {
  const writer = SessionWriter.create({ cwd: home, home, model: "test", version });
  openWriters.push(writer);
  return writer;
}

it("keeps a complete final JSON line that lacks a trailing newline and appends cleanly", () => {
  const writer = makeSession(1);
  writer.appendMessage({ role: "user", content: "你好" });
  const raw = fs.readFileSync(writer.file, "utf8");
  fs.writeFileSync(writer.file, raw.slice(0, raw.length - 1));

  const loaded = loadSession(writer.file);
  expect(loaded.messages).toEqual([{ role: "user", content: "你好" }]);
  expect(loaded.integrity.cutTail).toBeUndefined();
  expect(loaded.integrity.skippedRecords).toBe(0);

  writer.close();
  openWriters = openWriters.filter((w) => w !== writer);
  const reopened = SessionWriter.from(loaded);
  openWriters.push(reopened);
  expect(reopened.appendMessage({ role: "assistant", content: "ok" })).toBeNull();
  const after = loadSession(writer.file);
  expect(after.messages).toHaveLength(2);
  expect(after.integrity).toEqual({ skippedRecords: 0, synthesizedResults: 0, droppedToolResults: 0 });
});

it("truncates an unterminated torn tail only on recover, backing up the original bytes once", () => {
  const writer = makeSession(1);
  writer.appendMessage({ role: "user", content: "first" });
  writer.appendMessage({ role: "assistant", content: "reply" });
  fs.appendFileSync(writer.file, '{"type":"message","message":{"role":"user","content":"half');
  const originalBytes = fs.readFileSync(writer.file);

  const loaded = loadSession(writer.file);
  expect(loaded.messages.map(({ role }) => role)).toEqual(["user", "assistant"]);
  expect(loaded.integrity.cutTail).toMatchObject({ kind: "torn-tail" });
  expect(fs.readFileSync(writer.file)).toEqual(originalBytes);
  expect(fs.existsSync(sessionBackupFile(writer.file))).toBe(false);
  expect(formatSessionRecoveryNotice(loaded)).toContain("unfinished trailing line");

  writer.close();
  openWriters = openWriters.filter((w) => w !== writer);
  const reopened = SessionWriter.from(loaded);
  openWriters.push(reopened);
  expect(reopened.recover(loaded)).toBeNull();

  expect(fs.readFileSync(sessionBackupFile(writer.file))).toEqual(originalBytes);
  const truncated = fs.readFileSync(writer.file);
  expect(truncated.length).toBe(loaded.integrity.cutTail!.startByte);
  expect(truncated.toString("utf8").endsWith("\n")).toBe(true);

  expect(reopened.appendMessage({ role: "user", content: "second" })).toBeNull();
  const after = loadSession(writer.file);
  expect(after.messages.map((m) => m.content)).toEqual(["first", "reply", "second"]);
  expect(after.integrity.cutTail).toBeUndefined();

  const settledBytes = fs.readFileSync(writer.file);
  expect(reopened.recover(after)).toBeNull();
  expect(fs.readFileSync(writer.file)).toEqual(settledBytes);
});

it("choice A: a middle unparseable JSON line cuts the readable prefix to before that line", () => {
  const writer = makeSession(1);
  writer.appendMessage({ role: "user", content: "before" });
  const beforeBytes = fs.readFileSync(writer.file);
  const badLine = '{"type":"message",broken json}\n';
  const afterRow = `${JSON.stringify({ type: "message", at: new Date().toISOString(), message: { role: "user", content: "after" } })}\n`;
  fs.appendFileSync(writer.file, badLine + afterRow);

  const loaded = loadSession(writer.file);
  expect(loaded.messages).toEqual([{ role: "user", content: "before" }]);
  expect(loaded.integrity.cutTail).toMatchObject({ kind: "corrupt-line", lineNumber: 3, startByte: beforeBytes.length });
  expect(loaded.integrity.skippedRecords).toBe(0);

  writer.close();
  openWriters = openWriters.filter((w) => w !== writer);
  const reopened = SessionWriter.from(loadSession(writer.file));
  openWriters.push(reopened);
  expect(reopened.recover(loadSession(writer.file))).toBeNull();
  expect(reopened.appendMessage({ role: "user", content: "new turn" })).toBeNull();

  const reloaded = loadSession(writer.file);
  expect(reloaded.messages.map((m) => m.content)).toEqual(["before", "new turn"]);
  expect(reloaded.integrity.cutTail).toBeUndefined();
  expect(fs.readFileSync(sessionBackupFile(writer.file)).toString("utf8")).toContain("after");
});

it("does not overwrite an existing .bak on a later repair", () => {
  const writer = makeSession(1);
  writer.appendMessage({ role: "user", content: "one" });
  fs.appendFileSync(writer.file, "broken-1");
  const firstOriginal = fs.readFileSync(writer.file);

  writer.recover(loadSession(writer.file));
  expect(fs.readFileSync(sessionBackupFile(writer.file))).toEqual(firstOriginal);

  writer.appendMessage({ role: "user", content: "two" });
  fs.appendFileSync(writer.file, "broken-2");
  writer.recover(loadSession(writer.file));
  expect(fs.readFileSync(sessionBackupFile(writer.file))).toEqual(firstOriginal);
});

it("refuses to truncate when the file size changed after the read", () => {
  const writer = makeSession(1);
  writer.appendMessage({ role: "user", content: "safe" });
  fs.appendFileSync(writer.file, "torn-tail");
  const stale = loadSession(writer.file);

  fs.appendFileSync(writer.file, "-more-data");
  expect(writer.recover(stale)?.message).toMatch(/changed before recovery/);
  expect(fs.existsSync(sessionBackupFile(writer.file))).toBe(false);
  expect(fs.readFileSync(writer.file).toString("utf8")).toContain("-more-data");
});

it("skips schema-invalid or unknown JSON records without cutting later turns, and downgrades tool evidence", () => {
  const writer = makeSession(1);
  writer.appendMessage({ role: "user", content: "u1" });
  writer.appendMessage({
    role: "assistant",
    content: "",
    toolCalls: [{ id: "c1", name: "run_command", arguments: "{}" }],
  });
  fs.appendFileSync(writer.file, `${JSON.stringify({ type: "future-record", payload: 1 })}\n`);
  writer.appendMessage({ role: "assistant", content: "later answer" });

  const loaded = loadSession(writer.file);
  expect(loaded.integrity.cutTail).toBeUndefined();
  expect(loaded.integrity.skippedRecords).toBe(1);
  expect(loaded.integrity.synthesizedResults).toBe(1);
  expect(loaded.integrity.droppedToolResults).toBe(0);
  expect(loaded.messages.map(({ role }) => role)).toEqual(["user", "assistant", "tool", "assistant"]);
  expect(loaded.toolUi.get(2)?.recovery).toBe("unconfirmed");
  expect(formatSessionRecoveryNotice(loaded)).toContain("unrecognized or invalid");
});

it("reads legacy run-start rows with reviewOnly fields without flagging them as skipped or cutting the log", () => {
  const writer = makeSession(2);
  fs.appendFileSync(writer.file, `${JSON.stringify({
    type: "run-start", at: new Date().toISOString(), turnId: "legacy-turn", runId: "legacy-run", reviewOnly: true,
  })}\n`);
  fs.appendFileSync(writer.file, `${JSON.stringify({
    type: "run-end", at: new Date().toISOString(), turnId: "legacy-turn", runId: "legacy-run",
    status: "completed", reason: "completed", source: "observed",
  })}\n`);
  writer.appendMessage({ role: "assistant", content: "Legacy review finished" });

  const loaded = loadSession(writer.file);
  expect(loaded.integrity).toEqual({ skippedRecords: 0, synthesizedResults: 0, droppedToolResults: 0 });
  expect(loaded.runs).toHaveLength(1);
  expect(loaded.runs[0]?.end?.status).toBe("completed");
  expect(loaded.messages).toEqual([{ role: "assistant", content: "Legacy review finished" }]);
});

it("handles multibyte UTF-8 before a torn tail using exact byte offsets", () => {
  const writer = makeSession(1);
  writer.appendMessage({ role: "user", content: "中文🚀测试" });
  writer.appendMessage({ role: "assistant", content: "回答✅" });
  const prefixBytes = fs.readFileSync(writer.file);
  fs.appendFileSync(writer.file, Buffer.from('{"type":"message","message":{"role":"user","content":"半截', "utf8").subarray(0, 30));

  const loaded = loadSession(writer.file);
  expect(loaded.messages).toHaveLength(2);
  expect(loaded.integrity.cutTail?.startByte).toBe(prefixBytes.length);
  expect(writer.recover(loaded)).toBeNull();
  expect(fs.readFileSync(writer.file).length).toBe(prefixBytes.length);
  expect(loadSession(writer.file).messages).toEqual(loaded.messages);
});

itWithLocks("repaired durable sessions resume cleanly and never revive skipped review gates", () => {
  const writer = makeSession(2);
  writer.appendMessage({ role: "user", content: "do it" }, undefined, undefined,
    { kind: "submission", requestId: "r1", turnId: "t1" });
  const turnId = "t1";
  writer.startRun(turnId);
  writer.recordEvent({ type: "assistant-done", content: "", toolCalls: [{ id: "c1", name: "edit", arguments: "{}" }] }, []);
  fs.appendFileSync(writer.file, '{"type":"run-end","broken');
  const bytesOnDisk = fs.readFileSync(writer.file);

  const loaded = loadSession(writer.file);
  expect(loaded.integrity.cutTail).toMatchObject({ kind: "torn-tail" });
  expect(fs.readFileSync(writer.file)).toEqual(bytesOnDisk);
  writer.close();
  openWriters = openWriters.filter((w) => w !== writer);

  const durableWriter = SessionWriter.from(loaded, { writeV2: true });
  openWriters.push(durableWriter);
  expect(durableWriter.recover(loaded)).toBeNull();
  const recovered = loadSession(writer.file);
  expect(recovered.integrity.cutTail).toBeUndefined();
  expect(recovered.recoveryNeeded).toBe(false);
  expect(recovered.runs.at(-1)?.end?.status).toBe("interrupted");
  expect(fs.existsSync(sessionBackupFile(writer.file))).toBe(true);
});
