import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  runAgent,
  type AgentEvent,
  type ApprovalRequest,
} from "../src/agent.js";
import type {
  ChatRequest,
  Provider,
  ProviderEvent,
} from "../src/provider/types.js";
import { editFileTool, readFileTool, writeFileTool } from "../src/tools/fs.js";
import { createRunCommandTool, runCommandTool } from "../src/tools/shell.js";
import type { Tool } from "../src/tools/tool.js";
import type { Message } from "../src/types.js";


const echoSchema = z.object({ text: z.string() });

const echoTool: Tool<typeof echoSchema> = {
  name: "echo",
  description: "Echoes the given text.",
  inputSchema: echoSchema,
  capabilities: ["read"],
  async execute(input) {
    return { content: `echo: ${input.text}` };
  },
};

class ScriptedProvider implements Provider {
  private calls = 0;

  async *stream(_request: ChatRequest): AsyncIterable<ProviderEvent> {
    this.calls += 1;

    if (this.calls === 1) {
      yield {
        type: "done",
        message: {
          content: "",
          toolCalls: [{ id: "call_1", name: "echo", arguments: '{"text":"hi"}' }],
        },
        finishReason: "tool_calls",
      };
      return;
    }

    yield { type: "text", delta: "All done." };
    yield {
      type: "done",
      message: { content: "All done.", toolCalls: [] },
      finishReason: "stop",
    };
  }
}

