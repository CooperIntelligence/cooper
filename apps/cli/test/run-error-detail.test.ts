import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RUN_ERROR_DETAIL_MAX_CHARS, SessionWriter, hasSessionLocks, loadSession, type Provider } from "@cooper/core";
import { parseSettings, resolveConfig } from "@cooper/host";
import { afterEach, expect, it } from "vitest";
import { runHeadless } from "../src/headless.js";
import { CliSessionRun } from "../src/session-run.js";

const itWithLocks = it.skipIf(!hasSessionLocks());
const SECRET = "sk-cli-local-secret-424242";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function collector() {
  let text = "";
  return { write: (chunk: string) => { text += chunk; }, text: () => text };
}

itWithLocks("headless local non-HTTP failures persist redacted single-line errorDetail on run-end without changing reason or messages", async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "cooper-headless-run-end-"));
  const writer = SessionWriter.create({ cwd: dir, home: dir, model: "test-model", version: 3 });
  try {
    const config = resolveConfig(parseSettings({
      protocol: "openai-chat", model: "test-model", baseURL: "https://api.openai.com/v1", apiKey: SECRET,
    }, "config.json"));
    const provider: Provider = {
      async *stream() {
        throw new Error(`Local context parameter construction failed for key ${SECRET}\nstack frame ${SECRET}\n` + "z".repeat(1_200));
      },
    };
    const out = collector();
    const err = collector();
    const code = await runHeadless({
      config, root: dir, mode: "plan", prompt: "Trigger a local failure",
      provider, instructions: { text: "", sources: [] }, showReasoning: false,
      out, err, session: writer,
    });
    expect(code).toBe(1);
    expect(err.text()).toContain("Local context parameter construction failed");

    const raw = readFileSync(writer.file, "utf8");
    expect(raw).not.toContain(SECRET);
    const rows = raw.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const runEnds = rows.filter((row) => row.type === "run-end");
    expect(runEnds).toHaveLength(1);
    const end = runEnds[0]!;
    expect(end.status).toBe("failed");
    expect(end.reason).toBe("provider-error"); // reason enum and phase mapping unchanged
    expect(end.phase).toBe("model");
    const detail = end.errorDetail as string;
    expect(detail).toContain("Local context parameter construction failed for key [redacted]");
    expect(detail).toContain("stack frame [redacted]");
    expect(detail).not.toContain(SECRET);
    expect(detail).not.toMatch(/[\r\n]/);
    expect(detail.length).toBeLessThanOrEqual(RUN_ERROR_DETAIL_MAX_CHARS);

    const loaded = loadSession(writer.file);
    expect(loaded.runs[0]?.end?.errorDetail).toBe(detail);
    expect(loaded.integrity.skippedRecords).toBe(0);
    expect(loaded.messages.some((message) => message.content.includes("Local context parameter construction failed"))).toBe(false);
  } finally {
    writer.close();
  }
});

itWithLocks("CliSessionRun keeps stopped runs free of errorDetail and failed runs compatible", () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "cooper-cli-run-finish-"));
  const writer = SessionWriter.create({ cwd: dir, home: dir, model: "test-model", version: 3 });
  try {
    const run = new CliSessionRun(writer, [{ role: "user", content: "Hi" }]);
    expect(run.finish(true, new Error(`boom ${SECRET}`), SECRET)).toBeNull();
    expect(loadSession(writer.file).runs[0]?.end).toMatchObject({
      status: "failed", reason: "provider-error", errorDetail: "boom [redacted]",
    });

    const writer2 = SessionWriter.create({ cwd: dir, home: dir, model: "test-model", version: 3 });
    try {
      const run2 = new CliSessionRun(writer2, [{ role: "user", content: "Second" }]);
      expect(run2.requestStop()).toBeNull();
      expect(run2.finish(true, new Error("aborted locally"), SECRET)).toBeNull();
      const end = loadSession(writer2.file).runs[0]?.end;
      expect(end).toMatchObject({ status: "stopped", reason: "user-stop" });
      expect(end && "errorDetail" in end).toBe(false);
    } finally {
      writer2.close();
    }
  } finally {
    writer.close();
  }
});
