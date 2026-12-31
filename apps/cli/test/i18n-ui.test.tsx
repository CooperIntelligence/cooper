import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { createBuiltinTools, type Provider } from "@cooper/core";
import { loadConfig } from "@cooper/host";
import { render } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/app.js";
import { ApprovalPanel } from "../src/approval.js";
import React from "react";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); cleanup = undefined; });

function makeStreams(columns = 100, rows = 28) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns, rows });
  const stderr = new PassThrough();
  let output = "";
  stdout.on("data", (chunk) => { output += String(chunk); });
  return { stdin, stdout, stderr, text: () => stripVTControlCharacters(output), raw: () => output };
}

const fakeProvider: Provider = {
  async *stream() {
    yield { type: "done" as const, message: { content: "ok", toolCalls: [] }, finishReason: "stop" };
  },
};

it("renders approval chrome in zh and keeps default locale English", async () => {
  const s = makeStreams();
  const request = {
    call: { id: "c1", name: "shell", arguments: "{}" },
    toolName: "shell",
    summary: "run tests",
    input: { command: "npm test" },
    capabilities: ["execute"] as const,
    allowSessionGrant: true,
    preview: {
      kind: "command" as const,
      shell: "bash",
      executable: "/bin/bash",
      cwd: "/tmp/ws",
      command: "npm test",
      description: "Run unit tests",
    },
  };
  const app = render(React.createElement(ApprovalPanel, {
    request, locale: "zh", onDecision() {}, onInterrupt() {},
  }), { stdin: s.stdin, stdout: s.stdout, stderr: s.stderr, debug: true, patchConsole: false, exitOnCtrlC: false });
  cleanup = async () => { app.unmount(); await app.waitUntilExit(); };
  await vi.waitFor(() => expect(s.text()).toContain("等待审批 · 运行命令"));
  expect(s.text()).toContain("本次允许");
  expect(s.text()).toContain("本会话允许");
  expect(s.text()).toContain("拒绝");
  expect(s.text()).toContain("用途：Run unit tests");
  app.unmount();
  await app.waitUntilExit();
  cleanup = undefined;

  const enStreams = makeStreams();
  const appEn = render(React.createElement(ApprovalPanel, {
    request, onDecision() {}, onInterrupt() {},
  }), { stdin: enStreams.stdin, stdout: enStreams.stdout, stderr: enStreams.stderr, debug: true, patchConsole: false, exitOnCtrlC: false });
  cleanup = async () => { appEn.unmount(); await appEn.waitUntilExit(); };
  await vi.waitFor(() => expect(enStreams.text()).toContain("Waiting for approval · Run command"));
  expect(enStreams.text()).toContain("Allow once");
  expect(enStreams.text()).toContain("Purpose: Run unit tests");
});

it("switches /language live in TUI, persists config, and never re-renders <Static> rows", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-lang-tui-"));
  const homeDir = path.join(root, ".cooper");
  const file = path.join(homeDir, "config.json");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    protocol: "openai-chat",
    model: "old-model",
    baseURL: "https://example.invalid/v1",
    apiKey: "secret",
  }));
  const homedir = vi.spyOn(os, "homedir").mockReturnValue(root);
  const s = makeStreams(110, 30);
  let app: ReturnType<typeof render> | undefined;

  const press = async (key: string, expected: string) => {
    const start = s.raw().length;
    s.stdin.write(key);
    await vi.waitFor(() => expect(stripVTControlCharacters(s.raw().slice(start))).toContain(expected), { timeout: 10_000 });
    return stripVTControlCharacters(s.raw().slice(start));
  };
  const enter = async (value: string, expected: string) => {
    const start = s.raw().length;
    s.stdin.write(value);
    await vi.waitFor(() => expect(stripVTControlCharacters(s.raw().slice(start))).toContain(value), { timeout: 10_000 });
    return press("\r", expected);
  };

  try {
    const config = loadConfig();
    expect(config.language).toBe("auto");
    app = render(
      <App
        systemLocale="en-US"
      autoTitle={false}
        config={config}
        root={root}
        mode="ask"
        modeSource="default"
        instructions={{ text: "", sources: [] }}
        showReasoningFlag={false}
        provider={fakeProvider}
        tools={createBuiltinTools(config.shell)}
        mcp={{ sources: [], statuses: [], warnings: [] }}
        session={null}
        resumed={null}
      />,
      { stdin: s.stdin, stdout: s.stdout, stderr: s.stderr, debug: true, patchConsole: false, exitOnCtrlC: false },
    );
    cleanup = async () => {
      app?.unmount();
      await app?.waitUntilExit();
      homedir.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    };
    await vi.waitFor(() => expect(s.text()).toContain("Ask Cooper to inspect or change the project"));

    const enHelp = await enter("/help", "Commands · current mode:");
    expect(enHelp).toContain("show this help");
    expect(s.text()).not.toContain("显示命令帮助");

    await enter("/language zh", "界面语言已切换为中文。");
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ model: "old-model", language: "zh" });
    await vi.waitFor(() => expect(s.text()).toContain("让 Cooper 查看或修改这个项目"));

    // New help commits in Chinese without wiping or remounting <Static> scrollback.
    const rawStart = s.raw().length;
    const newOutput = await enter("/help", "命令列表 · 当前模式");
    const newRaw = s.raw().slice(rawStart);
    expect(newOutput).toContain("显示命令帮助");
    expect(newRaw).not.toContain("\u001b[2J");
    expect(newRaw).not.toContain("\u001b[3J");

    await enter("/language fr", "无效的语言选项");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).language).toBe("zh");

    await enter("/language en", "UI language set to English.");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).language).toBe("en");
  } finally {
    await cleanup?.();
    cleanup = undefined;
  }
}, 20_000);
