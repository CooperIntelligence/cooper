import { describe, expect, it } from "vitest";
import {
  permissionModeNotice,
  type LoadedSession,
  type Message,
} from "@cooper/core";
import { buildResumeView } from "../src/session-view.js";

function session(
  messages: Message[],
  toolUi: LoadedSession["toolUi"] = new Map(),
): LoadedSession {
  return {
    header: {
      type: "session",
      version: 1,
      id: "s",
      cwd: "/workspace",
      model: "m",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    file: "/workspace/s.jsonl",
    messages,
    toolUi,
    synthesizedIndices: new Set(),
    integrity: { skippedRecords: 0, synthesizedResults: 0, droppedToolResults: 0 },
    submissions: new Map(),
    runs: [],
    recoveryNeeded: false,
  };
}

describe("buildResumeView", () => {
  it("renders persisted displayReasoning inline and never reads continuation for display", () => {
    const compact = buildResumeView(session([
      { role: "user", content: "go" },
      {
        role: "assistant", content: "", displayReasoning: "First line\nsecond   line",
        continuation: {
          protocol: "openai-chat", endpoint: "ep", model: "m", scope: "message", messageAnchor: "a",
          payload: { reasoningContent: "CONTINUATION_SECRET" },
        },
      },
      { role: "tool", toolCallId: "c1", content: "out" },
    ], new Map([[2, { toolName: "read", summary: "Read a", isError: false, denied: false, durationMs: 1 }]])), 1);

    const texts = compact.items.map((item) => item.kind === "reasoning-line" || item.kind === "user" ? item.text : item.kind);
    expect(texts).toEqual(["go", "First line second line", "tool"]);
    expect(JSON.stringify(compact.items)).not.toContain("CONTINUATION_SECRET");

    const full = buildResumeView(session([
      { role: "assistant", content: "answer", displayReasoning: "line one\nline two" },
    ]), 10, { showReasoning: true });
    expect(full.items.map((item) => item.kind)).toEqual(["reasoning-line", "reasoning-line", "assistant-line"]);
  });

  it("hides host runtime notices from the user transcript", () => {
    const view = buildResumeView(
      session([
        permissionModeNotice("plan"),
        { role: "user", content: "hello" },
      ]),
      1,
    );

    expect(view.items).toEqual([{ id: 1, kind: "user", text: "hello" }]);
    expect(view.nextId).toBe(2);
  });

  it("splits assistant text into lines with one header", () => {
    const view = buildResumeView(
      session([
        { role: "user", content: "hello" },
        { role: "assistant", content: "one\ntwo" },
      ]),
      5,
    );

    expect(view.items).toEqual([
      { id: 5, kind: "user", text: "hello" },
      {
        id: 6, kind: "assistant-line", first: true,
        line: { kind: "text", spans: [{ text: "one" }] },
      },
      {
        id: 7, kind: "assistant-line", first: false,
        line: { kind: "text", spans: [{ text: "two" }] },
      },
    ]);
    expect(view.nextId).toBe(8);
  });

  it("formats restored code without carrying an unclosed fence into the next reply", () => {
    const view = buildResumeView(
      session([
        { role: "assistant", content: "```ts\n  const x = 1" },
        { role: "assistant", content: "# Summary" },
      ]),
      1,
    );

    expect(view.items).toMatchObject([
      { first: true, line: { kind: "code-label", text: "ts" } },
      { first: false, line: { kind: "code", text: "  const x = 1" } },
      { first: true, line: { kind: "heading", spans: [{ text: "Summary" }] } },
    ]);
  });

  it("restores tool rows from recorded display metadata", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "grep", arguments: "{}" }],
      },
      { role: "tool", toolCallId: "c1", content: "contents" },
    ];
    const toolUi = new Map([
      [
        1,
        {
          toolName: "grep",
          summary: "grep a.ts",
          isError: false,
          denied: false,
          durationMs: 3,
        },
      ],
    ]);

    const view = buildResumeView(session(messages, toolUi), 1);
    expect(view.items).toEqual([
      {
        id: 1,
        kind: "tool",
        name: "grep",
        summary: "grep a.ts",
        status: "ok",
        output: "contents",
        durationMs: 3,
      },
    ]);
  });

  it("falls back to the assistant call when no UI metadata survived", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "c1", name: "grep", arguments: JSON.stringify({ pattern: "x" }) },
        ],
      },
      { role: "tool", toolCallId: "c1", content: "hit" },
    ];

    const view = buildResumeView(session(messages), 1);
    const item = view.items[0];
    expect(item).toMatchObject({
      kind: "tool",
      name: "grep",
      summary: `grep {"pattern":"x"}`,
      status: "ok",
    });
  });

  it("omits successful read content but keeps read failures visible", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "read-ok", name: "read", arguments: "{}" },
          { id: "read-failed", name: "read", arguments: "{}" },
        ],
      },
      { role: "tool", toolCallId: "read-ok", content: "1 | secret" },
      {
        role: "tool",
        toolCallId: "read-failed",
        content: "Not a file: missing.txt",
        isError: true,
      },
    ];

    const items = buildResumeView(session(messages), 1).items;
    expect(items).toMatchObject([
      { name: "read", status: "ok", output: undefined },
      { name: "read", status: "error", output: "Not a file: missing.txt" },
    ]);
  });

  it("shows an HTML response without static text distinctly from a failed fetch", () => {
    const messages: Message[] = [
      {
        role: "assistant", content: "",
        toolCalls: [{ id: "fetch", name: "web_fetch", arguments: "{}" }],
      },
      {
        role: "tool", toolCallId: "fetch",
        content: JSON.stringify({
          status: "no_static_text", httpStatus: 200, contentType: "text/html",
          url: "https://example.com/demo", title: "API 使用 demo",
          message: "HTML retrieved. No readable text was found in the initial HTML.",
        }),
      },
    ];
    expect(buildResumeView(session(messages), 1).items[0]).toMatchObject({
      status: "ok",
      output: "HTTP 200 · HTML retrieved. No readable text was found in the initial HTML.\nAPI 使用 demo\ntext/html · https://example.com/demo",
    });
  });

  it("renders compaction stubs as notices, not user input", () => {
    const view = buildResumeView(
      session([
        {
          role: "user",
          content: "[Earlier conversation summary]\nline one\nline two",
        },
      ]),
      1,
    );

    const item = view.items[0];
    expect(item).toMatchObject({ kind: "notice", tone: "info" });
    expect(item?.kind === "notice" ? item.text : "").toContain(
      "Earlier conversation summary",
    );
  });
});