describe("runAgent", () => {
  it.skipIf(process.platform !== "linux")(
    "runs Linux Ask shell commands on the host only after approval", async () => {
      const command = createRunCommandTool({ kind: "bash", executable: "/bin/bash" });
      const provider: Provider = {
        async *stream(request) {
          const finished = request.messages.some(({ role }) => role === "tool");
          yield { type: "done", finishReason: "stop", message: { content: "", toolCalls: finished ? [] : [{
            id: "shell-test", name: "shell", arguments: JSON.stringify({ command: "echo cooper-host-shell", description: "Print a fixture" }),
          }] } };
        },
      };
      const approve = vi.fn(() => "allow" as const);
      const messages: Message[] = [{ role: "user", content: "Print a fixture" }];
      for await (const _event of runAgent({
        provider, model: "test-model", tools: [command], messages, approve,
        context: { root: process.cwd() },
        mode: "ask",
      })) { /* Drain the tool request. */ }
      expect(approve).toHaveBeenCalledTimes(1);
      expect(messages.find(({ role }) => role === "tool")?.content).toContain("cooper-host-shell");
    },
  );
  it.skipIf(process.platform === "win32")(
    "does not start a POSIX shell command when the approver denies", async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "cooper-agent-shell-"));
      try {
        const command = createRunCommandTool({ kind: "sh", executable: "/bin/sh" });
        const provider: Provider = {
          async *stream(request) {
            const finished = request.messages.some(({ role }) => role === "tool");
            yield { type: "done", finishReason: "stop", message: { content: "", toolCalls: finished ? [] : [{
              id: "denied-shell", name: "shell",
              arguments: JSON.stringify({ command: "printf denied > denied.txt", description: "Write a marker." }),
            }] } };
          },
        };
        const approve = vi.fn(() => "deny" as const);
        const messages: Message[] = [{ role: "user", content: "Write a marker" }];
        for await (const _event of runAgent({
          provider, model: "test-model", tools: [command], messages, approve,
          context: { root },
          mode: "ask",
        })) { /* Drain the denied tool request. */ }
        expect(approve).toHaveBeenCalledTimes(1);
        await expect(fs.access(path.join(root, "denied.txt"))).rejects.toThrow();
        expect(messages.find(({ role }) => role === "tool")?.content).toContain("Permission denied");
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );
  it.skipIf(process.platform !== "win32").each(["allow", "deny"] as const)(
    "runs Windows Ask commands on the host only after approval: %s", async (outcome) => {
      const command = createRunCommandTool({ kind: "cmd", executable: `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\cmd.exe` });
      const provider: Provider = {
        async *stream(request) {
          const finished = request.messages.some(({ role }) => role === "tool");
          yield { type: "done", finishReason: "stop", message: { content: "", toolCalls: finished ? [] : [{
            id: "host-shell", name: "shell", arguments: JSON.stringify({ command: "echo cooper-host-shell", description: "Print a marker" }),
          }] } };
        },
      };
      const approve = vi.fn(() => outcome);
      const messages: Message[] = [{ role: "user", content: "Print a marker" }];
      for await (const _event of runAgent({
        provider, model: "test-model", tools: [command], messages, approve,
        context: { root: process.cwd() },
        mode: "ask",
      })) { /* Drain the tool request. */ }
      expect(approve).toHaveBeenCalledTimes(1);
      const result = messages.find(({ role }) => role === "tool")?.content;
      expect(result).toBeDefined();
      if (outcome === "allow") expect(result).toContain("cooper-host-shell");
      else expect(result).not.toContain("cooper-host-shell");
    });
  it("does not record an assistant message when the provider never completes", async () => {
    const messages: Message[] = [{ role: "user", content: "go" }];
    const provider: Provider = {
      async *stream() {
        yield { type: "text", delta: "partial answer" };
      },
    };

    async function run() {
      for await (const _event of runAgent({
        provider, model: "test-model", tools: [], messages,
        context: { root: process.cwd() }, mode: "ask",
      })) {
        // Drain the stream to observe whether the partial answer is committed.
      }
    }

    await expect(run()).rejects.toThrow("Provider stream ended before completion");
    expect(messages).toEqual([{ role: "user", content: "go" }]);
  });

  it("closes a tool-call group interrupted between parallel calls", async () => {
    const controller = new AbortController();
    const twoCalls = z.object({ text: z.string() });
    const aborting: Tool<typeof twoCalls> = {
      name: "echo",
      description: "Aborts the run while answering.",
      inputSchema: twoCalls,
      capabilities: ["read"],
      async execute(input) {
        controller.abort();
        return { content: `echo: ${input.text}`, isError: true };
      },
    };
    const provider: Provider = {
      async *stream() {
        yield {
          type: "done",
          finishReason: "tool_calls",
          message: {
            content: "",
            toolCalls: [
              { id: "call_a", name: "echo", arguments: '{"text":"one"}' },
              { id: "call_b", name: "echo", arguments: '{"text":"two"}' },
            ],
          },
        };
      },
    };
    const messages: Message[] = [{ role: "user", content: "go" }];
    const events: AgentEvent[] = [];

    async function run() {
      for await (const event of runAgent({
        provider, model: "test-model", tools: [aborting], messages,
        context: { root: process.cwd() }, mode: "ask", signal: controller.signal,
      })) {
        events.push(event);
      }
    }

    await expect(run()).rejects.toThrow();
    // Every call of the assistant message has a result, so the history stays
    // replayable on the next turn instead of failing the provider request.
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "tool"]);
    const assistant = messages[1];
    expect(assistant?.role === "assistant" ? assistant.toolCalls?.map(({ id }) => id) : []).toEqual(["call_a", "call_b"]);
    const results = messages.slice(2);
    expect(results.map((message) => message.role === "tool" ? message.toolCallId : "")).toEqual(["call_a", "call_b"]);
    expect(results[1]?.role === "tool" ? results[1].isError : false).toBe(true);
    const ends = events.filter((event) => event.type === "tool-end");
    expect(ends.map((event) => event.type === "tool-end" ? event.call.id : "")).toEqual(["call_a", "call_b"]);
  });

  it("closes the tool group when the run fails before a call starts", async () => {
    const provider: Provider = {
      async *stream() {
        yield {
          type: "done",
          finishReason: "tool_calls",
          message: {
            content: "",
            toolCalls: [
              { id: "call_a", name: "echo", arguments: '{"text":"one"}' },
              { id: "call_b", name: "echo", arguments: '{"text":"two"}' },
            ],
          },
        };
      },
    };
    const messages: Message[] = [{ role: "user", content: "go" }];
    const events: AgentEvent[] = [];

    async function run() {
      for await (const event of runAgent({
        provider, model: "test-model", tools: [echoTool], messages,
        context: { root: process.cwd() }, mode: "ask",
        beforeTool: () => {
          throw new Error("Dispatch unavailable");
        },
      })) {
        events.push(event);
      }
    }

    await expect(run()).rejects.toThrow("Dispatch unavailable");
    const results = messages.slice(2);
    expect(results.map((message) => message.role === "tool" ? message.toolCallId : ""))
      .toEqual(["call_a", "call_b"]);
    expect(results[0]?.role === "tool" ? results[0].content : "").toContain("run failed");
    // A failed run records no tool result: recovery review stays with the session layer.
    expect(events.filter((event) => event.type === "tool-end")).toEqual([]);
  });

  it("executes tool calls and feeds results back to the model", async () => {
    const messages: Message[] = [
      { role: "system", content: "test" },
      { role: "user", content: "say hi" },
    ];
    const events: AgentEvent[] = [];
    let approvalCalls = 0;

    for await (const event of runAgent({
      provider: new ScriptedProvider(),
      model: "test-model",
      tools: [echoTool],
      messages,
      context: { root: process.cwd() },
      mode: "ask",
      approve: () => {
        approvalCalls += 1;
        return "allow";
      },
    })) {
      events.push(event);
    }

    // Read-only tools must never ask for approval.
    expect(approvalCalls).toBe(0);

    const toolEnd = events.find((event) => event.type === "tool-end");
    expect(toolEnd).toBeDefined();
    expect(
      toolEnd?.type === "tool-end" ? toolEnd.result.content : "",
    ).toBe("echo: hi");
    expect(toolEnd?.type === "tool-end" ? toolEnd.isError : true).toBe(false);

    expect(
      events.some(
        (event) => event.type === "assistant-done" && event.content === "All done.",
      ),
    ).toBe(true);

    expect(messages).toHaveLength(5);
    expect(messages[2]).toMatchObject({ role: "assistant" });
    expect(messages[3]).toMatchObject({
      role: "tool",
      toolCallId: "call_1",
      content: "echo: hi",
    });
    expect(messages[4]).toMatchObject({ role: "assistant", content: "All done." });
  });

  it("advertises short names and applies canonical permissions to legacy calls", async () => {
    const previous = { id: "prior_read", name: "read_file", arguments: '{"path":"package.json"}' };
    const calls = [
      { id: "r", name: "read_file", arguments: '{"path":"package.json","limit":1}' },
      { id: "e", name: "edit_file", arguments: '{"path":"package.json","old_string":"a","new_string":"b"}' },
      { id: "w", name: "write_file", arguments: '{"path":"unused.txt","content":"blocked"}' },
      { id: "s", name: "run_command", arguments: '{"command":"echo unused","description":"Check shell output."}' },
    ];
    const messages: Message[] = [
      { role: "user", content: "Inspect the workspace" },
      { role: "assistant", content: "", toolCalls: [previous] },
      { role: "tool", toolCallId: previous.id, content: "Earlier file contents." },
      { role: "user", content: "Continue" },
    ];
    let requests = 0;
    const provider: Provider = {
      async *stream(request) {
        expect(request.tools.map((tool) => tool.name)).toEqual(["read", "edit", "write", "shell"]);
        expect(request.messages[1]).toMatchObject({ toolCalls: [previous] });
        requests += 1;
        yield {
          type: "done",
          message: { content: "", toolCalls: requests === 1 ? calls : [] },
          finishReason: requests === 1 ? "tool_calls" : "stop",
        };
      },
    };
    const outcomes: Array<{ name: string; denied: boolean; isError: boolean }> = [];
    for await (const event of runAgent({
      provider,
      model: "test-model",
      tools: [readFileTool, editFileTool, writeFileTool, runCommandTool],
      messages,
      context: { root: process.cwd() },
      mode: "plan",
      approve: () => { throw new Error("Plan mode must not prompt"); },
    })) {
      if (event.type === "tool-end") {
        outcomes.push({ name: event.call.name, denied: event.denied, isError: event.isError });
      }
    }

    expect(outcomes).toEqual([
      { name: "read", denied: false, isError: false },
      { name: "edit", denied: true, isError: true },
      { name: "write", denied: true, isError: true },
      { name: "shell", denied: true, isError: true },
    ]);
    expect(messages[4]).toMatchObject({ toolCalls: calls });
  });

  it("carries protocol continuation into history and events", async () => {
    const continuation = {
      protocol: "anthropic-messages" as const,
      endpoint: "endpoint",
      model: "test-model",
      scope: "prefix" as const,
      messageAnchor: "message-anchor",
      historyAnchor: "history-anchor",
      payload: {
        content: [
          { type: "thinking", thinking: "plan", signature: "sig-1" },
        ],
      },
    };
    const provider: Provider = {
      async *stream() {
        yield {
          type: "done",
          message: { content: "answer", toolCalls: [], continuation },
          finishReason: "end_turn",
        };
      },
    };
    const messages: Message[] = [{ role: "user", content: "go" }];
    const events: AgentEvent[] = [];

    for await (const event of runAgent({
      provider,
      model: "test-model",
      tools: [],
      messages,
      context: { root: process.cwd() },
      mode: "ask",
      contextBudget: false,
    })) {
      events.push(event);
    }

    expect(messages[1]).toEqual({
      role: "assistant",
      content: "answer",
      continuation,
    });
    const done = events.find((event) => event.type === "assistant-done");
    expect(
      done?.type === "assistant-done" ? done.continuation : null,
    ).toEqual(continuation);
  });
});

