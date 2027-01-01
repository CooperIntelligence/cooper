import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { SessionWriter, cooperHome, hasSessionLocks, readSessionTitle, sessionTitleFile, sessionsDir } from "@cooper/core";
import { createProvider, loadConfig } from "@cooper/host";
import { render } from "ink";
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/app.js";

const itWithLocks = it.skipIf(!hasSessionLocks());

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function sse(text: string): string {
  return (
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "base-model", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "base-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
    "data: [DONE]\n\n"
  );
}

function isTitleBody(body: Record<string, unknown>): boolean {
  const messages = body.messages as Array<{ content?: unknown }> | undefined;
  return Array.isArray(messages) && messages.length === 2 &&
    typeof messages[1]?.content === "string" && messages[1].content.startsWith("<message>\n");
}

async function renderApp(initialExtra: Record<string, unknown>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-autotitle-tui-"));
  const sessionFiles = (): string[] => {
    const dir = sessionsDir(root);
    return fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl")).map((name) => path.join(dir, name));
  };
  const homedir = vi.spyOn(os, "homedir").mockReturnValue(root);
  const home = cooperHome();
  fs.mkdirSync(home, { recursive: true });
  const configFile = path.join(home, "config.json");
  const writeConfig = (extra: Record<string, unknown>) => {
    fs.writeFileSync(configFile, JSON.stringify({
      protocol: "openai-chat", model: "base-model", baseURL: "https://primary.example/v1", apiKey: "primary-key",
      context: { window: 200_000 },
      ...extra,
    }), "utf8");
  };
  writeConfig(initialExtra);

  const bodies: Record<string, unknown>[] = [];
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    return new Response(sse(isTitleBody(body) ? "Auto Title" : "Main OK"), {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  const config = loadConfig();
  const writer = SessionWriter.create({ cwd: root, home, model: config.model, version: 3 });

  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 32 });
  const stderr = new PassThrough();
  let output = "";
  stdout.on("data", (chunk) => { output += String(chunk); });
  const text = () => stripVTControlCharacters(output);

  const app = render(<App
    autoTitle systemLocale="en-US" config={config} root={root} mode="ask" modeSource="default"
    instructions={{ text: "", sources: [] }} showReasoningFlag={false} provider={createProvider(config)} tools={[]}
    mcp={{ sources: [], statuses: [], warnings: [] }} session={writer} resumed={null}
  />, { stdin, stdout, stderr, debug: true, patchConsole: false, exitOnCtrlC: false });

  cleanup = async () => {
    app.unmount();
    await app.waitUntilExit();
    try { writer.close(); } catch { /* best-effort */ }
    homedir.mockRestore();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };

  const send = async (input: string, expected: string) => {
    const start = text().length;
    stdin.write(input);
    await vi.waitFor(() => expect(text().slice(start)).toContain(input), { timeout: 10_000 });
    const beforeEnter = text().length;
    stdin.write("\r");
    await vi.waitFor(() => expect(text().slice(beforeEnter)).toContain(expected), { timeout: 15_000 });
  };

  const clearSession = async () => {
    const before = new Set(sessionFiles());
    await send("/clear", "COOPER");
    await vi.waitFor(() => {
      const fresh = sessionFiles().filter((file) => !before.has(file));
      expect(fresh).toHaveLength(1);
    });
    return sessionFiles().find((file) => !before.has(file))!;
  };

  await vi.waitFor(() => expect(text()).toContain("Ask Cooper"), { timeout: 15_000 });
  return { root, writer, bodies, writeConfig, send, clearSession };
}

itWithLocks("top-level autoTitle defaults true (primary fallback) and hot-toggles via /reload without restart (true -> false -> true)", async () => {
  // Default true (key omitted): title falls back to primary model when auxiliary is unconfigured.
  const { writer, bodies, writeConfig, send, clearSession } = await renderApp({});
  await send("first prompt for title", "Main OK");
  await vi.waitFor(() => expect(bodies.filter(isTitleBody)).toHaveLength(1), { timeout: 15_000 });
  await vi.waitFor(() => expect(readSessionTitle(writer.file)?.title).toBe("Auto Title"), { timeout: 15_000 });
  expect(bodies.find(isTitleBody)?.model).toBe("base-model"); // fallback uses primary model ID
  expect(bodies.filter((body) => !isTitleBody(body))).toHaveLength(1);

  // Disable via JSON + /reload (no restart), then start a fresh session via /clear.
  writeConfig({ autoTitle: false });
  await send("/reload", "Configuration reloaded");
  const disabledFile = await clearSession();
  await send("second prompt with autoTitle off", "Main OK");
  await vi.waitFor(() => expect(bodies.filter((body) => !isTitleBody(body)).length).toBe(2));
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(bodies.filter(isTitleBody)).toHaveLength(1); // still only the first title call
  expect(fs.existsSync(sessionTitleFile(disabledFile))).toBe(false);

  // Re-enable via JSON + /reload without restart -> new session auto-titles again.
  writeConfig({ autoTitle: true });
  await send("/reload", "Configuration reloaded");
  const reenabledFile = await clearSession();
  await send("third prompt with autoTitle back on", "Main OK");
  await vi.waitFor(() => expect(bodies.filter(isTitleBody)).toHaveLength(2), { timeout: 15_000 });
  await vi.waitFor(() => expect(readSessionTitle(reenabledFile)?.title).toBe("Auto Title"), { timeout: 15_000 });
}, 60_000);

itWithLocks("startup autoTitle: false disables title generation even when App prop autoTitle is true", async () => {
  const { writer, bodies, send } = await renderApp({ autoTitle: false });
  await send("only prompt with autoTitle off", "Main OK");
  expect(bodies.filter((body) => !isTitleBody(body))).toHaveLength(1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(bodies.filter(isTitleBody)).toHaveLength(0);
  expect(fs.existsSync(sessionTitleFile(writer.file))).toBe(false);
}, 45_000);
