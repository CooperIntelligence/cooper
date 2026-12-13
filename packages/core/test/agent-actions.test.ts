import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runAgent, type AgentEvent, type ApprovalRequest } from "../src/agent.js";
import { SessionGrants } from "../src/permission/grants.js";
import type { Rule } from "../src/permission/rules.js";
import type { AskResolver, ApprovalOutcome } from "../src/permission/ask.js";
import type { ModeName } from "../src/permission/mode.js";
import type { ChatRequest, Provider } from "../src/provider/types.js";
import { grepTool, readFileTool, writeFileTool } from "../src/tools/fs.js";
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
  mode: ModeName,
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
    mode,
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
      mode: "ask",
      grants,
      approve,
    })) {
      events.push(event);
    }

    expect(approve).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.type === "tool-end")).toHaveLength(2);
    expect(events.filter((event) => event.type === "tool-end" && event.approval === "process-grant"))
      .toHaveLength(1);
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

  it("honors one-time approval when grep directly targets .env", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const events = await run(grepTool, { path: ".env", pattern: "SECRET" }, "ask", approve);

    expect(approve).toHaveBeenCalledTimes(1);
    expect(toolEnd(events).result.content).toBe(".env:1: SECRET=1");
  });

  it("skips grep results for files blocked by a user rule or the floor", async () => {
    await fs.writeFile(path.join(root, "secret.txt"), "SECRET=denied");
    await fs.writeFile(path.join(root, "public.txt"), "SECRET=public");
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const events = await run(grepTool, { pattern: "SECRET" }, "ask", approve, [
      { action: "fs.read", resource: "secret.txt", effect: "deny", source: "user" },
    ]);

    expect(approve).not.toHaveBeenCalled();
    expect(toolEnd(events).result.content).toBe(
      "public.txt:1: SECRET=public\n\n[2 path(s) skipped by the permission policy]",
    );
  });

  it("honors a session grant when grep checks the approved file", async () => {
    const grants = new SessionGrants();
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow-session");
    const events = await run(grepTool, { path: ".env", pattern: "SECRET" }, "ask", approve, undefined, grants);

    expect(approve).toHaveBeenCalledTimes(1);
    expect(toolEnd(events).result.content).toBe(".env:1: SECRET=1");
  });

  it("denies reading .env in plan without asking", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const events = await run(readFileTool, { path: ".env" }, "plan", approve);
    expect(approve).not.toHaveBeenCalled();
    expect(toolEnd(events).denied).toBe(true);
    expect(toolEnd(events).result.content).not.toContain("SECRET");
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

function previewWriteTool(
  revalidate: () => Promise<boolean>,
  execute: () => Promise<{ content: string }>,
): Tool {
  return {
    name: "write_probe",
    description: "Writes a probe file.",
    inputSchema: z.object({ path: z.string() }),
    capabilities: ["write"],
    actionOf: ({ path }) => ({ kind: "fs.write", path }),
    summarize: () => "write probe",
    async preview() {
      return {
        kind: "diff",
        path: "probe.txt",
        before: "",
        after: "new",
        createsFile: true,
        revalidate,
      };
    },
    execute,
  };
}

describe("ask resolver", () => {
  it("lets the reviewer allow without prompting the user", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "deny");
    const resolveAsk = vi.fn<AskResolver>(async () => ({
      decision: "allow",
      reason: "routine status check",
      call: { model: "review-model", durationMs: 120 },
    }));
    const events = await run(gitTool, {}, "auto", approve, undefined, undefined, resolveAsk);
    expect(resolveAsk).toHaveBeenCalledTimes(1);
    expect(approve).not.toHaveBeenCalled();
    expect(toolEnd(events).denied).toBe(false);
    expect(toolEnd(events).result.content).toBe("clean");
    const reviews = events.filter((event) => event.type === "review-completed");
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      toolName: "fake_git",
      review: { decision: "allow", call: { model: "review-model" } },
    });
  });

  it("re-reviews when the preview changed after the reviewer allowed it", async () => {
    const revalidate = vi.fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const execute = vi.fn(async () => ({ content: "written" }));
    const resolveAsk = vi.fn<AskResolver>(async () => ({ decision: "allow", reason: "small file" }));
    const events = await run(
      previewWriteTool(revalidate, execute),
      { path: "probe.txt" },
      "auto",
      undefined,
      [{ action: "fs.write", resource: "**", effect: "ask", source: "user" }],
      undefined,
      resolveAsk,
    );

    expect(resolveAsk).toHaveBeenCalledTimes(2);
    expect(revalidate).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(toolEnd(events).denied).toBe(false);
  });

  it("denies when the preview keeps changing during review", async () => {
    const revalidate = vi.fn(async () => false);
    const execute = vi.fn(async () => ({ content: "written" }));
    const resolveAsk = vi.fn<AskResolver>(async () => ({
      decision: "allow",
      reason: "small file",
      call: { model: "review-model", durationMs: 10 },
    }));
    const events = await run(
      previewWriteTool(revalidate, execute),
      { path: "probe.txt" },
      "auto",
      undefined,
      [{ action: "fs.write", resource: "**", effect: "ask", source: "user" }],
      undefined,
      resolveAsk,
    );

    expect(resolveAsk).toHaveBeenCalledTimes(3);
    expect(execute).not.toHaveBeenCalled();
    expect(toolEnd(events).denied).toBe(true);
    expect(toolEnd(events).result.content).toContain("kept changing");
    expect(events.filter((event) => event.type === "review-completed")).toHaveLength(3);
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

describe("git actions", () => {
  const gitRead: Tool = {
    name: "fake_git_read",
    description: "Reads git status.",
    inputSchema: emptyInput,
    capabilities: ["execute"],
    actionOf: () => ({ kind: "git.read", operation: "status" }),
    async execute() {
      return { content: "## main" };
    },
  };

  const gitHook: Tool = {
    name: "fake_git_hook",
    description: "Installs a git hook.",
    inputSchema: emptyInput,
    capabilities: ["execute"],
    actionOf: () => ({ kind: "git.hooks", operation: "hook_install" }),
    async execute() {
      return { content: "installed" };
    },
  };

  it("allows git.read in plan without approval", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const events = await run(gitRead, {}, "plan", approve);
    expect(approve).not.toHaveBeenCalled();
    expect(toolEnd(events).denied).toBe(false);
    expect(toolEnd(events).result.content).toBe("## main");
  });

  it("forces human approval for git.hooks even in auto", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const resolveAsk = vi.fn<AskResolver>(async () => ({
      decision: "allow",
      reason: "routine",
    }));
    const events = await run(gitHook, {}, "auto", approve, undefined, undefined, resolveAsk);
    expect(resolveAsk).not.toHaveBeenCalled();
    expect(approve).toHaveBeenCalledTimes(1);
    expect(toolEnd(events).denied).toBe(false);
    expect(toolEnd(events).result.content).toBe("installed");
  });

  it("denies git.hooks in plan before asking", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const events = await run(gitHook, {}, "plan", approve);
    expect(approve).not.toHaveBeenCalled();
    expect(toolEnd(events).denied).toBe(true);
  });
});