describe("read_file", () => {
  it("rejects paths outside the workspace root", async () => {
    await expect(
      readFileTool.execute({ path: "../outside.txt" }, { root: process.cwd() }),
    ).rejects.toThrow(/outside the workspace/);
  });

  it("returns numbered lines for a real file", async () => {
    const result = await readFileTool.execute(
      { path: "package.json", limit: 3 },
      { root: process.cwd() },
    );
    expect(result.content).toMatch(/^\s*1 \| \{/);
  });
});

const dangerSchema = z.object({ value: z.string() });

function makeDangerTool(onExecute: () => void): Tool<typeof dangerSchema> {
  return {
    name: "danger",
    description: "Dangerous tool.",
    inputSchema: dangerSchema,
    capabilities: ["write"],
    actionOf: () => ({ kind: "fs.write", path: "a.txt" }),
    summarize(input) {
      return `danger ${input.value}`;
    },
    preview(input) {
      return { kind: "diff", path: "a.txt", before: "", after: input.value };
    },
    async execute() {
      onExecute();
      return { content: "done" };
    },
  };
}

class ApprovalProvider implements Provider {
  private calls = 0;

  async *stream(_request: ChatRequest): AsyncIterable<ProviderEvent> {
    this.calls += 1;

    if (this.calls === 1) {
      yield {
        type: "done",
        message: {
          content: "",
          toolCalls: [
            { id: "call_d", name: "danger", arguments: '{"value":"x"}' },
          ],
        },
        finishReason: "tool_calls",
      };
      return;
    }

    yield {
      type: "done",
      message: { content: "Understood.", toolCalls: [] },
      finishReason: "stop",
    };
  }
}

/** Calls the same gated tool twice before answering. */
class TwoCallProvider implements Provider {
  private calls = 0;

  async *stream(_request: ChatRequest): AsyncIterable<ProviderEvent> {
    this.calls += 1;
    if (this.calls <= 2) {
      yield {
        type: "done",
        message: {
          content: "",
          toolCalls: [
            {
              id: `call_${this.calls}`,
              name: "danger",
              arguments: '{"value":"x"}',
            },
          ],
        },
        finishReason: "tool_calls",
      };
      return;
    }

    yield {
      type: "done",
      message: { content: "Finished.", toolCalls: [] },
      finishReason: "stop",
    };
  }
}

class ContextLimitProvider implements Provider {
  mainCalls = 0;

  async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
    const system = request.messages[0];
    const isSummary =
      system?.role === "system" &&
      system.content.includes("compress the transcript");

    if (isSummary) {
      const summary = "- goal: finish the test\n- state: mid-way";
      yield { type: "text", delta: summary };
      yield {
        type: "done",
        message: { content: summary, toolCalls: [] },
        finishReason: "stop",
      };
      return;
    }

    this.mainCalls += 1;
    if (this.mainCalls === 1) {
      throw new Error("This model's maximum context length is 8000 tokens.");
    }

    yield { type: "text", delta: "Recovered." };
    yield {
      type: "done",
      message: { content: "Recovered.", toolCalls: [] },
      finishReason: "stop",
    };
  }
}

