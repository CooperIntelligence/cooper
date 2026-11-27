import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runAgent, type AgentEvent, type ApprovalRequest } from "../src/agent.js";
import { SessionGrants } from "../src/permission/grants.js";
import type { Rule } from "../src/permission/rules.js";
import type { AskResolver } from "../src/permission/ask.js";
import { PermissionPolicy, type ApprovalOutcome, type PermissionPreset } from "../src/permissions.js";
import type { ChatRequest, Provider } from "../src/provider/types.js";
import { readFileTool, writeFileTool } from "../src/tools/fs.js";
import type { Tool } from "../src/tools/tool.js";
import type { Message, ToolCall } from "../src/types.js";

let base = "";
let root = "";

beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "cooper-agent-actions-"));
  root = path.join(base, "ws");
  await fs.mkdir(path.join(root, ".git"), { recursive: true });
  await fs.writeFile(path.join(root, ".git", "config"), "original");
  await fs.writeFile(path.join(root, ".env"), "SECRET=1");
  await fs.writeFile(path.join(base, "outside.txt"), "outside");
});

afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true }).catch(() => undefined);
});

function providerFor(call: ToolCall): Provider {
  let turn = 0;
  return {
    async *stream(request: ChatRequest) {
      void request;
      turn += 1;
      yield {
        type: "done",
        finishReason: "stop",
        message: turn === 1
          ? { content: "", toolCalls: [call] }
          : { content: "done", toolCalls: [] },
      };
    },
  };
}

const call = (name: string, args: unknown): ToolCall => ({
  id: "call-1",
  name,
  arguments: JSON.stringify(args),
});

async function run(
  tool: Tool,
  input: unknown,
  preset: PermissionPreset,
  approve?: (request: ApprovalRequest) => ApprovalOutcome,
  rules?: readonly Rule[],
  grants?: SessionGrants,
  resolveAsk?: AskResolver,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const messages: Message[] = [{ role: "user", content: "go" }];
  for await (const event of runAgent({
    provider: providerFor(call(tool.name, input)),
    model: "test-model",
    tools: [tool],
    messages,
    context: { root },
    permissions: new PermissionPolicy({ preset, interactive: true }),
    ...(approve === undefined ? {} : { approve }),
    ...(rules === undefined ? {} : { rules }),
    ...(grants === undefined ? {} : { grants }),
    ...(resolveAsk === undefined ? {} : { resolveAsk }),
  })) {
    events.push(event);
  }
  return events;
}

const toolEnd = (events: AgentEvent[]) => {
  const event = events.find((entry) => entry.type === "tool-end");
  if (event?.type !== "tool-end") throw new Error("no tool-end event");
  return event;
};

describe("file actions through decide()", () => {
  it("writes without approval in auto (acceptEdits)", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const events = await run(writeFileTool, { path: "ok.txt", content: "hello" }, "auto", approve);
    expect(approve).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(root, "ok.txt"), "utf8")).toBe("hello");
    expect(toolEnd(events).denied).toBe(false);
  });

  it("asks before a write in ask mode when no grants are available", async () => {
    const approve = vi.fn((request: ApprovalRequest): ApprovalOutcome => {
      expect(request.allowSessionGrant).toBe(false);
      return "allow";
    });
    await run(writeFileTool, { path: "asked.txt", content: "yes" }, "ask", approve);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(path.join(root, "asked.txt"), "utf8")).toBe("yes");
  });

  it("reuses an allow-session grant for the same action", async () => {
    const grants = new SessionGrants();
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow-session");
    const messages: Message[] = [{ role: "user", content: "go" }];
    const calls: ToolCall[] = [
      { id: "call-1", name: "write", arguments: JSON.stringify({ path: "session-grant.txt", content: "first" }) },
      { id: "call-2", name: "write", arguments: JSON.stringify({ path: "session-grant.txt", content: "second" }) },
    ];
    let first = true;
    const provider: Provider = {
      async *stream() {
        const toolCalls = first ? calls : [];
        first = false;
        yield {
          type: "done",
          finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
          message: { content: toolCalls.length > 0 ? "" : "done", toolCalls },
        };
      },
    };
    const events: AgentEvent[] = [];
    for await (const event of runAgent({
      provider,
      model: "test-model",
      tools: [writeFileTool],
      messages,
      context: { root },
      permissions: new PermissionPolicy({ preset: "ask", interactive: true }),
      grants,
      approve,
    })) {
      events.push(event);
    }

    expect(approve).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.type === "tool-end")).toHaveLength(2);
    expect(await fs.readFile(path.join(root, "session-grant.txt"), "utf8")).toBe("second");
    expect(grants.list()).toEqual(["fs.write:session-grant.txt"]);
  });

  it("does not reuse a grant for a different action", async () => {
    const grants = new SessionGrants();
    grants.grant({
      kind: "fs.write",
      path: "granted.txt",
      containment: { verdict: "inside", canonical: path.join(root, "granted.txt"), root },
    });
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "deny");
    const events = await run(writeFileTool, { path: "other.txt", content: "no" }, "ask", approve, undefined, grants);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(toolEnd(events).denied).toBe(true);
  });

  it("does not write when the approver denies", async () => {
    const events = await run(writeFileTool, { path: "denied.txt", content: "no" }, "ask", () => "deny");
    await expect(fs.readFile(path.join(root, "denied.txt"), "utf8")).rejects.toThrow();
    expect(toolEnd(events).denied).toBe(true);
  });

  it("denies writes in plan without asking", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const events = await run(writeFileTool, { path: "plan.txt", content: "no" }, "plan", approve);
    expect(approve).not.toHaveBeenCalled();
    await expect(fs.readFile(path.join(root, "plan.txt"), "utf8")).rejects.toThrow();
    expect(toolEnd(events).denied).toBe(true);
  });

  it("denies a write into .git through the floor", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const events = await run(writeFileTool, { path: ".git/config", content: "hacked" }, "auto", approve);
    expect(approve).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(root, ".git", "config"), "utf8")).toBe("original");
    expect(toolEnd(events).denied).toBe(true);
  });

  it("denies a write outside the workspace", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const outside = path.join("..", "outside.txt");
    const events = await run(writeFileTool, { path: outside, content: "hacked" }, "auto", approve);
    expect(approve).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(base, "outside.txt"), "utf8")).toBe("outside");
    expect(toolEnd(events).denied).toBe(true);
  });

  it("asks before reading .env", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const events = await run(readFileTool, { path: ".env" }, "ask", approve);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(toolEnd(events).result.content).toContain("SECRET");
  });

  it("denies an ask decision when no approver exists", async () => {
    const events = await run(writeFileTool, { path: "no-approver.txt", content: "x" }, "ask");
    await expect(fs.readFile(path.join(root, "no-approver.txt"), "utf8")).rejects.toThrow();
    expect(toolEnd(events).denied).toBe(true);
  });

  it("denies allow-session when the surface holds no grants", async () => {
    const events = await run(writeFileTool, { path: "granted.txt", content: "no" }, "ask", () => "allow-session");
    await expect(fs.readFile(path.join(root, "granted.txt"), "utf8")).rejects.toThrow();
    expect(toolEnd(events).denied).toBe(true);
  });
});

