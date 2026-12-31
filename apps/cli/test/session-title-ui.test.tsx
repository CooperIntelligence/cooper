import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { SessionWriter, listSessions, loadSession, type Provider } from "@cooper/core";
import { parseSettings, resolveConfig } from "@cooper/host";
import { render } from "ink";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/app.js";

const MIMO_KEY = "mimo-ui-test-key-999";
const PRIMARY_KEY = "primary-ui-test-key-111";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); cleanup = undefined; vi.restoreAllMocks(); });

function sseChunk(text: string): string {
  return (
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
    "data: [DONE]\n\n"
  );
}

async function titleServer(answer: string | (() => Promise<string>)) {
  const bodies: Record<string, unknown>[] = [];
  const auths: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      bodies.push(JSON.parse(raw || "{}") as Record<string, unknown>);
      auths.push(req.headers.authorization);
      void (async () => {
        const text = typeof answer === "function" ? await answer() : answer;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseChunk(text));
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    bodies, auths,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function streams() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 32 });
  const stderr = new PassThrough();
  let output = "";
  stdout.on("data", (chunk) => { output += String(chunk); });
  return { stdin, stdout, stderr, text: () => stripVTControlCharacters(output) };
}

describe("TUI experimental session titles", () => {
  it("generates title asynchronously on named auxiliary connection, lists it, and pins /rename forever", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-tui-title-"));
    const homeDir = path.join(root, ".cooper");
    fs.mkdirSync(homeDir, { recursive: true });
    const server = await titleServer("修复登录页过期跳转");

    const loaded = parseSettings({
      protocol: "openai-chat", model: "base-model", baseURL: "https://primary.example/v1", apiKey: PRIMARY_KEY,
      context: { window: 200_000 },
      auxiliary: {
        connections: { mimo: { protocol: "openai-chat", baseURL: server.url, apiKey: MIMO_KEY } },
        model: { connection: "mimo", model: "mimo-flash" },
      },
    }, "config.json");
    const config = resolveConfig(loaded);
    const writer = SessionWriter.create({ cwd: root, home: homeDir, model: config.model, version: 3 });

    const mainRequests: string[] = [];
    const mainProvider: Provider = {
      async *stream(request) {
        mainRequests.push(request.model);
        yield { type: "done", finishReason: "stop", message: { content: "主模型已完成本轮回答", toolCalls: [] } };
      },
    };

    const homedir = vi.spyOn(os, "homedir").mockReturnValue(root);
    const s = streams();
    let app: ReturnType<typeof render> | undefined;
    cleanup = async () => {
      app?.unmount();
      await app?.waitUntilExit();
      await server.close();
      homedir.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    };

    try {
      app = render(<App
        autoTitle
        systemLocale="en-US"
        config={config}
        root={root}
        mode="ask"
        modeSource="default"
        instructions={{ text: "", sources: [] }}
        showReasoningFlag={false}
        provider={mainProvider}
        tools={[]}
        mcp={{ sources: [], statuses: [], warnings: [] }}
        session={writer}
        resumed={null}
      />, { stdin: s.stdin, stdout: s.stdout, stderr: s.stderr, debug: true, patchConsole: false, exitOnCtrlC: false });

      const send = async (text: string, expected: string) => {
        const start = s.text().length;
        s.stdin.write(text);
        await vi.waitFor(() => expect(s.text().slice(start)).toContain(text), { timeout: 10_000 });
        const beforeEnter = s.text().length;
        s.stdin.write("\r");
        await vi.waitFor(() => expect(s.text().slice(beforeEnter)).toContain(expected), { timeout: 15_000 });
        return s.text().slice(beforeEnter);
      };

      await vi.waitFor(() => expect(s.text()).toContain("Ask Cooper"), { timeout: 15_000 });
      // First real user message (Chinese) -> main answer arrives without waiting for title server.
      await send("请帮我修复登录页在 token 过期时的跳转问题，附带完整堆栈信息", "主模型已完成本轮回答");

      await vi.waitFor(() => expect(server.bodies.length).toBe(1), { timeout: 15_000 });
      expect(server.auths[0]).toBe(`Bearer ${MIMO_KEY}`);
      expect(server.bodies[0]).toMatchObject({ model: "mimo-flash", reasoning_effort: "none", max_completion_tokens: 1024 });
      expect(JSON.stringify(server.bodies[0]?.messages)).toContain("请帮我修复登录页");
      expect(mainRequests).toEqual(["base-model"]); // title never ran as a main-loop turn

      await vi.waitFor(() => {
        const summary = listSessions(path.dirname(writer.file))[0];
        expect(summary?.title).toBe("修复登录页过期跳转");
      }, { timeout: 15_000 });

      const sidecarRaw = JSON.parse(fs.readFileSync(`${writer.file.slice(0, -6)}.title.json`, "utf8"));
      expect(sidecarRaw).toMatchObject({ version: 1, source: "model", title: "修复登录页过期跳转", model: "mimo-flash" });
      expect(loadSession(writer.file).integrity.skippedRecords).toBe(0);

      // /sessions lists the sidecar title (not just preview).
      const sessionsOutput = await send("/sessions", "Resume with:");
      expect(sessionsOutput).toContain("修复登录页过期跳转");

      // /rename pins user title; subsequent turns never trigger another auto title.
      await send("/rename 用户钉死的标题", "Session title set to");
      expect(listSessions(path.dirname(writer.file))[0]!.title).toBe("用户钉死的标题");

      await send("第二轮消息", "主模型已完成本轮回答");
      await new Promise((r) => setTimeout(r, 150));
      expect(server.bodies.length).toBe(1); // still only the first automatic title call
      expect(JSON.parse(fs.readFileSync(`${writer.file.slice(0, -6)}.title.json`, "utf8"))).toMatchObject({
        source: "user", title: "用户钉死的标题",
      });

      // Empty rename is a usage error and leaves title intact.
      s.stdin.write("/rename");
      await vi.waitFor(() => expect(s.text()).toContain("rename the current session"), { timeout: 10_000 });
      s.stdin.write("\r"); // complete popup selection if open
      await new Promise((r) => setTimeout(r, 100));
      const beforeEmpty = s.text().length;
      s.stdin.write("\r");
      await vi.waitFor(() => expect(s.text().slice(beforeEmpty)).toContain("Usage: /rename"), { timeout: 10_000 });
      expect(listSessions(path.dirname(writer.file))[0]!.title).toBe("用户钉死的标题");
    } finally {
      await cleanup?.();
      cleanup = undefined;
    }
  }, 45_000);

  it("uses preview fallback when auxiliary title endpoint fails and reports /rename unavailable with --no-session", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-tui-title-fb-"));
    const homeDir = path.join(root, ".cooper");
    fs.mkdirSync(homeDir, { recursive: true });
    // Server closes connection with 500 every time.
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => { res.writeHead(500); res.end("boom"); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    let hitCount = 0;
    server.on("request", () => { hitCount += 1; });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

    const config = resolveConfig(parseSettings({
      protocol: "openai-chat", model: "base-model", baseURL: "https://primary.example/v1", apiKey: PRIMARY_KEY,
      auxiliary: {
        connections: { mimo: { protocol: "openai-chat", baseURL: url, apiKey: MIMO_KEY } },
        model: { connection: "mimo", model: "mimo-flash" },
      },
    }, "config.json"));
    const writer = SessionWriter.create({ cwd: root, home: homeDir, model: config.model, version: 3 });
    const mainProvider: Provider = {
      async *stream() {
        yield { type: "done", finishReason: "stop", message: { content: "done", toolCalls: [] } };
      },
    };
    const homedir = vi.spyOn(os, "homedir").mockReturnValue(root);
    const s = streams();
    const app = render(<App
      autoTitle systemLocale="en-US" config={config} root={root} mode="ask" modeSource="default"
      instructions={{ text: "", sources: [] }} showReasoningFlag={false} provider={mainProvider} tools={[]}
      mcp={{ sources: [], statuses: [], warnings: [] }} session={writer} resumed={null}
    />, { stdin: s.stdin, stdout: s.stdout, stderr: s.stderr, debug: true, patchConsole: false, exitOnCtrlC: false });
    cleanup = async () => {
      app.unmount(); await app.waitUntilExit();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      homedir.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    };

    try {
      await vi.waitFor(() => expect(s.text()).toContain("Ask Cooper"), { timeout: 15_000 });
      s.stdin.write("First prompt that should become preview fallback");
      await vi.waitFor(() => expect(s.text()).toContain("First prompt that should become preview fallback"));
      s.stdin.write("\r");
      await vi.waitFor(() => expect(s.text()).toContain("done"), { timeout: 15_000 });
      await vi.waitFor(() => expect(hitCount).toBeGreaterThanOrEqual(1), { timeout: 15_000 });
      await new Promise((r) => setTimeout(r, 250));
      expect(hitCount).toBe(1); // exactly one attempt, no retries on another model
      const summary = listSessions(path.dirname(writer.file))[0]!;
      expect(summary.title).toBe(summary.preview);
      expect(summary.title).toContain("First prompt");
      expect(fs.existsSync(`${writer.file.slice(0, -6)}.title.json`)).toBe(false);

      // --no-session equivalent: App with session=null rejects /rename cleanly.
      app.unmount();
      await app.waitUntilExit();
      const s2 = streams();
      const app2 = render(<App
        autoTitle systemLocale="en-US" config={config} root={root} mode="ask" modeSource="default"
        instructions={{ text: "", sources: [] }} showReasoningFlag={false} provider={mainProvider} tools={[]}
        mcp={{ sources: [], statuses: [], warnings: [] }} session={null} resumed={null}
      />, { stdin: s2.stdin, stdout: s2.stdout, stderr: s2.stderr, debug: true, patchConsole: false, exitOnCtrlC: false });
      cleanup = async () => {
        app2.unmount(); await app2.waitUntilExit();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        homedir.mockRestore();
        fs.rmSync(root, { recursive: true, force: true });
      };
      await vi.waitFor(() => expect(s2.text()).toContain("Ask Cooper"), { timeout: 15_000 });
      s2.stdin.write("/rename test-title");
      await vi.waitFor(() => expect(s2.text()).toContain("/rename test-title"));
      const before = s2.text().length;
      s2.stdin.write("\r");
      await vi.waitFor(() => expect(s2.text().slice(before)).toMatch(/not available because this conversation has no saved session|no saved session file/), { timeout: 10_000 });
    } finally {
      await cleanup?.();
      cleanup = undefined;
    }
  }, 45_000);
});