class ReasoningProvider implements Provider {
  readonly requests: ChatRequest[] = [];

  async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    yield { type: "reasoning", delta: "secret reasoning" };
    yield { type: "text", delta: "done" };
    yield {
      type: "done",
      message: { content: "done", toolCalls: [] },
      finishReason: "stop",
      usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 42 },
    };
  }
}

describe("reasoning", () => {
  it("streams reasoning and attaches completed displayReasoning without putting it in content", async () => {
    const messages: Message[] = [{ role: "user", content: "go" }];
    const provider = new ReasoningProvider();
    const events: AgentEvent[] = [];

    for await (const event of runAgent({
      provider,
      model: "test-model",
      tools: [],
      messages,
      context: { root: process.cwd() },
      mode: "ask",
      contextBudget: false,
    })) {
      events.push(event);
    }

    const reasoning = events.filter(
      (event) => event.type === "reasoning-delta",
    );
    expect(reasoning).toHaveLength(1);

    // Display reasoning must not become conversation content. Protocol
    // continuation is carried separately; this provider emits none.
    expect(
      messages.every((message) => !message.content.includes("secret")),
    ).toBe(true);
    expect(messages.at(-1)).toMatchObject({
      role: "assistant",
      content: "done",
      displayReasoning: "secret reasoning",
    });

    const done = events.find((event) => event.type === "assistant-done");
    expect(done?.type === "assistant-done" ? done.usage?.reasoningTokens : 0).toBe(42);
    expect(done?.type === "assistant-done" ? done.displayReasoning : undefined).toBe("secret reasoning");
  });
});

