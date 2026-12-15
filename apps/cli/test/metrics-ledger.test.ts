import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MetricsLedger, readLastRunSummary } from "../src/metrics-ledger.js";
import type { RunMetricsRecord } from "@cooper/core";

const tempDirs: string[] = [];

async function tempFile(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cooper-ledger-"));
  tempDirs.push(dir);
  return path.join(dir, "session.jsonl");
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const started: RunMetricsRecord = {
  schemaVersion: 1,
  runId: "run-a",
  at: "2026-12-15T00:00:00.000Z",
  type: "run.started",
  sessionId: "sess",
  model: "m",
  protocol: null,
  mode: "ask",
  cooperVersion: null,
  workspace: null,
  contextWindow: null,
  resumed: false,
};

describe("MetricsLedger", () => {
  it("truncates by default and appends when asked", async () => {
    const file = await tempFile();
    const first = new MetricsLedger(file);
    first.write(started);
    first.close();

    const appended = new MetricsLedger(file, { append: true });
    appended.write({ ...started, runId: "run-b" });
    appended.close();

    const lines = (await readFile(file, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).runId).toBe("run-a");
    expect(JSON.parse(lines[1]!).runId).toBe("run-b");

    const truncated = new MetricsLedger(file);
    truncated.write({ ...started, runId: "run-c" });
    truncated.close();
    const replaced = (await readFile(file, "utf8")).trim().split("\n");
    expect(replaced).toHaveLength(1);
    expect(JSON.parse(replaced[0]!).runId).toBe("run-c");
  });
});

describe("readLastRunSummary", () => {
  it("returns the last run.finished, skipping a torn trailing line", async () => {
    const file = await tempFile();
    await writeFile(
      file,
      [
        JSON.stringify({ ...started, runId: "run-a", type: "run.finished", status: "completed" }),
        JSON.stringify({ ...started, runId: "run-b" }),
        '{"type":"run.finished","runId":"run-b","status":', // torn by a hard kill
      ].join("\n"),
    );
    const summary = readLastRunSummary(file);
    expect(summary?.runId).toBe("run-a");
    expect(summary?.status).toBe("completed");
  });

  it("returns null when the file is missing or has no terminal record", async () => {
    const missing = await tempFile();
    expect(readLastRunSummary(missing)).toBeNull();

    const open = await tempFile();
    await writeFile(open, `${JSON.stringify(started)}\n`);
    expect(readLastRunSummary(open)).toBeNull();
  });
});
