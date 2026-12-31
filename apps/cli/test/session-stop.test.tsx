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
import { prepareCliSession } from "../src/session-run.js";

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
      systemLocale="en-US"
      autoTitle={false}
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
    expect(prepareCliSession(writer).notice).toBeUndefined();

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
] as const)("leaves an observed %s run untouched during session preparation", (status, reason, phase) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-settled-"));
  const writer = SessionWriter.create({ cwd: root, home: root, model: "test", version: 3 });
  let reopened: SessionWriter | undefined;
  try {
    writer.appendMessage({ role: "user", content: "Do the work" }, undefined, undefined,
      { kind: "submission", requestId: "request-1", turnId: "turn-1" });
    writer.startRun("turn-1", { runId: "run-1" });
    writer.endRun(status, reason, phase);
    writer.close();
    const before = fs.readFileSync(writer.file);
    reopened = SessionWriter.from(loadSession(writer.file), { writeV2: true });
    expect(prepareCliSession(reopened).notice).toBeUndefined();
    expect(loadSession(writer.file).runs[0]?.end).toMatchObject({ status, reason });
    expect(fs.readFileSync(writer.file)).toEqual(before);
  } finally {
    reopened?.close();
    writer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("fills an unrecorded dispatched tool result with an outcome-unknown result and closes the run on write prep", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-stop-review-"));
  const writer = SessionWriter.create({ cwd: root, home: root, model: "test", version: 3 });
  let reopened: SessionWriter | undefined;
  try {
    writer.appendMessage({ role: "user", content: "Edit the file" }, undefined, undefined,
      { kind: "submission", requestId: "request-1", turnId: "turn-1" });
    writer.startRun("turn-1", { runId: "run-1" });
    const call = { id: "call-1", name: "write_file", arguments: "{}" };
    writer.recordEvent({ type: "assistant-done", content: "", toolCalls: [call] }, []);
    writer.beforeTool(call, true);
    writer.close();

    const crashedBytes = fs.readFileSync(writer.file);
    const loaded = loadSession(writer.file);
    expect(fs.readFileSync(writer.file)).toEqual(crashedBytes);
    expect(loaded.runs[0]?.end).toBeUndefined();
    expect(loaded.toolUi.get(2)?.recovery).toBe("outcome-unknown");
    expect(loaded.messages[2]).toMatchObject({ role: "tool", toolCallId: "call-1", isError: true });

    reopened = SessionWriter.from(loaded, { writeV2: true });
    const prepared = prepareCliSession(reopened);
    expect(prepared.notice).toContain("outcome-unverified");
    const saved = loadSession(writer.file);
    expect(saved.runs[0]?.end).toMatchObject({ status: "interrupted", source: "recovered" });
    expect(saved.recoveryNeeded).toBe(false);
    expect(saved.messages).toEqual(loaded.messages);
  } finally {
    reopened?.close();
    writer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("recovers a crashed CLI session directly into normal continuation without a forced review turn", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-recover-review-"));
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 24 });
  const frames: string[] = [];
  stdout.on("data", (chunk) => { frames.push(String(chunk)); });
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({
    protocol: "openai-chat", model: "test", baseURL: "https://test.invalid", apiKey: "test",
  }));
  const config = loadConfig({ home: root });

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
  expect(prepared.notice).toBeDefined();

  const requests: { messages: { role: string; content?: unknown; runtime?: string }[] }[] = [];
  const provider: Provider = {
    async *stream(request) {
      requests.push({ messages: [...request.messages] as typeof requests[number]["messages"] });
      const content = "Continued directly.\n";
      yield { type: "text", delta: content };
      yield { type: "done", message: { content, toolCalls: [] }, finishReason: "stop" };
    },
  };
  const app = render(
    <App
      systemLocale="en-US"
      autoTitle={false}
      config={config} root={root} mode="ask" modeSource="default"
      instructions={{ text: "", sources: [] }} showReasoningFlag={false}
      provider={provider} tools={[]}
      mcp={{ sources: [], statuses: [], warnings: [] }} session={reopened} resumed={prepared.session}
      resumeNotice={prepared.notice}
    />,
    { stdin, stdout, interactive: true, patchConsole: false, exitOnCtrlC: false },
  );
  try {
    await vi.waitFor(() => expect(stdin.setRawMode).toHaveBeenCalledWith(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(frames.join("")).toContain("unanswered tool"), { timeout: 10_000 });
    expect(loadSession(reopened.file).runs[0]?.end).toMatchObject({ status: "interrupted", source: "recovered" });

    stdin.write("continue please");
    await vi.waitFor(() => expect(frames.join("")).toContain("continue please"), { timeout: 10_000 });
    stdin.write("\r");
    await vi.waitFor(() => expect(frames.join("")).toContain("Continued directly."), { timeout: 10_000 });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.messages.at(-1)).toMatchObject({ role: "user", content: "continue please" });
    expect(requests[0]?.messages.at(-1)?.runtime).toBeUndefined();
    const toolMsg = requests[0]?.messages.find((m) => m.role === "tool");
    expect(typeof toolMsg?.content === "string" && toolMsg.content).toContain("Do not assume it succeeded");

    const saved = loadSession(reopened.file);
    expect(saved.runs.map(({ end }) => end?.status)).toEqual(["interrupted", "completed"]);
  } finally {
    app.unmount();
    await app.waitUntilExit();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 40_000);

it("continues directly after a side-effecting tool aborts mid-execution with its recorded error result", async () => {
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
  const seenLastMessages: unknown[] = [];
  let requests = 0;
  const provider: Provider = {
    async *stream(request) {
      requests += 1;
      seenLastMessages.push(request.messages.at(-1));
      const content = requests === 1
        ? null
        : "Continued normally.\n";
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
      systemLocale="en-US"
      autoTitle={false}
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
    await vi.waitFor(() => expect(frames.join("")).toContain("Interrupted."), { timeout: 10_000 });
    const interrupted = loadSession(writer.file);
    expect(interrupted.runs[0]?.end).toMatchObject({ status: "stopped", reason: "user-stop" });
    expect([...interrupted.toolUi.values()].every(({ requiresReview }) => !requiresReview)).toBe(true);
    expect(interrupted.messages.some((m) => m.role === "tool" && m.content.includes("write interrupted"))).toBe(true);
    expect(requests).toBe(1);

    stdin.write("continue please");
    await vi.waitFor(() => expect(frames.join("")).toContain("continue please"), { timeout: 10_000 });
    stdin.write("\r");
    await vi.waitFor(() => expect(frames.join("")).toContain("Continued normally."), { timeout: 10_000 });
    expect(requests).toBe(2);
    expect(seenLastMessages[1]).toMatchObject({ role: "user", content: "continue please" });
    const saved = loadSession(writer.file);
    expect(saved.runs.map(({ end }) => end?.status)).toEqual(["stopped", "completed"]);
  } finally {
    app.unmount();
    await app.waitUntilExit();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 40_000);
