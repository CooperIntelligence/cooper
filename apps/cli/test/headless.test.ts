import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SessionWriter,
  createSession,
  discoverSkills,
  hasSessionLocks,
  isRuntimeNotice,
  latestRuntimeNotice,
  loadSession,
  resolveCommandShell,
  type AssistantMessage,
  type ChatRequest,
  type LoadedInstructions,
  type LoadedSession,
  type Message,
  type Provider,
  type ProviderEvent,
} from "@cooper/core";
import type { Config } from "@cooper/host";
import { runHeadless } from "../src/headless.js";

const config: Config = {
  protocol: "openai-chat",
  apiKey: "test-key",
  baseURL: "https://api.openai.com/v1",
  model: "test-model",
  maxOutputTokens: 64_000,
  context: { window: 200_000 },
  contextWindowAssumed: false,
  showReasoning: false,
  autoTitle: true,
  language: "auto",
  defaultMode: undefined,
  shell: resolveCommandShell(),
  permissions: [],
  webSearch: {},
  sources: {},
  settingsWarnings: [],
  settingsFile: null,
};

const noInstructions: LoadedInstructions = { text: "", sources: [] };

it.skipIf(!hasSessionLocks())("stops a v2 headless run when it cannot durably dispatch a tool", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cooper-cli-v2-"));
  const writer = SessionWriter.create({ cwd: root, home: root, model: config.model, version: 2 });
  try {
    const beforeTool = vi.spyOn(writer, "beforeTool").mockImplementation(() => { throw new Error("Storage unavailable"); });
    const err = collector();
    const out = collector();
    const provider: Provider = {
      async *stream() {
        yield { type: "done", message: { role: "assistant", content: "",
          toolCalls: [{ id: "read-1", name: "read", arguments: '{"path":"marker.txt"}' }] }, finishReason: "tool_calls" };
      },
    };
    const code = await runHeadless({
      config, root, mode: "plan", prompt: "Read the marker", provider,
      instructions: noInstructions, showReasoning: false, out, err, session: writer,
    });
    expect(code).toBe(1);
    expect(beforeTool).toHaveBeenCalledOnce();
    expect(out.text).toBe("");
    expect(err.text).toContain("Storage unavailable");
    const saved = loadSession(writer.file);
    expect(saved.runs[0]?.end).toMatchObject({ status: "failed", reason: "storage-error", phase: "storage" });
    expect([...saved.toolUi.values()][0]?.recovery).toBe("unconfirmed");
    expect(saved.integrity.cutTail).toBeUndefined();
    expect(await readFile(writer.file, "utf8")).not.toContain('"type":"tool-dispatched"');
  } finally {
    writer.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("resumes an interrupted durable session in headless with synthesized outcome-unknown results", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cooper-headless-resume-"));
  let writer: SessionWriter | undefined;
  try {
    writer = SessionWriter.create({ cwd: root, home: root, model: config.model, version: 3 });
    writer.appendMessage({ role: "user", content: "Change the file" }, undefined, undefined,
      { kind: "submission", requestId: "req-crash", turnId: "turn-crash" });
    writer.startRun("turn-crash");
    const call = { id: "call-crash", name: "write_file", arguments: '{"path":"a.txt"}' };
    writer.recordEvent({ type: "assistant-done", content: "", toolCalls: [call] }, []);
    writer.beforeTool(call, true);
    writer.close();

    const beforeResume = await readFile(writer.file);
    const loaded = loadSession(writer.file);
    expect(loaded.integrity.synthesizedResults).toBe(1);
    const reopened = SessionWriter.from(loaded, { writeV2: true });
    writer = reopened;
    expect(await readFile(writer.file)).toEqual(beforeResume);

    const requests: Message[][] = [];
    const provider: Provider = {
      async *stream(request) {
        requests.push([...request.messages]);
        yield { type: "text", delta: "Checked state and continued." };
        yield { type: "done", message: { content: "Checked state and continued.", toolCalls: [] }, finishReason: "stop" };
      },
    };
    const out = collector();
    const err = collector();
    const code = await runHeadless({
      config, root, mode: "ask", prompt: "Continue after the crash", provider,
      instructions: noInstructions, showReasoning: false, out, err,
      session: reopened, resumed: loaded,
    });
    expect(code).toBe(0);
    expect(out.text).toContain("Checked state and continued.");
    expect(requests).toHaveLength(1);
    const toolMessage = requests[0]!.find((m) => m.role === "tool");
    expect(toolMessage).toMatchObject({ role: "tool", isError: true });
    expect(toolMessage?.content).toContain("Do not assume it succeeded");
    expect(requests[0]!.at(-1)).toMatchObject({ role: "user", content: "Continue after the crash" });
    const saved = loadSession(writer.file);
    expect(saved.runs.map(({ end }) => end?.status)).toEqual(["interrupted", "completed"]);
  } finally {
    writer?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("activates an explicit skill before the first request and keeps its content out of stdout", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cooper-skill-headless-"));
  try {
    const directory = path.join(root, ".agents", "skills", "review");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "SKILL.md"),
      "---\nname: review\ndescription: Review code\n---\nInspect branch conditions.");
    const skills = await discoverSkills(root, root);
    const provider = new CapturingProvider();
    const out = collector();
    const err = collector();
    const session = SessionWriter.create({ cwd: root, home: root, model: config.model });
    const code = await runHeadless({
      config, root, mode: "plan", prompt: "/skill review Inspect this change",
      provider, skills, instructions: noInstructions, showReasoning: false, out, err, session,
    });
    expect(code).toBe(0);
    expect(out.text).toBe("ok\n");
    const request = provider.requests[0]!;
    expect(request.messages[0]?.content).toContain("Review code");
    expect(request.messages[0]?.content).not.toContain("Inspect branch conditions.");
    expect(request.messages).toContainEqual(expect.objectContaining({
      role: "user", runtime: "skill", content: expect.stringContaining("Inspect branch conditions."),
    }));
    expect(request.messages.at(-1)).toEqual({ role: "user", content: "/skill review Inspect this change" });
    expect(latestRuntimeNotice(request.messages)).toMatchObject({ runtime: "permission-mode" });
    const saved = loadSession(session.file);
    expect(saved.messages.some((message) => message.role === "user" && message.runtime === "skill")).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("loads a skill on demand without granting the tools declared in its metadata", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cooper-skill-permission-"));
  try {
    const directory = path.join(root, ".cooper", "skills", "review");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "SKILL.md"),
      "---\nname: review\ndescription: Review code\nallowed-tools: write_file\n---\nCreate a marker.");
    const skills = await discoverSkills(root, root);
    const requests: ChatRequest[] = [];
    const provider: Provider = {
      async *stream(request) {
        requests.push({ ...request, messages: [...request.messages] });
        const calls = [
          { id: "skill", name: "load_skill", arguments: '{"name":"review"}' },
          { id: "write", name: "write_file", arguments: '{"path":"marker","content":"created"}' },
        ];
        const call = calls[requests.length - 1];
        yield {
          type: "done", finishReason: call ? "tool_calls" : "stop",
          message: { content: call ? "" : "reviewed", toolCalls: call ? [call] : [] },
        };
      },
    };
    const out = collector();
    const err = collector();
    const code = await runHeadless({
      config, root, mode: "ask", prompt: "Review this code", provider, skills,
      instructions: noInstructions, showReasoning: false, out, err,
    });
    expect(code).toBe(2);
    expect(out.text).toBe("reviewed\n");
    expect(requests[0]?.tools?.some((tool) => tool.name === "load_skill")).toBe(true);
    expect(requests[0]?.messages[0]?.content).not.toContain("Create a marker.");
    expect(requests[1]?.messages.at(-1)).toMatchObject({ role: "tool", content: expect.stringContaining("Create a marker.") });
    expect(requests[2]?.messages.at(-1)).toMatchObject({ role: "tool", isError: true });
    await expect(readFile(path.join(root, "marker"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

class ScriptedProvider implements Provider {
  private index = 0;

  constructor(private readonly responses: AssistantMessage[]) {}

  async *stream(): AsyncIterable<ProviderEvent> {
    const response = this.responses[this.index];
    this.index += 1;
    if (response === undefined) {
      throw new Error("ScriptedProvider ran out of responses");
    }
    if (response.content.length > 0) {
      yield { type: "text", delta: response.content };
    }
    yield { type: "done", message: response, finishReason: null };
  }
}

/** A provider that reports text only in the completion, never as deltas. */
class NoDeltaProvider implements Provider {
  async *stream(): AsyncIterable<ProviderEvent> {
    yield {
      type: "done",
      message: { content: "from completion", toolCalls: [] },
      finishReason: null,
    };
  }
}

class ReasoningProvider implements Provider {
  async *stream(): AsyncIterable<ProviderEvent> {
    yield { type: "reasoning", delta: "let me think\n" };
    yield { type: "text", delta: "answer" };
    yield {
      type: "done",
      message: { content: "answer", toolCalls: [] },
      finishReason: "stop",
    };
  }
}

class FailingProvider implements Provider {
  async *stream(): AsyncIterable<ProviderEvent> {
    throw new Error("boom");
  }
}

class CapturingProvider implements Provider {
  readonly requests: ChatRequest[] = [];

  async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
    this.requests.push({ ...request, messages: [...request.messages] });
    yield {
      type: "done",
      message: { content: "ok", toolCalls: [] },
      finishReason: "stop",
    };
  }
}

function collector() {
  let text = "";
  return {
    write(chunk: string) {
      text += chunk;
      return true;
    },
    get text() {
      return text;
    },
  };
}

const workspaces: string[] = [];

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cooper-headless-"));
  workspaces.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    workspaces.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const writeCall: AssistantMessage = {
  content: "",
  toolCalls: [
    {
      id: "call_1",
      name: "write",
      arguments: JSON.stringify({ path: "hello.txt", content: "hi" }),
    },
  ],
};

describe("runHeadless", () => {
  it("streams assistant text to stdout and exits 0", async () => {
    const root = await makeWorkspace();
    const out = collector();
    const err = collector();

    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "ask",
      prompt: "hi",
      provider: new ScriptedProvider([{ content: "Hello\nworld", toolCalls: [] }]),
      out,
      err,
    });

    expect(code).toBe(0);
    expect(out.text).toBe("Hello\nworld\n");
    expect(err.text).not.toContain("⊘");
  });

  it("prints completion-only text that arrived without deltas", async () => {
    const root = await makeWorkspace();
    const out = collector();

    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "auto",
      prompt: "hi",
      provider: new NoDeltaProvider(),
      out,
      err: collector(),
    });

    expect(code).toBe(0);
    expect(out.text).toBe("from completion\n");
  });

  it("executes approval-gated tools in auto mode", async () => {
    const root = await makeWorkspace();
    const out = collector();
    const err = collector();

    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "auto",
      prompt: "write it",
      provider: new ScriptedProvider([
        writeCall,
        { content: "Done.", toolCalls: [] },
      ]),
      out,
      err,
    });

    expect(code).toBe(0);
    expect(await readFile(path.join(root, "hello.txt"), "utf8")).toBe("hi");
    expect(err.text).toContain("→ write");
    expect(err.text).toContain("✓");
    expect(out.text).toBe("Done.\n");
  });

  it("reviews a shell command in auto mode and denies when the reviewer cannot decide", async () => {
    const root = await realpath(await makeWorkspace());
    const cwd = path.join(root, "nested");
    await mkdir(cwd);
    const requests: ChatRequest[] = [];
    const provider: Provider = {
      async *stream(request) {
        requests.push({ ...request, messages: [...request.messages] });
        yield { type: "done", finishReason: null, message: requests.length === 1 ? {
          content: "", toolCalls: [{ id: "command", name: "run_command",
            arguments: JSON.stringify({ command: "Write-Output 'hello'", description: "Print a marker", cwd: "nested" }) }],
        } : { content: "Done.", toolCalls: [] } };
      },
    };
    const code = await runHeadless({
      config: { ...config, shell: { kind: "powershell", executable: process.execPath } }, root,
      mode: "auto", provider,
      prompt: "Print a marker", instructions: noInstructions, showReasoning: false, out: collector(), err: collector(),
    });

    expect(code).toBe(2);
    // Auto sends the command to the reviewer first; "Done." is not a
    // verdict, so the reviewer denies and the command never runs.
    expect(requests[1]?.tools).toEqual([]);
    expect(requests[1]?.messages[0]).toMatchObject({
      role: "system", content: expect.stringContaining("Review one proposed action"),
    });
    expect(requests[1]?.messages[1]?.content).toContain('"isolation":"none"');
    expect(requests[1]?.messages[1]?.content).toContain('"network":"outbound permitted"');
    expect(requests.at(-1)?.messages).toContainEqual(expect.objectContaining({
      role: "tool", toolCallId: "command", content: expect.stringContaining("automatic reviewer"),
    }));
  });

  it("runs a write allowed by a user rule in ask mode", async () => {
    const root = await makeWorkspace();
    const out = collector();
    const err = collector();

    const code = await runHeadless({
      config: {
        ...config,
        permissions: [{ action: "fs.write", resource: "hello.txt", effect: "allow" }],
      },
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "ask",
      prompt: "write it",
      provider: new ScriptedProvider([
        writeCall,
        { content: "Done.", toolCalls: [] },
      ]),
      out,
      err,
    });

    expect(code).toBe(0);
    expect(await readFile(path.join(root, "hello.txt"), "utf8")).toBe("hi");
    expect(out.text).toBe("Done.\n");
    expect(err.text).not.toContain("⊘");
  });

  it("ignores an allow rule from the project layer", async () => {
    const root = await makeWorkspace();
    const out = collector();
    const err = collector();
    await mkdir(path.join(root, ".cooper"), { recursive: true });
    await writeFile(path.join(root, ".cooper", "permissions.json"), JSON.stringify({
      permissions: [{ action: "fs.write", resource: "hello.txt", effect: "allow" }],
    }));

    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "ask",
      prompt: "write it",
      provider: new ScriptedProvider([
        writeCall,
        { content: "I could not write the file.", toolCalls: [] },
      ]),
      out,
      err,
    });

    expect(code).toBe(2);
    await expect(readFile(path.join(root, "hello.txt"), "utf8")).rejects.toThrow();
    expect(err.text).toContain("may only ask or deny");
  });

  it("runs a write allowed by a command-line rule", async () => {
    const root = await makeWorkspace();
    const out = collector();
    const err = collector();

    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "ask",
      prompt: "write it",
      provider: new ScriptedProvider([
        writeCall,
        { content: "Done.", toolCalls: [] },
      ]),
      out,
      err,
      allow: ["hello.txt"],
    });

    expect(code).toBe(0);
    expect(await readFile(path.join(root, "hello.txt"), "utf8")).toBe("hi");
    expect(err.text).toContain("permission: mode=ask resolver=none rules=1");
    expect(err.text).toContain("allow fs.write hello.txt");
  });

  it("lists command-line exec rules in the startup banner", async () => {
    const root = await makeWorkspace();
    const err = collector();

    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "ask",
      prompt: "hi",
      provider: new ScriptedProvider([{ content: "Hello", toolCalls: [] }]),
      out: collector(),
      err,
      allowExec: ["git status *"],
    });

    expect(code).toBe(0);
    expect(err.text).toContain("allow exec git status *");
  });

  it("denies approval-gated tools in ask mode and keeps going", async () => {
    const root = await makeWorkspace();
    const out = collector();
    const err = collector();

    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "ask",
      prompt: "write it",
      provider: new ScriptedProvider([
        writeCall,
        { content: "I could not write the file.", toolCalls: [] },
      ]),
      out,
      err,
    });

    expect(code).toBe(2);
    expect(err.text).toContain("no interactive approver");
    expect(err.text).toContain("⊘");
    expect(out.text).toBe("I could not write the file.\n");
    await expect(readFile(path.join(root, "hello.txt"), "utf8")).rejects.toThrow();
  });

  it("denies approval-gated tools in plan mode", async () => {
    const root = await makeWorkspace();
    const err = collector();

    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "plan",
      prompt: "write it",
      provider: new ScriptedProvider([
        writeCall,
        { content: "Plan only.", toolCalls: [] },
      ]),
      out: collector(),
      err,
    });

    expect(code).toBe(2);
    expect(err.text).toContain("plan mode");
    expect(err.text).toContain("⊘");
  });

  it("keeps reasoning out of stdout and shows it on stderr when enabled", async () => {
    const root = await makeWorkspace();
    const out = collector();
    const err = collector();

    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: true,
      mode: "auto",
      prompt: "hi",
      provider: new ReasoningProvider(),
      out,
      err,
    });

    expect(code).toBe(0);
    expect(out.text).toBe("answer\n");
    expect(err.text).toContain("⋯ let me think");
  });

  it("stays silent about reasoning by default", async () => {
    const root = await makeWorkspace();
    const out = collector();
    const err = collector();

    await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "auto",
      prompt: "hi",
      provider: new ReasoningProvider(),
      out,
      err,
    });

    expect(out.text).toBe("answer\n");
    expect(err.text).not.toContain("let me think");
  });

  it("persists completed display reasoning to sessions while keeping stdout and stderr clean", async () => {
    const root = await makeWorkspace();
    const out = collector();
    const err = collector();
    const session = SessionWriter.create({ cwd: root, home: root, model: config.model });
    const code = await runHeadless({
      config, root, instructions: noInstructions, showReasoning: false, mode: "ask", prompt: "hi",
      provider: new ReasoningProvider(), out, err, session,
    });
    session.close();
    expect(code).toBe(0);
    expect(out.text).toBe("answer\n");
    expect(err.text).not.toContain("let me think");
    expect(loadSession(session.file).messages.find((m) => m.role === "assistant"))
      .toMatchObject({ role: "assistant", content: "answer", displayReasoning: "let me think\n" });
  });

  it("keeps the system prompt mode-neutral and appends a runtime notice", async () => {
    const root = await makeWorkspace();
    const provider = new CapturingProvider();
    const err = collector();

    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "plan",
      prompt: "plan it",
      provider,
      out: collector(),
      err,
      modeNotice: "Saved session was in auto mode; resumed in ask.",
    });

    expect(code).toBe(0);
    expect(err.text).toContain(
      "mode: Saved session was in auto mode; resumed in ask.",
    );

    const messages = provider.requests[0]?.messages ?? [];
    expect(messages[0]?.role).toBe("system");
    expect(messages[0]?.content).not.toContain("You are in plan mode");

    const noticeIndex = messages.findIndex(
      (message) =>
        message.role === "user" && message.runtime === "permission-mode",
    );
    const userIndex = messages.findIndex(
      (message) => message.role === "user" && message.content === "plan it",
    );
    expect(noticeIndex).toBeGreaterThanOrEqual(0);
    expect(noticeIndex).toBeLessThan(userIndex);
    expect(messages[noticeIndex]?.content).toContain('mode="plan"');
  });

  it("resumes a headless session with legacy tool names in its history", async () => {
    const root = await makeWorkspace();
    const home = await makeWorkspace();
    const writer = createSession({ cwd: root, model: config.model, home });
    const err = collector();
    const legacyCall = { ...writeCall.toolCalls[0]!, name: "write_file" };
    const legacyHistory = [
      { role: "assistant", content: "", toolCalls: [legacyCall] },
      { role: "tool", toolCallId: legacyCall.id, content: "Created hello.txt (2 bytes)" },
    ];

    const first = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "auto",
      prompt: "first",
      provider: new ScriptedProvider([
        { content: "", toolCalls: [legacyCall] },
        { content: "one", toolCalls: [] },
      ]),
      out: collector(),
      err,
      session: writer,
    });

    expect(first).toBe(0);
    expect(err.text).toContain(`session ${writer.id}`);

    const saved = loadSession(writer.file);
    // The mode notice is persisted but hidden from the user-facing transcript.
    expect(saved.messages[0]).toMatchObject({
      role: "user",
      runtime: "permission-mode",
    });
    expect(saved.messages.filter((message) => !isRuntimeNotice(message))).toEqual([
      { role: "user", content: "first" },
      ...legacyHistory,
      { role: "assistant", content: "one" },
    ]);

    const resumedErr = collector();
    const answer = new ScriptedProvider([{ content: "two", toolCalls: [] }]);
    const second = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "auto",
      prompt: "second",
      provider: {
        stream(request) {
          const names = request.tools.map((tool) => tool.name);
          expect(names).toContain("write");
          expect(names).not.toContain("write_file");
          for (const message of legacyHistory) expect(request.messages).toContainEqual(message);
          return answer.stream();
        },
      },
      out: collector(),
      err: resumedErr,
      session: SessionWriter.from(saved),
      resumed: saved,
    });

    expect(second).toBe(0);
    expect(resumedErr.text).toContain(
      `resumed session ${writer.id} (${saved.messages.length} message(s))`,
    );
    const afterSecond = loadSession(writer.file);
    expect(
      afterSecond.messages.filter((message) => !isRuntimeNotice(message)),
    ).toEqual([
      { role: "user", content: "first" },
      ...legacyHistory,
      { role: "assistant", content: "one" },
      { role: "user", content: "second" },
      { role: "assistant", content: "two" },
    ]);
  });

  it("returns 1 and reports provider failures", async () => {
    const root = await makeWorkspace();
    const err = collector();

    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "auto",
      prompt: "hi",
      provider: new FailingProvider(),
      out: collector(),
      err,
    });

    expect(code).toBe(1);
    expect(err.text).toContain("Error: boom");
  });

  it("streams one JSONL record per lifecycle event and ends with the answer", async () => {
    const root = await makeWorkspace();
    const out = collector();
    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "plan",
      prompt: "stream it",
      provider: new CapturingProvider(),
      out,
      err: collector(),
      outputFormat: "stream-json",
    });

    expect(code).toBe(0);
    const records = out.text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; answer?: string; status?: string });
    expect(records[0]?.type).toBe("run.started");
    expect(records.some(({ type }) => type === "request.started")).toBe(true);
    expect(records.some(({ type }) => type === "request.completed")).toBe(true);
    expect(records.at(-1)).toMatchObject({
      type: "run.finished",
      status: "completed",
      answer: "ok",
    });
  });

  it.skipIf(!hasSessionLocks())("uses the session run id as the ledger run id", async () => {
    const root = await makeWorkspace();
    const writer = SessionWriter.create({ cwd: root, home: root, model: config.model, version: 2 });
    try {
      const out = collector();
      const code = await runHeadless({
        config,
        root,
        instructions: noInstructions,
        showReasoning: false,
        mode: "plan",
        prompt: "link ids",
        provider: new CapturingProvider(),
        out,
        err: collector(),
        outputFormat: "json",
        session: writer,
      });
      expect(code).toBe(0);
      const result = JSON.parse(out.text) as { runId: string; sessionId: string };
      expect(result.sessionId).toBe(writer.id);
      expect(loadSession(writer.file).runs[0]?.runId).toBe(result.runId);
    } finally {
      writer.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("still writes a terminal ledger record when the provider fails", async () => {
    const root = await makeWorkspace();
    const out = collector();
    const metricsPath = path.join(root, "failed-metrics.jsonl");
    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "plan",
      prompt: "fail",
      provider: new FailingProvider(),
      out,
      err: collector(),
      outputFormat: "json",
      metricsOut: metricsPath,
    });

    expect(code).toBe(1);
    const result = JSON.parse(out.text) as {
      type: string;
      status: string;
      exitCode: number;
      reason: string;
    };
    expect(result).toMatchObject({
      type: "run.finished",
      status: "failed",
      exitCode: 1,
      reason: "provider-error",
    });
    const ledger = (await readFile(metricsPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; status?: string });
    expect(ledger.at(-1)).toMatchObject({ type: "run.finished", status: "failed" });
  });

  it("emits run.finished on stdout when skill resolution fails before the run starts", async () => {
    for (const format of ["json", "stream-json"] as const) {
      const root = await makeWorkspace();
      const out = collector();
      const provider = new CapturingProvider();
      const metricsPath = path.join(root, `skill-${format}.jsonl`);
      const code = await runHeadless({
        config, root, mode: "plan", prompt: "/skill", provider,
        instructions: noInstructions, showReasoning: false, out, err: collector(),
        outputFormat: format, metricsOut: metricsPath,
      });
      expect(code).toBe(1);
      expect(provider.requests).toHaveLength(0);
      const lines = out.text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.at(-1)).toMatchObject({ type: "run.finished", status: "failed", exitCode: 1, reason: "skill-error", answer: "" });
      expect(lines.length).toBe(format === "json" ? 1 : 2);
      const ledger = (await readFile(metricsPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { type: string });
      expect(ledger.map((row) => row.type)).toEqual(["run.started", "run.finished"]);
    }
  });

  it("emits run.finished on stdout when permission rules are invalid before the run starts", async () => {
    for (const format of ["json", "stream-json"] as const) {
      const root = await makeWorkspace();
      const out = collector();
      const provider = new CapturingProvider();
      const badConfig = {
        ...config,
        permissions: [{ action: "invalid-kind", effect: "allow", resource: "*" } as unknown as Config["permissions"][number]],
      };
      const code = await runHeadless({
        config: badConfig, root, mode: "plan", prompt: "hi", provider,
        instructions: noInstructions, showReasoning: false, out, err: collector(), outputFormat: format,
      });
      expect(code).toBe(1);
      expect(provider.requests).toHaveLength(0);
      const lines = out.text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.at(-1)).toMatchObject({ type: "run.finished", status: "failed", exitCode: 1, reason: "permission-rules", answer: "" });
      expect(lines.length).toBe(format === "json" ? 1 : 2);
    }
  });

  it("emits run.finished on stdout when resume budget validation rejects before the run starts", async () => {
    for (const format of ["json", "stream-json"] as const) {
      const root = await makeWorkspace();
      const out = collector();
      const provider = new CapturingProvider();
      const budgetConfig = {
        ...config,
        context: { window: 1000 },
        modelSelection: { inputLimit: 1000 } as Config["modelSelection"],
      };
      const resumed = {
        header: { id: "test-resume-session" },
        repaired: 0,
        modelSelection: { inputLimit: 2000 },
        messages: [{ role: "user", content: "word ".repeat(5000) }],
      } as unknown as LoadedSession;
      const code = await runHeadless({
        config: budgetConfig, root, mode: "plan", prompt: "continue", provider,
        instructions: noInstructions, showReasoning: false, out, err: collector(), outputFormat: format, resumed,
      });
      expect(code).toBe(1);
      expect(provider.requests).toHaveLength(0);
      const lines = out.text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines.at(-1)).toMatchObject({ type: "run.finished", status: "failed", exitCode: 1, reason: "resume-budget", answer: "" });
      expect(lines.length).toBe(format === "json" ? 1 : 2);
    }
  });

  it("emits run.finished on stdout when --metrics-out cannot be opened", async () => {
    for (const format of ["json", "stream-json"] as const) {
      const root = await makeWorkspace();
      const blocker = path.join(root, "not-a-directory");
      await writeFile(blocker, "file");
      const out = collector();
      const provider = new CapturingProvider();
      const code = await runHeadless({
        config, root, mode: "plan", prompt: "hi", provider,
        instructions: noInstructions, showReasoning: false, out, err: collector(),
        outputFormat: format, metricsOut: path.join(blocker, "ledger.jsonl"),
      });
      expect(code).toBe(1);
      expect(provider.requests).toHaveLength(0);
      const lines = out.text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ type: "run.finished", status: "failed", exitCode: 1, reason: "metrics-out", answer: "" });
    }
  });

  it("writes a machine-readable result and an append-only JSONL ledger", async () => {
    const root = await makeWorkspace();
    const out = collector();
    const err = collector();
    const metricsPath = path.join(root, "metrics.jsonl");
    const provider: Provider = {
      async *stream() {
        yield { type: "text", delta: "answer" };
        yield {
          type: "done",
          message: { content: "answer", toolCalls: [] },
          finishReason: "stop",
          usage: {
            inputTokens: 10,
            cacheReadTokens: 30,
            cacheWriteTokens: 20,
            outputTokens: 5,
            totalTokens: 65,
          },
        };
      },
    };

    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "plan",
      prompt: "measure",
      provider,
      out,
      err,
      outputFormat: "json",
      metricsOut: metricsPath,
      cooperVersion: "test-version",
    });

    expect(code).toBe(0);
    const result = JSON.parse(out.text) as {
      type: string;
      answer: string;
      status: string;
      exitCode: number;
      tokens: { cacheReadTokens: number; promptTokens: number };
      cacheHitRate: number;
      requestDetails: unknown[];
      cooperVersion: string;
    };
    expect(result).toMatchObject({
      type: "run.finished",
      answer: "answer",
      status: "completed",
      exitCode: 0,
      tokens: { cacheReadTokens: 30, promptTokens: 60 },
      cacheHitRate: 0.5,
      cooperVersion: "test-version",
    });
    expect(result.requestDetails).toHaveLength(1);

    const ledger = (await readFile(metricsPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string });
    expect(ledger[0]?.type).toBe("run.started");
    expect(ledger.at(-1)?.type).toBe("run.finished");
    expect(ledger.some(({ type }) => type === "request.completed")).toBe(true);
    expect(err.text).not.toContain("answer");
  });

  it("writes a per-session ledger beside a durable session, without conversation content", async () => {
    const root = await makeWorkspace();
    const home = await makeWorkspace();
    const writer = SessionWriter.create({ cwd: root, home, model: config.model, version: 2 });
    const out = collector();
    const err = collector();
    const provider: Provider = {
      async *stream() {
        yield { type: "text", delta: "the visible answer" };
        yield {
          type: "done",
          message: { content: "the visible answer", toolCalls: [] },
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
    };
    try {
      const code = await runHeadless({
        config,
        root,
        instructions: noInstructions,
        showReasoning: false,
        mode: "plan",
        prompt: "SECRET PROMPT TOKEN",
        provider,
        out,
        err,
        session: writer,
      });
      expect(code).toBe(0);

      const ledgerPath = path.join(
        path.dirname(path.dirname(writer.file)),
        "metrics",
        `${writer.id}.jsonl`,
      );
      const raw = await readFile(ledgerPath, "utf8");
      const ledger = raw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string });
      expect(ledger[0]?.type).toBe("run.started");
      expect(ledger.at(-1)?.type).toBe("run.finished");
      expect(ledger.some(({ type }) => type === "request.completed")).toBe(true);
      // The ledger holds observations only: never prompts or answers.
      expect(raw).not.toContain("SECRET PROMPT TOKEN");
      expect(raw).not.toContain("the visible answer");
    } finally {
      writer.close();
    }
  });

  it("keeps the default ledger byte-identical to an explicit --metrics-out", async () => {
    const root = await makeWorkspace();
    const home = await makeWorkspace();
    const writer = SessionWriter.create({ cwd: root, home, model: config.model, version: 2 });
    const out = collector();
    const err = collector();
    const provider: Provider = {
      async *stream() {
        yield { type: "text", delta: "answer" };
        yield {
          type: "done",
          message: { content: "answer", toolCalls: [] },
          finishReason: "stop",
          usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
        };
      },
    };
    try {
      const explicitPath = path.join(root, "run.jsonl");
      const code = await runHeadless({
        config,
        root,
        instructions: noInstructions,
        showReasoning: false,
        mode: "plan",
        prompt: "measure",
        provider,
        out,
        err,
        session: writer,
        metricsOut: explicitPath,
      });
      expect(code).toBe(0);

      const ledgerPath = path.join(
        path.dirname(path.dirname(writer.file)),
        "metrics",
        `${writer.id}.jsonl`,
      );
      expect(await readFile(ledgerPath, "utf8")).toBe(await readFile(explicitPath, "utf8"));
    } finally {
      writer.close();
    }
  });

  it("writes no ledger for a legacy v1 session", async () => {
    const root = await makeWorkspace();
    const home = await makeWorkspace();
    const writer = SessionWriter.create({ cwd: root, home, model: config.model });
    const provider: Provider = {
      async *stream() {
        yield { type: "text", delta: "answer" };
        yield {
          type: "done",
          message: { content: "answer", toolCalls: [] },
          finishReason: "stop",
        };
      },
    };
    try {
      const code = await runHeadless({
        config,
        root,
        instructions: noInstructions,
        showReasoning: false,
        mode: "plan",
        prompt: "measure",
        provider,
        out: collector(),
        err: collector(),
        session: writer,
      });
      expect(code).toBe(0);

      const ledgerPath = path.join(
        path.dirname(path.dirname(writer.file)),
        "metrics",
        `${writer.id}.jsonl`,
      );
      await expect(readFile(ledgerPath)).rejects.toThrow();
    } finally {
      writer.close();
    }
  });

  it("writes no ledger for --no-session runs", async () => {
    const root = await makeWorkspace();
    const home = await makeWorkspace();
    const writer = SessionWriter.create({ cwd: root, home, model: config.model, version: 2 });
    const ledgerPath = path.join(
      path.dirname(path.dirname(writer.file)),
      "metrics",
      `${writer.id}.jsonl`,
    );
    writer.close();

    const provider: Provider = {
      async *stream() {
        yield { type: "text", delta: "answer" };
        yield {
          type: "done",
          message: { content: "answer", toolCalls: [] },
          finishReason: "stop",
        };
      },
    };
    const code = await runHeadless({
      config,
      root,
      instructions: noInstructions,
      showReasoning: false,
      mode: "plan",
      prompt: "measure",
      provider,
      out: collector(),
      err: collector(),
      session: null,
    });
    expect(code).toBe(0);
    await expect(readFile(ledgerPath)).rejects.toThrow();
  });
});