describe("context budget", () => {
  it("compacts and retries when the real window is smaller than assumed", async () => {
    const messages: Message[] = [
      { role: "system", content: "You are a test agent." },
      { role: "user", content: "goal" },
    ];
    for (let index = 0; index < 30; index += 1) {
      messages.push({ role: "user", content: "u".repeat(1000) });
      messages.push({ role: "assistant", content: "a".repeat(1000) });
    }
    const originalLength = messages.length;
    const provider = new ContextLimitProvider();
    const events: AgentEvent[] = [];

    for await (const event of runAgent({
      provider,
      model: "test-model",
      tools: [],
      messages,
      context: { root: process.cwd() },
      mode: "ask",
    })) {
      events.push(event);
    }

    expect(provider.mainCalls).toBe(2);
    expect(
      events.some(
        (event) =>
          event.type === "assistant-done" && event.content === "Recovered.",
      ),
    ).toBe(true);
    expect(events.some((event) => event.type === "context-compacted")).toBe(true);
    expect(messages.length).toBeLessThan(originalLength);
    expect(messages[1]?.content).toContain("Earlier conversation summary");
  });

  it("can be turned off per run", async () => {
    const messages: Message[] = [
      { role: "user", content: "u".repeat(20_000) },
    ];
    const events: AgentEvent[] = [];
    const answer: Provider = {
      async *stream() {
        yield { type: "text", delta: "ok" };
        yield {
          type: "done",
          message: { content: "ok", toolCalls: [] },
          finishReason: "stop",
        };
      },
    };

    for await (const event of runAgent({
      provider: answer,
      model: "test-model",
      tools: [],
      messages,
      context: { root: process.cwd() },
      mode: "ask",
      contextBudget: false,
    })) {
      events.push(event);
    }

    expect(events.some((event) => event.type === "context-compacted")).toBe(
      false,
    );
  });
});

