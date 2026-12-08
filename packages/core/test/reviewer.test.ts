import { describe, expect, it } from "vitest";
import type { AskResolverInput } from "../src/permission/ask.js";
import { execAction, fileAction, mcpAction, netAction, type Action } from "../src/permission/action.js";
import type { ChatRequest, Provider, TokenUsage } from "../src/provider/types.js";
import { createAutoReviewer } from "../src/reviewer.js";

const boundary = { workspace: "/ws", network: false, isolation: "none" };

function providerReturning(content: string, requests: ChatRequest[] = [], usage?: TokenUsage): Provider {
  return {
    async *stream(request) {
      requests.push(request);
      yield {
        type: "done",
        finishReason: "stop",
        message: { content, toolCalls: [] },
        ...(usage === undefined ? {} : { usage }),
      };
    },
  };
}

function input(action: Action, overrides: Partial<AskResolverInput> = {}): AskResolverInput {
  return {
    callId: "call-1",
    toolName: "shell",
    summary: "Run a command",
    input: { command: "git status" },
    action,
    messages: [{ role: "user", content: "Check the working tree" }],
    context: { root: "/ws" },
    ...overrides,
  };
}

const exec = execAction("git status", "/ws", { analyzable: true, segments: ["git status"] });

describe("createAutoReviewer", () => {
  it("allows a shell command and sends the action as evidence", async () => {
    const requests: ChatRequest[] = [];
    const reviewer = createAutoReviewer(providerReturning('{"decision":"allow","reason":"routine"}', requests), "review-model", boundary);
    const review = await reviewer(input(exec));
    expect(review).toMatchObject({ decision: "allow", reason: "routine" });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.model).toBe("review-model");
    const evidence = requests[0]?.messages[1]?.content ?? "";
    expect(evidence).toContain("git status");
    expect(evidence).toContain('"isolation":"none"');
  });

  it("records the review call's model, duration and usage", async () => {
    const reviewer = createAutoReviewer(
      providerReturning('{"decision":"allow","reason":"routine"}', [], {
        inputTokens: 40,
        cacheReadTokens: 10,
        outputTokens: 5,
        totalTokens: 55,
      }),
      "review-model",
      boundary,
    );
    const review = await reviewer(input(exec));
    expect(review.call).toMatchObject({
      model: "review-model",
      usage: { inputTokens: 40, cacheReadTokens: 10, outputTokens: 5, totalTokens: 55 },
    });
    expect(review.call?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("reviews a web request by URL and host", async () => {
    const requests: ChatRequest[] = [];
    const reviewer = createAutoReviewer(providerReturning('{"decision":"allow","reason":"docs"}', requests), "m", boundary);
    const review = await reviewer(input(netAction("https://docs.example.com/guide")));
    expect(review.decision).toBe("allow");
    expect(requests[0]?.messages[1]?.content).toContain("https://docs.example.com/guide");
    expect(requests[0]?.messages[1]?.content).toContain("docs.example.com");
  });

  it("reviews an MCP tool call by server, tool and arguments", async () => {
    const requests: ChatRequest[] = [];
    const reviewer = createAutoReviewer(providerReturning('{"decision":"deny","reason":"external write"}', requests), "m", boundary);
    const review = await reviewer(input(mcpAction("github", "create_issue"), {
      toolName: "mcp__github__create_issue",
      input: { title: "bug" },
      summary: "MCP github · create_issue",
    }));
    expect(review).toMatchObject({ decision: "deny", reason: "external write" });
    const evidence = requests[0]?.messages[1]?.content ?? "";
    expect(evidence).toContain("github");
    expect(evidence).toContain("create_issue");
    expect(evidence).toContain("bug");
  });

  it("sends the file diff as evidence for a write", async () => {
    const requests: ChatRequest[] = [];
    const reviewer = createAutoReviewer(
      providerReturning('{"decision":"deny","reason":"removes the body"}', requests),
      "m",
      boundary,
    );
    const action = fileAction("fs.write", {
      verdict: "inside",
      canonical: "/ws/src/app.ts",
      root: "/ws",
    });
    const review = await reviewer(input(action, {
      toolName: "write",
      summary: "Write src/app.ts (8 chars)\nnew body",
      input: { path: "src/app.ts", content: "new body" },
      preview: {
        kind: "diff",
        path: "src/app.ts",
        before: "the old body that must survive",
        after: "new body",
        createsFile: false,
        revalidate: async () => true,
      },
    }));

    expect(review.decision).toBe("deny");
    const evidence = requests[0]?.messages[1]?.content ?? "";
    expect(evidence).toContain('"kind":"diff"');
    expect(evidence).toContain("the old body that must survive");
    expect(evidence).toContain("new body");
  });

  it("returns ask when the reviewer answer is not a verdict", async () => {
    const reviewer = createAutoReviewer(providerReturning("Done."), "m", boundary);
    expect((await reviewer(input(exec))).decision).toBe("ask");
  });

  it("returns ask when the provider fails", async () => {
    const failing: Provider = {
      async *stream() {
        throw new Error("provider down");
      },
    };
    const reviewer = createAutoReviewer(failing, "m", boundary);
    const review = await reviewer(input(exec));
    expect(review.decision).toBe("ask");
    expect(review.call?.model).toBe("m");
    expect(review.call?.usage).toBeUndefined();
  });
});
