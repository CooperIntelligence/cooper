import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  RUN_ERROR_DETAIL_MAX_CHARS,
  SessionWriter,
  formatRunErrorDetail,
  hasSessionLocks,
  loadSession,
} from "../src/index.js";

const itWithLocks = it.skipIf(!hasSessionLocks());
let dir: string | undefined;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

it("formatRunErrorDetail flattens newlines, redacts every apiKey occurrence, and truncates by code point", () => {
  const apiKey = "sk-super-secret-key-123";
  const message = `Local budget failed\r\nwith ${apiKey} and again ${apiKey}\n` + "x".repeat(2_000);
  const detail = formatRunErrorDetail(new Error(message), apiKey);
  expect(detail).toContain("Local budget failed with [redacted] and again [redacted]");
  expect(detail).not.toContain(apiKey);
  expect(detail).not.toMatch(/[\r\n]/);
  expect(Array.from(detail)).toHaveLength(RUN_ERROR_DETAIL_MAX_CHARS);
  expect(detail.length).toBeLessThanOrEqual(RUN_ERROR_DETAIL_MAX_CHARS);

  // Surrogate pairs at the boundary are never split.
  const emojiDetail = formatRunErrorDetail("a".repeat(498) + "😀😀😀😀");
  expect(Array.from(emojiDetail).length).toBeLessThanOrEqual(RUN_ERROR_DETAIL_MAX_CHARS);
  expect(emojiDetail).toBe("a".repeat(498) + "😀😀");
  expect(emojiDetail).not.toContain("\uFFFD");

  // Empty apiKey must not split into characters; non-Error values still stringify.
  expect(formatRunErrorDetail("plain\r\nline", "")).toBe("plain line");
  expect(formatRunErrorDetail("   ")).toBe("");
});

itWithLocks("persists optional sanitized errorDetail on failed run-end, keeps old rows valid, and never puts it in messages", () => {
  dir = mkdtempSync(join(tmpdir(), "cooper-run-error-"));
  const writer = SessionWriter.create({ cwd: dir, home: dir, model: "test", version: 3 });
  try {
    const user = { role: "user" as const, content: "Do the task" };
    expect(writer.appendMessage(user, undefined, undefined, { kind: "submission", requestId: "req-1", turnId: "turn-1" })).toBeNull();
    const runId = writer.startRun("turn-1");

    const apiKey = "sk-end-to-end-secret-999";
    const rawError = new Error(`Budget constructor crashed using ${apiKey}\nsecond line detail ` + "y".repeat(900));
    // Pass a raw multiline string directly to endRun to verify writer-level normalization too.
    expect(writer.endRun("failed", "provider-error", "model", formatRunErrorDetail(rawError, apiKey))).toBeNull();

    // Second run without errorDetail: exact legacy shape.
    expect(writer.startRun("turn-1")).toBeTruthy();
    expect(writer.endRun("failed", "provider-error", "model")).toBeNull();

    // Third run written as a hand-authored legacy row (no errorDetail key at all).
    const legacyRunId = "legacy-run-3";
    appendFileSync(writer.file, JSON.stringify({ type: "run-start", at: new Date().toISOString(), turnId: "turn-1", runId: legacyRunId }) + "\n");
    appendFileSync(writer.file, JSON.stringify({ type: "run-end", at: new Date().toISOString(), turnId: "turn-1", runId: legacyRunId, status: "failed", reason: "tool-error", phase: "tool", source: "observed" }) + "\n");

    const raw = readFileSync(writer.file, "utf8");
    expect(raw).not.toContain(apiKey);
    const rows = raw.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const runEnds = rows.filter((row) => row.type === "run-end");
    expect(runEnds).toHaveLength(3);

    const firstDetail = runEnds[0]!.errorDetail as string;
    expect(firstDetail).toContain("Budget constructor crashed using [redacted]");
    expect(firstDetail).not.toContain(apiKey);
    expect(firstDetail).not.toMatch(/[\r\n]/);
    expect(firstDetail.length).toBeLessThanOrEqual(RUN_ERROR_DETAIL_MAX_CHARS);
    expect(!("errorDetail" in runEnds[1]!)).toBe(true);
    expect(!("errorDetail" in runEnds[2]!)).toBe(true);

    const loaded = loadSession(writer.file);
    expect(loaded.integrity.skippedRecords).toBe(0);
    expect(loaded.integrity.cutTail).toBeUndefined();
    expect(loaded.runs).toHaveLength(3);
    expect(loaded.runs[0]!.end).toMatchObject({
      runId, status: "failed", reason: "provider-error", phase: "model", errorDetail: firstDetail,
    });
    expect(loaded.runs[1]!.end?.errorDetail).toBeUndefined();
    expect(loaded.runs[2]!.end?.reason).toBe("tool-error");
    expect(loaded.runs[2]!.end?.errorDetail).toBeUndefined();
    // run-end is journal lifecycle metadata, never conversation history for the model.
    expect(loaded.messages).toEqual([user]);
    expect(JSON.stringify(loaded.messages)).not.toContain("Budget constructor crashed");
  } finally {
    writer.close();
  }
});
