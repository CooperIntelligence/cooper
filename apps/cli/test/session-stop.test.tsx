import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { SessionWriter, loadSession, type Provider, type Tool } from "@cooper/core";
import { loadConfig } from "@cooper/host";
import { render } from "ink";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { App } from "../src/app.js";
import { prepareCliSession, requireReadySession } from "../src/session-run.js";

it("keeps a v3 TUI session usable after the user stops a run", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-stop-resume-"));
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 24 });
  let output = "";
  stdout.on("data", (chunk) => { output += String(chunk); });
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({
    protocol: "openai-chat", model: "test", baseURL: "https://test.invalid", apiKey: "test",
  }));
  const config = loadConfig({ home: root });
  const writer = SessionWriter.create({ cwd: root, home: root, model: config.model, version: 3 });
  let calls = 0;
  let firstStarted = false;
  const provider: Provider = {
    async *stream(request) {
      calls += 1;
      if (calls === 1) {
        yield { type: "text", delta: "working\n" };
        firstStarted = true;
        await new Promise<void>((resolve) => {
          if (request.signal?.aborted) resolve();
          else request.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        request.signal?.throwIfAborted();
        return;
      }
      yield { type: "text", delta: "second reply\n" };
      yield { type: "done", message: { content: "second reply\n", toolCalls: [] }, finishReason: "stop" };
    },
  };
  const app = render(
    <App
      config={config} root={root} mode="ask" modeSource="default"
      instructions={{ text: "", sources: [] }} showReasoningFlag={false}
      provider={provider} tools={[]}
      mcp={{ sources: [], statuses: [], warnings: [] }} session={writer} resumed={null}
    />,
    { stdin, stdout, interactive: true, patchConsole: false, exitOnCtrlC: false },
  );
  try {
    await vi.waitFor(() => expect(stdin.setRawMode).toHaveBeenCalledWith(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(fs.readFileSync(writer.file, "utf8")).toContain('"permission-mode"'), { timeout: 10_000 });
    stdin.write("first prompt");
    await vi.waitFor(() => expect(output).toContain("first prompt"), { timeout: 10_000 });
    stdin.write("\r");
    await vi.waitFor(() => expect(firstStarted).toBe(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(output).toContain("working"), { timeout: 10_000 });
    stdin.write("\x1b");
    await vi.waitFor(() => expect(output).toContain("Interrupted."), { timeout: 10_000 });
    expect(loadSession(writer.file).runs[0]?.end).toMatchObject({ status: "stopped", reason: "user-stop" });
    expect(() => requireReadySession(loadSession(writer.file))).not.toThrow();

    stdin.write("second prompt");
    await vi.waitFor(() => expect(output).toContain("second prompt"), { timeout: 10_000 });
    stdin.write("\r");
    await vi.waitFor(() => expect(output).toContain("second reply"), { timeout: 10_000 });
    expect(output).not.toContain("Recover the last turn in Cooper Desktop");
    expect(calls).toBe(2);
    expect(loadSession(writer.file).runs.map(({ end }) => end?.status)).toEqual(["stopped", "completed"]);
  } finally {
    app.unmount();
    await app.waitUntilExit();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 40_000);

it.each([
  ["limit-reached", "limit-reached", "model"],
  ["failed", "provider-error", "model"],
] as const)("admits an observed %s run without review evidence", (status, reason, phase) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-settled-"));
  const writer = SessionWriter.create({ cwd: root, home: root, model: "test", version: 3 });
  try {
    writer.appendMessage({ role: "user", content: "Do the work" }, undefined, undefined,
      { kind: "submission", requestId: "request-1", turnId: "turn-1" });
    writer.startRun("turn-1", { runId: "run-1" });
    writer.endRun(status, reason, phase);
    writer.close();
    expect(() => requireReadySession(loadSession(writer.file))).not.toThrow();
  } finally {
    writer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("keeps a stopped run with a tool outcome awaiting review in the CLI read-only flow", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-stop-review-"));
  const writer = SessionWriter.create({ cwd: root, home: root, model: "test", version: 3 });
  try {
    writer.appendMessage({ role: "user", content: "Edit the file" }, undefined, undefined,
      { kind: "submission", requestId: "request-1", turnId: "turn-1" });
    writer.startRun("turn-1", { runId: "run-1" });
    const call = { id: "call-1", name: "write_file", arguments: "{}" };
    writer.recordEvent({ type: "assistant-done", content: "", toolCalls: [call] }, []);
    writer.beforeTool(call, true);
    writer.recordEvent({
      type: "tool-end", call, summary: "Write", result: { content: "Stopped", isError: true },
      isError: true, denied: false, durationMs: 1, mutable: true, requiresReview: true,
    }, []);
    writer.endRun("stopped", "user-stop", "tool");
    expect(prepareCliSession(writer).state).toBe("review");
    writer.close();
    const saved = loadSession(writer.file);
    expect(saved.needsReview).toBe(true);
    // Headless cannot answer the interactive review; the TUI does it itself.
    expect(() => requireReadySession(saved)).toThrow("Cooper CLI");
  } finally {
    writer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("recovers a crashed CLI session itself through a read-only review and confirmation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-recover-review-"));
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 24 });
  const frames: string[] = [];
  stdout.on("data", (chunk) => { frames.push(String(chunk)); });
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({
    protocol: "openai-chat", model: "test", baseURL: "https://test.invalid", apiKey: "test",
  }));
  const config = loadConfig({ home: root });

  // Simulate a process that dispatched a mutable tool and died before its result.
  const crashed = SessionWriter.create({ cwd: root, home: root, model: config.model, version: 3 });
  crashed.appendMessage({ role: "user", content: "Edit the file" }, undefined, undefined,
    { kind: "submission", requestId: "request-1", turnId: "turn-1" });
  crashed.startRun("turn-1", { runId: "run-crashed" });
  const call = { id: "call-crash", name: "write_file", arguments: "{}" };
  crashed.recordEvent({ type: "assistant-done", content: "", toolCalls: [call] }, []);
  crashed.beforeTool(call, true);
  crashed.close();

  const reopened = SessionWriter.from(loadSession(crashed.file), { writeV2: true });
  const prepared = prepareCliSession(reopened);
  expect(prepared.state).toBe("review");
  expect(prepared.reviewTurnId).toBe("turn-1");

  const requests: { messages: unknown[] }[] = [];
  const provider: Provider = {
    async *stream(request) {
      requests.push({ messages: [...request.messages] });
      const content = requests.length === 1
        ? "Checked current state. The file write outcome is unknown.\n"
        : "Continued after review.\n";
      yield { type: "text", delta: content };
      yield { type: "done", message: { content, toolCalls: [] }, finishReason: "stop" };
    },
  };
  const app = render(
    <App
      config={config} root={root} mode="ask" modeSource="default"
      instructions={{ text: "", sources: [] }} showReasoningFlag={false}
      provider={provider} tools={[]}
      mcp={{ sources: [], statuses: [], warnings: [] }} session={reopened} resumed={prepared.session}
    />,
    { stdin, stdout, interactive: true, patchConsole: false, exitOnCtrlC: false },
  );
  try {
    await vi.waitFor(() => expect(stdin.setRawMode).toHaveBeenCalledWith(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(frames.join("")).toContain("interrupted turn"), { timeout: 10_000 });
    expect(loadSession(reopened.file).runs[0]?.end).toMatchObject({ status: "interrupted", source: "recovered" });

    stdin.write("continue please");
    await vi.waitFor(() => expect(frames.join("")).toContain("continue please"), { timeout: 10_000 });
    stdin.write("\r");
    await vi.waitFor(() => expect(frames.join("")).toContain("Checked current state."), { timeout: 10_000 });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.messages.at(-1)).toMatchObject({ role: "user", runtime: "recovery" });
    expect(frames.join("")).not.toContain("Cooper Desktop");

    await vi.waitFor(() => {
      const output = frames.join("");
      const finished = output.lastIndexOf("Read-only recovery review finished.");
      expect(finished).toBeGreaterThanOrEqual(0);
      expect(output.slice(finished)).toContain("continue please");
    }, { timeout: 10_000 });
    // The held prompt is back in the editor; Enter confirms continuation.
    stdin.write("\r");
    await vi.waitFor(() => expect(frames.join("")).toContain("Continued after review."), { timeout: 10_000 });
    expect(requests).toHaveLength(2);
    expect(requests[1]?.messages.at(-1)).toMatchObject({ role: "user", content: "continue please" });
    const saved = loadSession(reopened.file);
    expect(saved.needsReview).toBe(false);
    expect(saved.runs.map(({ reviewOnly, reviewConfirmed, end }) => ({
      reviewOnly, reviewConfirmed, status: end?.status,
    }))).toEqual([
      { reviewOnly: undefined, reviewConfirmed: undefined, status: "interrupted" },
      { reviewOnly: true, reviewConfirmed: undefined, status: "completed" },
      { reviewOnly: undefined, reviewConfirmed: true, status: "completed" },
    ]);
  } finally {
    app.unmount();
    await app.waitUntilExit();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 40_000);

it("marks an interrupted side-effecting tool uncertain and reviews it before continuing", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-tool-abort-"));
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 24 });
  const frames: string[] = [];
  stdout.on("data", (chunk) => { frames.push(String(chunk)); });
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({
    protocol: "openai-chat", model: "test", baseURL: "https://test.invalid", apiKey: "test",
  }));
  const config = loadConfig({ home: root });
  const writer = SessionWriter.create({ cwd: root, home: root, model: config.model, version: 3 });

  let toolStarted = false;
  const schema = z.object({});
  const slowWrite: Tool<typeof schema> = {
    name: "slow_write",
    description: "Test a side-effecting tool that is interrupted mid-execution.",
    inputSchema: schema,
    capabilities: ["write"],
    actionOf: () => ({ kind: "fs.write", path: "touched.txt" }),
    summarize: () => "Write touched.txt",
    async execute(_input, context) {
      toolStarted = true;
      await new Promise<void>((resolve) => {
        if (context.signal?.aborted) resolve();
        else context.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new Error("write interrupted after it may have touched the file");
    },
  };
  let requests = 0;
  const provider: Provider = {
    async *stream(request) {
      requests += 1;
      const last = request.messages.at(-1);
      const content = last?.role === "user" && last.runtime === "recovery"
        ? "Reviewed: the interrupted write outcome is unknown.\n"
        : last?.role === "user" && last.content === "continue please"
          ? "Continued after review.\n"
          : null;
      if (content === null) {
        yield {
          type: "done", finishReason: "tool_calls",
          message: { content: "", toolCalls: [{ id: "call-slow", name: "slow_write", arguments: "{}" }] },
        };
        return;
      }
      yield { type: "text", delta: content };
      yield { type: "done", message: { content, toolCalls: [] }, finishReason: "stop" };
    },
  };
  const app = render(
    <App
      config={config} root={root} mode="acceptEdits" modeSource="default"
      instructions={{ text: "", sources: [] }} showReasoningFlag={false}
      provider={provider} tools={[slowWrite]}
      mcp={{ sources: [], statuses: [], warnings: [] }} session={writer} resumed={null}
    />,
    { stdin, stdout, interactive: true, patchConsole: false, exitOnCtrlC: false },
  );
  try {
    await vi.waitFor(() => expect(stdin.setRawMode).toHaveBeenCalledWith(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(fs.readFileSync(writer.file, "utf8")).toContain('"permission-mode"'), { timeout: 10_000 });
    stdin.write("run the tool");
    await vi.waitFor(() => expect(frames.join("")).toContain("run the tool"), { timeout: 10_000 });
    stdin.write("\r");
    await vi.waitFor(() => expect(toolStarted).toBe(true), { timeout: 10_000 });
    stdin.write("\x1b");
    await vi.waitFor(() => expect(frames.join("")).toContain("interrupted turn with unverified tool outcomes"), { timeout: 10_000 });
    const interrupted = loadSession(writer.file);
    expect(interrupted.runs[0]?.end).toMatchObject({ status: "stopped", reason: "user-stop", phase: "tool" });
    expect(interrupted.needsReview).toBe(true);
    expect([...interrupted.toolUi.values()].some(({ requiresReview }) => requiresReview)).toBe(true);
    expect(requests).toBe(1);

    stdin.write("continue please");
    await vi.waitFor(() => expect(frames.join("")).toContain("continue please"), { timeout: 10_000 });
    stdin.write("\r");
    await vi.waitFor(() => expect(frames.join("")).toContain("Reviewed: the interrupted write outcome is unknown."), { timeout: 10_000 });
    expect(requests).toBe(2);
    await vi.waitFor(() => expect(frames.join("")).toContain("Read-only recovery review finished."), { timeout: 10_000 });
    stdin.write("\r");
    await vi.waitFor(() => expect(frames.join("")).toContain("Continued after review."), { timeout: 10_000 });
    expect(requests).toBe(3);
    const saved = loadSession(writer.file);
    expect(saved.needsReview).toBe(false);
    expect(saved.runs.map(({ end, reviewOnly, reviewConfirmed }) => ({
      status: end?.status, reviewOnly, reviewConfirmed,
    }))).toEqual([
      { status: "stopped", reviewOnly: undefined, reviewConfirmed: undefined },
      { status: "completed", reviewOnly: true, reviewConfirmed: undefined },
      { status: "completed", reviewOnly: undefined, reviewConfirmed: true },
    ]);
  } finally {
    app.unmount();
    await app.waitUntilExit();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 40_000);
