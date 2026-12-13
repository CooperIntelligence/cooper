import os from "node:os";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runAgent, type AgentEvent, type ApprovalRequest } from "../src/agent.js";
import type { ApprovalOutcome, AskResolver } from "../src/permission/ask.js";
import { SessionGrants } from "../src/permission/grants.js";
import type { Rule } from "../src/permission/rules.js";
import type { ChatRequest, Provider } from "../src/provider/types.js";
import type { Tool } from "../src/tools/tool.js";
import type { Message, ToolCall } from "../src/types.js";

const root = os.tmpdir();

function providerFor(call: ToolCall): Provider {
  let turn = 0;
  return {
    async *stream(_request: ChatRequest) {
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

function shellTool(): Tool {
  return {
    name: "shell",
    description: "test shell",
    inputSchema: z.object({ command: z.string() }),
    capabilities: ["execute"],
    actionOf: () => ({
      kind: "exec",
      command: "npm install",
      analysis: { analyzable: true, segments: ["npm install"] },
    }),
    async execute(rawInput, ctx) {
      const { command } = rawInput as { command: string };
      const registry = await ctx.networkApprove!({
        host: "registry.npmjs.org",
        port: 443,
        command,
      });
      const other = await ctx.networkApprove!({
        host: "example.com",
        port: 443,
        command,
      });
      return { content: `${registry}/${other}` };
    },
  };
}

async function run(options: {
  mode: "ask" | "auto";
  approve?: (request: ApprovalRequest) => ApprovalOutcome;
  resolveAsk?: AskResolver;
  grants?: SessionGrants;
  networkGrants?: { allows(action: { host: string }): boolean; grant(action: { host: string }): void };
  rules?: readonly Rule[];
}): Promise<{ events: AgentEvent[]; messages: Message[] }> {
  const messages: Message[] = [{ role: "user", content: "install the dependencies" }];
  const events: AgentEvent[] = [];
  for await (const event of runAgent({
    provider: providerFor({ id: "call-1", name: "shell", arguments: JSON.stringify({ command: "npm install" }) }),
    model: "test-model",
    tools: [shellTool()],
    messages,
    context: { root },
    mode: options.mode,
    ...(options.approve === undefined ? {} : { approve: options.approve }),
    ...(options.resolveAsk === undefined ? {} : { resolveAsk: options.resolveAsk }),
    ...(options.grants === undefined ? {} : { grants: options.grants }),
    ...(options.networkGrants === undefined ? {} : { networkGrants: options.networkGrants }),
    ...(options.rules === undefined ? {} : { rules: options.rules }),
  })) {
    events.push(event);
  }
  return { events, messages };
}

function toolResult(events: AgentEvent[]): string {
  const event = events.find((entry) => entry.type === "tool-end");
  if (event?.type !== "tool-end") throw new Error("no tool-end event");
  return event.result.content;
}

describe("network approval through the agent", () => {
  it("asks the human and remembers the project grant", async () => {
    const asked: string[] = [];
    const granted: string[] = [];
    const networkGrants = {
      allows: (action: { host: string }) => granted.includes(action.host),
      grant: (action: { host: string }) => { if (!granted.includes(action.host)) granted.push(action.host); },
    };
    const approve = vi.fn((request: ApprovalRequest): ApprovalOutcome => {
      if (request.toolName === "network") {
        asked.push(request.summary);
        return request.summary.includes("registry.npmjs.org") ? "allow-session" : "deny";
      }
      return "allow";
    });

    const { events } = await run({ mode: "ask", approve, networkGrants });
    expect(approve).toHaveBeenCalledTimes(3);
    expect(asked).toEqual([
      "Network access to registry.npmjs.org:443",
      "Network access to example.com:443",
    ]);
    expect(granted).toEqual(["registry.npmjs.org"]);
    expect(toolResult(events)).toBe("allow/deny");
  });

  it("delegates undecided hosts to the Auto reviewer", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "allow");
    const reviewed: string[] = [];
    const resolveAsk: AskResolver = async (input) => {
      if (input.action.kind === "net") reviewed.push(input.action.host);
      return { decision: "allow", reason: "the user asked to install dependencies" };
    };

    const { events } = await run({ mode: "auto", approve, resolveAsk });
    expect(approve).not.toHaveBeenCalled();
    expect(reviewed).toEqual(["registry.npmjs.org", "example.com"]);
    expect(toolResult(events)).toBe("allow/allow");
  });

  it("denies when a headless run has no approver and no net rule", async () => {
    const { events } = await run({
      mode: "ask",
      rules: [{ action: "exec", resource: "*", effect: "allow", source: "user" }],
    });
    expect(toolResult(events)).toBe("deny/deny");
  });

  it("honors an explicit net allow rule before asking", async () => {
    const approve = vi.fn((_request: ApprovalRequest): ApprovalOutcome => "deny");
    const { events } = await run({
      mode: "ask",
      approve,
      rules: [
        { action: "exec", resource: "*", effect: "allow", source: "user" },
        { action: "net", resource: "registry.npmjs.org", effect: "allow", source: "user" },
      ],
    });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0]?.[0].toolName).toBe("network");
    expect(toolResult(events)).toBe("allow/deny");
  });
});