describe("tool approval", () => {
  it("asks before running approval-gated tools and blocks denials", async () => {
    let executed = false;
    const messages: Message[] = [{ role: "user", content: "go" }];
    const approvals: ApprovalRequest[] = [];
    const events: AgentEvent[] = [];
    const mode = "ask" as const;

    for await (const event of runAgent({
      provider: new ApprovalProvider(),
      model: "test-model",
      tools: [
        makeDangerTool(() => {
          executed = true;
        }),
      ],
      messages,
      context: { root: process.cwd() },
      mode,
      approve: (request) => {
        approvals.push(request);
        return "deny";
      },
    })) {
      events.push(event);
    }

    expect(executed).toBe(false);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.toolName).toBe("danger");
    expect(approvals[0]?.summary).toBe("danger x");
    expect(approvals[0]?.preview).toEqual({
      kind: "diff",
      path: "a.txt",
      before: "",
      after: "x",
    });

    const end = events.find((event) => event.type === "tool-end");
    expect(end?.type === "tool-end" ? end.denied : false).toBe(true);
    expect(end?.type === "tool-end" ? end.result.isError : false).toBe(true);

    expect(messages).toHaveLength(4);
    expect(messages[2]?.content).toMatch(/Permission denied/);
    expect(messages[3]).toMatchObject({
      role: "assistant",
      content: "Understood.",
    });
  });

  it("runs the tool when approved", async () => {
    let executed = false;
    const messages: Message[] = [{ role: "user", content: "go" }];
    const events: AgentEvent[] = [];
    const mode = "ask" as const;

    for await (const event of runAgent({
      provider: new ApprovalProvider(),
      model: "test-model",
      tools: [
        makeDangerTool(() => {
          executed = true;
        }),
      ],
      messages,
      context: { root: process.cwd() },
      mode,
      approve: () => "allow",
    })) {
      events.push(event);
    }

    expect(executed).toBe(true);
    const end = events.find((event) => event.type === "tool-end");
    expect(end?.type === "tool-end" ? end.denied : true).toBe(false);
    expect(end?.type === "tool-end" ? end.result.content : "").toBe("done");
  });

  it("fails closed when the surface has no approver", async () => {
    let executed = false;
    const messages: Message[] = [{ role: "user", content: "go" }];
    const events: AgentEvent[] = [];
    const mode = "ask" as const;

    for await (const event of runAgent({
      provider: new ApprovalProvider(),
      model: "test-model",
      tools: [
        makeDangerTool(() => {
          executed = true;
        }),
      ],
      messages,
      context: { root: process.cwd() },
      mode,
    })) {
      events.push(event);
    }

    expect(executed).toBe(false);
    const end = events.find((event) => event.type === "tool-end");
    expect(end?.type === "tool-end" ? end.denied : false).toBe(true);
    expect(messages[2]?.content).toMatch(/no interactive approver/);
  });

  it("plan mode denies without consulting the approver", async () => {
    let executed = false;
    let approvals = 0;
    const messages: Message[] = [{ role: "user", content: "go" }];
    const events: AgentEvent[] = [];
    const mode = "plan" as const;

    for await (const event of runAgent({
      provider: new ApprovalProvider(),
      model: "test-model",
      tools: [
        makeDangerTool(() => {
          executed = true;
        }),
      ],
      messages,
      context: { root: process.cwd() },
      mode,
      approve: () => {
        approvals += 1;
        return "allow";
      },
    })) {
      events.push(event);
    }

    expect(approvals).toBe(0);
    expect(executed).toBe(false);
    const end = events.find((event) => event.type === "tool-end");
    expect(end?.type === "tool-end" ? end.denied : false).toBe(true);
    expect(messages[2]?.content).toMatch(/does not allow the action/);
  });

  it("denies a tool that cannot describe its action", async () => {
    let executed = 0;
    let approvals = 0;
    const messages: Message[] = [{ role: "user", content: "go" }];
    const events: AgentEvent[] = [];

    for await (const event of runAgent({
      provider: new TwoCallProvider(),
      model: "test-model",
      tools: [{
        name: "danger",
        description: "Dangerous tool without an action.",
        inputSchema: dangerSchema,
        capabilities: ["execute"],
        async execute() {
          executed += 1;
          return { content: "ran" };
        },
      }],
      messages,
      context: { root: process.cwd() },
      mode: "ask",
      approve: () => {
        approvals += 1;
        return "allow";
      },
    })) {
      events.push(event);
    }

    expect(executed).toBe(0);
    expect(approvals).toBe(0);
    const ends = events.filter((event) => event.type === "tool-end");
    expect(ends).toHaveLength(2);
    for (const end of ends) {
      if (end.type !== "tool-end") continue;
      expect(end.denied).toBe(true);
      expect(end.result.content).toMatch(/does not describe its permission action/);
    }
  });

  it("retries a transient failure after reasoning deltas when no answer text was emitted", async () => {
    let calls = 0;
    const provider: Provider = {
      async *stream() {
        calls += 1;
        yield { type: "reasoning", delta: calls === 1 ? "Failed attempt thought." : "Final attempt thought." };
        if (calls === 1) {
          throw Object.assign(new Error("503 Service Unavailable"), { status: 503 });
        }
        yield { type: "text", delta: "Recovered answer" };
        yield {
          type: "done",
          message: { content: "Recovered answer", toolCalls: [] },
          finishReason: "stop",
        };
      },
    };
    const events: AgentEvent[] = [];
    for await (const event of runAgent({
      provider,
      model: "test-model",
      tools: [],
      messages: [{ role: "user", content: "hi" }],
      context: { root: process.cwd() },
      mode: "ask",
      contextBudget: false,
    })) {
      events.push(event);
    }

    expect(calls).toBe(2);
    expect(events.filter((event) => event.type === "retry-wait")).toHaveLength(1);
    expect(events.filter((event) => event.type === "text-delta")).toHaveLength(1);
    const done = events.find((event) => event.type === "assistant-done");
    expect(done?.type === "assistant-done" ? done.content : undefined).toBe("Recovered answer");
    expect(done?.type === "assistant-done" ? done.displayReasoning : undefined).toBe("Final attempt thought.");
  }, 15_000);

  it("honors retryAfterReasoning: false for surfaces that cannot reset live reasoning", async () => {
    let calls = 0;
    const provider: Provider = {
      async *stream() {
        calls += 1;
        yield { type: "reasoning", delta: "Inspecting..." };
        throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
      },
    };
    await expect(async () => {
      for await (const _event of runAgent({
        provider,
        model: "test-model",
        tools: [],
        messages: [{ role: "user", content: "hi" }],
        context: { root: process.cwd() },
        mode: "ask",
        contextBudget: false,
        retryAfterReasoning: false,
      })) { /* drain */ }
    }).rejects.toThrow("ECONNRESET");
    expect(calls).toBe(1);
  });

  it("does not retry once visible answer text has been emitted", async () => {
    let calls = 0;
    const provider: Provider = {
      async *stream() {
        calls += 1;
        yield { type: "reasoning", delta: "thinking" };
        yield { type: "text", delta: "Partial answer" };
        throw Object.assign(new Error("503 Service Unavailable"), { status: 503 });
      },
    };
    const events: AgentEvent[] = [];
    let caught: unknown;
    try {
      for await (const event of runAgent({
        provider,
        model: "test-model",
        tools: [],
        messages: [{ role: "user", content: "hi" }],
        context: { root: process.cwd() },
        mode: "ask",
        contextBudget: false,
      })) {
        events.push(event);
      }
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("503");
    expect(calls).toBe(1);
    expect(events.some((event) => event.type === "retry-wait")).toBe(false);
  });

  it("compacts and retries a context-length rejection that follows reasoning deltas", async () => {
    let calls = 0;
    const provider: Provider = {
      async *stream(request) {
        if (request.messages[0]?.role === "system") {
          yield { type: "done", message: { content: "Summary notes", toolCalls: [] }, finishReason: "stop" };
          return;
        }
        calls += 1;
        if (calls === 1) {
          yield { type: "reasoning", delta: "planning" };
          throw new Error("maximum context length exceeded");
        }
        yield { type: "done", message: { content: "Fits now", toolCalls: [] }, finishReason: "stop" };
      },
    };
    const messages: Message[] = [{ role: "user", content: "Read several files" }];
    for (let index = 0; index < 6; index += 1) {
      const id = `c${index}`;
      messages.push({
        role: "assistant",
        content: "",
        toolCalls: [{ id, name: "read", arguments: '{"path":"a.txt"}' }],
      });
      messages.push({ role: "tool", toolCallId: id, content: "x".repeat(4_000) });
    }

    const events: AgentEvent[] = [];
    for await (const event of runAgent({
      provider,
      model: "test-model",
      tools: [],
      messages,
      context: { root: process.cwd() },
      mode: "ask",
      contextBudget: { window: 64_000 },
    })) {
      events.push(event);
    }

    expect(calls).toBe(2);
    expect(events.some((event) => event.type === "context-compacted")).toBe(true);
    const done = events.find((event) => event.type === "assistant-done");
    expect(done?.type === "assistant-done" ? done.content : undefined).toBe("Fits now");
  }, 15_000);
});
