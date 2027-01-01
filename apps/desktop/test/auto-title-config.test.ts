import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadSession, readSessionTitle, sessionTitleFile, sessionsDir, type ChatRequest, type ProviderEvent } from "@cooper/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopConnection } from "../src/connection.js";
import { DraftStore } from "../src/drafts.js";
import { DesktopRuntime } from "../src/runtime.js";

let titleRequests: ChatRequest[] = [];
let mainRequests: ChatRequest[] = [];
let directory = "";
let root = "";
let home = "";

vi.mock("@cooper/host", async (importOriginal) => {
  const host = await importOriginal<typeof import("@cooper/host")>();
  return {
    ...host,
    createProvider: () => ({
      async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
        if (request.purpose === "title") titleRequests.push(request);
        else mainRequests.push(request);
        yield {
          type: "done",
          finishReason: "stop",
          message: {
            content: request.purpose === "title" ? "Generated Auto Title" : "Main reply.",
            toolCalls: [],
          },
        };
      },
    }),
  };
});

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "cooper-desktop-autotitle-cfg-"));
  root = path.join(directory, "project");
  home = path.join(directory, ".cooper");
  await mkdir(root, { recursive: true });
  await mkdir(home, { recursive: true });
  titleRequests = [];
  mainRequests = [];
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function writeConfig(extra: Record<string, unknown> = {}) {
  await writeFile(path.join(home, "config.json"), JSON.stringify({
    protocol: "openai-chat", model: "main-model", baseURL: "http://127.0.0.1:1/v1", apiKey: "main-key",
    ...extra,
  }));
}

function makeRuntime(): DesktopRuntime {
  return new DesktopRuntime(
    () => {}, new DraftStore(path.join(directory, "drafts")), home, undefined, undefined,
    { systemLocale: () => "en-US", autoTitle: true },
  );
}

it("defaults autoTitle to true with primary-model fallback when auxiliary is unconfigured", async () => {
  await writeConfig();
  const runtime = makeRuntime();
  try {
    await runtime.openWorkspace(root);
    const state = await runtime.send("请帮我实现用户登录功能");
    await vi.waitFor(() => expect(titleRequests).toHaveLength(1), { timeout: 10_000 });
    expect(titleRequests[0]).toMatchObject({ purpose: "title", model: "main-model", maxOutputTokens: 1024 });
    expect(mainRequests).toHaveLength(1); // main loop ran once; title went through auxiliary path, not main loop
    const file = path.join(sessionsDir(root, home), `${state.sessionId}.jsonl`);
    await vi.waitFor(() => expect(readSessionTitle(file)?.title).toBe("Generated Auto Title"), { timeout: 10_000 });
    expect(readSessionTitle(file)?.source).toBe("model");
  } finally {
    await runtime.dispose();
  }
}, 20_000);

it("config autoTitle: false disables automatic titles while main turns and preview fallback still work", async () => {
  await writeConfig({ autoTitle: false });
  const runtime = makeRuntime();
  try {
    await runtime.openWorkspace(root);
    const state = await runtime.send("Should not trigger a model title");
    expect(mainRequests).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(titleRequests).toHaveLength(0);
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0]!.title).toBe("Should not trigger a model title"); // falls back to preview
    const savedFile = path.join(sessionsDir(root, home), `${state.sessionId}.jsonl`);
    expect(existsSync(sessionTitleFile(savedFile))).toBe(false);
    expect(readSessionTitle(savedFile)).toBeUndefined();
    expect(loadSession(savedFile).integrity.skippedRecords).toBe(0);
  } finally {
    await runtime.dispose();
  }
}, 20_000);

it("preserves autoTitle through DesktopConnection prepare/save and toggles chat.config without restarting runtime", async () => {
  await writeConfig();
  const runtime = makeRuntime();
  try {
    await runtime.openWorkspace(root);
    await runtime.send("First session gets default title");
    await vi.waitFor(() => expect(titleRequests).toHaveLength(1), { timeout: 10_000 });

    // Edit JSON externally -> reload via DesktopConnection read + prepare -> saveConnection updates chat.config.
    await writeConfig({ autoTitle: false });
    const connection = new DesktopConnection(home);
    const disabledStatus = connection.read();
    expect(disabledStatus.kind).toBe("ready");
    if (disabledStatus.kind !== "ready") throw new Error("expected ready config");
    const disabledPrepared = connection.prepare(disabledStatus.revision, { ...disabledStatus.fields });
    expect(disabledPrepared.config.autoTitle).toBe(false);
    await runtime.saveConnection(
      disabledPrepared.config, disabledPrepared.document, disabledPrepared.values, disabledPrepared.tier,
    );

    await runtime.newChat();
    await runtime.send("Second session should skip title");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(titleRequests).toHaveLength(1);
    expect(mainRequests).toHaveLength(2);

    // Re-enable via config.json and reload again -> new session auto-titles without process restart.
    await writeConfig({ autoTitle: true });
    const enabledStatus = connection.read();
    if (enabledStatus.kind !== "ready") throw new Error("expected ready config");
    const enabledPrepared = connection.prepare(enabledStatus.revision, { ...enabledStatus.fields });
    expect(enabledPrepared.config.autoTitle).toBe(true);
    await runtime.saveConnection(
      enabledPrepared.config, enabledPrepared.document, enabledPrepared.values, enabledPrepared.tier,
    );

    await runtime.newChat();
    await runtime.send("Third session auto title enabled again");
    await vi.waitFor(() => expect(titleRequests).toHaveLength(2), { timeout: 10_000 });
    expect(mainRequests).toHaveLength(3);
  } finally {
    await runtime.dispose();
  }
}, 30_000);