const emptyInput = z.object({});

const skillReader: Tool = {
  name: "skill_reader",
  description: "Reads a skill.",
  inputSchema: emptyInput,
  capabilities: ["read"],
  actionOf: () => ({ kind: "skill.read", ref: "project:review" }),
  async execute() {
    return { content: "skill body" };
  },
};

const brokenReader: Tool = {
  name: "broken_reader",
  description: "Fails to describe its action.",
  inputSchema: emptyInput,
  capabilities: ["read"],
  actionOf: () => {
    throw new Error("Invalid URL");
  },
  async execute() {
    return { content: "must not run" };
  },
};

describe("actionOf failures and read-only recovery", () => {
  it("runs a read-only action in plan without approval", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const events = await run(skillReader, {}, "plan", approve);
    expect(approve).not.toHaveBeenCalled();
    expect(toolEnd(events).denied).toBe(false);
    expect(toolEnd(events).result.content).toBe("skill body");
  });

  it("turns a throwing actionOf into a tool error without executing", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const events = await run(brokenReader, {}, "ask", approve);
    expect(approve).not.toHaveBeenCalled();
    expect(toolEnd(events).result.isError).toBe(true);
    expect(toolEnd(events).result.content).toContain("Invalid URL");
    expect(toolEnd(events).result.content).not.toContain("must not run");
  });
});

const gitTool: Tool = {
  name: "fake_git",
  description: "Runs git status.",
  inputSchema: emptyInput,
  capabilities: ["execute"],
  actionOf: () => ({
    kind: "exec",
    command: "git status",
    analysis: { analyzable: true, segments: ["git status"] },
  }),
  async execute() {
    return { content: "clean" };
  },
};

describe("ask resolver", () => {
  it("lets the reviewer allow without prompting the user", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "deny");
    const resolveAsk = vi.fn<AskResolver>(async () => ({ decision: "allow", reason: "routine status check" }));
    const events = await run(gitTool, {}, "auto", approve, undefined, undefined, resolveAsk);
    expect(resolveAsk).toHaveBeenCalledTimes(1);
    expect(approve).not.toHaveBeenCalled();
    expect(toolEnd(events).denied).toBe(false);
    expect(toolEnd(events).result.content).toBe("clean");
  });

  it("lets the reviewer deny without prompting the user", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const resolveAsk: AskResolver = async () => ({ decision: "deny", reason: "outside the task" });
    const events = await run(gitTool, {}, "auto", approve, undefined, undefined, resolveAsk);
    expect(approve).not.toHaveBeenCalled();
    expect(toolEnd(events).denied).toBe(true);
    expect(toolEnd(events).result.content).toContain("Permission denied");
  });

  it("treats reviewer uncertainty as a denial, not a user prompt", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const resolveAsk: AskResolver = async () => ({ decision: "ask", reason: "ambiguous" });
    const events = await run(gitTool, {}, "auto", approve, undefined, undefined, resolveAsk);
    expect(approve).not.toHaveBeenCalled();
    expect(toolEnd(events).denied).toBe(true);
    expect(toolEnd(events).result.content).toContain("denied by the automatic reviewer");
  });

  it("is not consulted in Ask mode", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const resolveAsk = vi.fn(async () => ({ decision: "allow" as const, reason: "routine" }));
    await run(gitTool, {}, "ask", approve, undefined, undefined, resolveAsk);
    expect(resolveAsk).not.toHaveBeenCalled();
    expect(approve).toHaveBeenCalledTimes(1);
  });
});

describe("standing rules", () => {
  it("runs an action matched by a rule without approval", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const events = await run(gitTool, {}, "ask", approve, [
      { action: "exec", resource: "git status *", effect: "allow", source: "user" },
    ]);
    expect(approve).not.toHaveBeenCalled();
    expect(toolEnd(events).denied).toBe(false);
    expect(toolEnd(events).result.content).toBe("clean");
  });

  it("still asks when no rule matches", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "deny");
    const events = await run(gitTool, {}, "ask", approve, [
      { action: "exec", resource: "git push *", effect: "allow", source: "user" },
    ]);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(toolEnd(events).denied).toBe(true);
  });
});
