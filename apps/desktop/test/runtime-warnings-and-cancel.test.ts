import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resumeSession, type AssistantMessage, type ChatRequest, type ProviderEvent } from "@cooper/core";
import { readSettingsDocument, resolveConfig, parseSettings } from "@cooper/host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopConnection } from "../src/connection.js";
import { DraftStore } from "../src/drafts.js";
import type { DesktopEvent } from "../src/ipc.js";
import { DesktopRuntime, type CompactionConfirmRequest } from "../src/runtime.js";

let replies: AssistantMessage[] = [];
let requests: ChatRequest[] = [];

vi.mock("@cooper/host", async (importOriginal) => {
  const host = await importOriginal<typeof import("@cooper/host")>();
  return {
    ...host,
    createProvider: () => ({
      async *stream(request: ChatRequest): AsyncIterable<ProviderEvent> {
        requests.push({ ...request, messages: request.messages.slice() });
        const message = replies.shift();
        if (!message) throw new Error("No response scripted");
        yield { type: "done", message, finishReason: "stop" };
      },
    }),
  };
});

const done: AssistantMessage = { content: "Finished.", toolCalls: [] };

let directory: string;
let root: string;
let home: string;
let draftDirectory: string;
const runtimes: DesktopRuntime[] = [];

function makeRuntime(
  events: DesktopEvent[] = [],
  confirmCompaction?: (request: CompactionConfirmRequest) => Promise<boolean>,
  options?: { systemLocale?: () => string; autoTitle?: boolean },
): DesktopRuntime {
  const runtime = new DesktopRuntime(
    (event) => { events.push(event); },
    new DraftStore(draftDirectory),
    home,
    undefined,
    confirmCompaction,
    options ?? { systemLocale: () => "en-US", autoTitle: false },
  );
  runtimes.push(runtime);
  return runtime;
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "cooper-runtime-recovery-"));
  root = path.join(directory, "project");
  home = path.join(directory, ".cooper");
  draftDirectory = path.join(directory, "drafts");
  await Promise.all([mkdir(root, { recursive: true }), mkdir(home, { recursive: true })]);
  await writeFile(path.join(home, "config.json"), JSON.stringify({
    protocol: "openai-chat",
    model: "big-model",
    baseURL: "http://127.0.0.1:1/v1",
    apiKey: "sk-runtime-secret-key-abcdef",
    context: { window: 300_000, reserveOutputTokens: 16_384 },
  }));
  replies = [];
  requests = [];
});

afterEach(async () => {
  for (const runtime of runtimes.splice(0).reverse()) await runtime.dispose();
  await rm(directory, { recursive: true, force: true });
});

describe("settings, MCP, and Skills warnings in Desktop runtime", () => {
  it("includes settingsWarnings, mcpWarnings, and skillWarnings on DesktopState without apiKey", async () => {
    const secret = "sk-runtime-secret-key-abcdef";
    delete process.env.COOPER_TEST_TAVILY_KEY_ABSENT_4321;
    await writeFile(path.join(home, "config.json"), JSON.stringify({
      protocol: "openai-chat",
      model: "big-model",
      baseURL: "http://127.0.0.1:1/v1",
      apiKey: secret,
      context: { window: 300_000 },
      reviewModel: "legacy-review-model",
      unknownFieldHere: true,
      webSearch: { provider: "tavily", apiKeyEnv: "COOPER_TEST_TAVILY_KEY_ABSENT_4321" },
    }));
    await mkdir(path.join(root, ".cooper", "skills", "broken-skill"), { recursive: true });
    await writeFile(path.join(root, ".cooper", "skills", "broken-skill", "SKILL.md"), "missing frontmatter\n");
    await writeFile(path.join(root, ".cooper", "mcp.json"), JSON.stringify({
      mcpServers: { local: { command: "node" } },
    }));

    const events: DesktopEvent[] = [];
    const runtime = makeRuntime(events);
    const opened = await runtime.openWorkspace(root);

    expect(opened.settingsWarnings.some((w) => w.includes('unknown setting "unknownFieldHere"'))).toBe(true);
    expect(opened.settingsWarnings.some((w) => w.includes("reviewModel is deprecated"))).toBe(true);
    expect(opened.settingsWarnings.some((w) => w.includes("Web search is disabled"))).toBe(true);
    expect(opened.mcpWarnings.some((w) => w.includes("Project MCP config ignored"))).toBe(true);
    expect(opened.skillWarnings.some((w) => w.includes("SKILL.md"))).toBe(true);

    const serialized = JSON.stringify(runtime.getState());
    expect(serialized).not.toContain(secret);

    // Connection status used by the model settings dialog carries both config and extension warnings,
    // even while the dialog is in normal/ready state.
    const connection = new DesktopConnection(home, () => runtime.getExtensionWarnings());
    const status = connection.read();
    expect(status.kind).toBe("ready");
    expect(status.settingsWarnings).toEqual(expect.arrayContaining(opened.settingsWarnings));
    expect(status.mcpWarnings).toEqual(expect.arrayContaining(opened.mcpWarnings));
    expect(status.skillWarnings).toEqual(expect.arrayContaining(opened.skillWarnings));
    expect(JSON.stringify(status)).not.toContain(secret);
  });
});

describe("saveConnection compaction cancellation consistency", () => {
  it("returns null on CompactCancelledError and leaves disk, session log, and running model unchanged", async () => {
    const configPath = path.join(home, "config.json");
    const runtime = makeRuntime([], async () => false);
    const initial = await runtime.openWorkspace(root);

    replies = [done];
    const before = await runtime.send("history ".repeat(25_000));
    expect(before.run?.status).toBe("completed");
    expect(initial.model).toBe("big-model");

    const sessionFile = resumeSession({ cwd: root, home, id: before.sessionId! }).file;
    const pinnedTime = new Date("2026-02-02T00:00:00.000Z");
    await utimes(configPath, pinnedTime, pinnedTime);
    const configBeforeBytes = await readFile(configPath, "utf8");
    const sessionBeforeBytes = await readFile(sessionFile, "utf8");
    const messagesBefore = runtime.getState()!.messages;

    // Build a smaller-window candidate via the same merge/validate helpers saveConnection callers use.
    const document = readSettingsDocument(home);
    const values = { ...document.raw, model: "smaller-model", context: { window: 24_000, reserveOutputTokens: 4_096 } };
    const config = resolveConfig(parseSettings(values, document.file), { home });

    const saved = await runtime.saveConnection(config, document, values);
    expect(saved).toBeNull();

    // Disk config unchanged (bytes + mtime).
    expect(await readFile(configPath, "utf8")).toBe(configBeforeBytes);
    expect((await stat(configPath)).mtimeMs).toBe(pinnedTime.getTime());
    // Session JSONL unchanged (no compaction checkpoint or model-selection appended).
    expect(await readFile(sessionFile, "utf8")).toBe(sessionBeforeBytes);
    // In-memory model, config, and transcript unchanged.
    const current = runtime.getState()!;
    expect(current.model).toBe("big-model");
    expect(current.messages).toEqual(messagesBefore);
    expect(current.settingsWarnings).toBeDefined();

    // Next turn still uses the original model and works normally.
    replies = [done];
    const after = await runtime.send("continue on original model");
    expect(after.run?.status).toBe("completed");
    expect(requests.at(-1)?.model).toBe("big-model");
  });

  it("writes config and returns null for first-run save before any workspace is open", async () => {
    const freshRuntime = new DesktopRuntime(
      () => {},
      new DraftStore(path.join(directory, "drafts-fresh")),
      home,
      undefined,
      async () => false,
      { systemLocale: () => "zh-CN", autoTitle: false },
    );
    runtimes.push(freshRuntime);
    const document = readSettingsDocument(home);
    const values = { ...document.raw, model: "first-run-model" };
    const config = resolveConfig(parseSettings(values, document.file), { home });
    expect(await freshRuntime.saveConnection(config, document, values)).toBeNull();
    expect(JSON.parse(await readFile(path.join(home, "config.json"), "utf8")).model).toBe("first-run-model");
  });
});

describe("DesktopState warning redaction and cached snapshot behavior", () => {
  it("never exposes a >=8 apiKey or short keys in DesktopState settingsWarnings from openWorkspace and getState", async () => {
    const longSecret = "sk-longsecret-ABCDEFGH1234";
    const configFile = path.join(home, "config.json");
    await writeFile(configFile, JSON.stringify({
      protocol: "openai-chat", model: "m1", baseURL: "http://127.0.0.1:1/v1",
      apiKey: longSecret, [longSecret]: 1,
    }));
    const runtime = makeRuntime();
    const opened = await runtime.openWorkspace(root);
    expect(opened.settingsWarnings.length).toBeGreaterThan(0);
    for (const w of opened.settingsWarnings) {
      expect(w.includes(longSecret)).toBe(false);
    }
    expect(opened.settingsWarnings.some((w) => w.includes("[redacted]"))).toBe(true);
    for (const w of runtime.getState()!.settingsWarnings) {
      expect(w.includes(longSecret)).toBe(false);
    }
    const connStatus = new DesktopConnection(home).read();
    expect(connStatus.settingsWarnings.length).toBeGreaterThan(0);
    for (const w of connStatus.settingsWarnings) {
      expect(w.includes(longSecret)).toBe(false);
    }

    // Short main key + auxiliary connection short key appearing as top-level unknown keys.
    await writeFile(configFile, JSON.stringify({
      protocol: "openai-chat", model: "m1", baseURL: "http://127.0.0.1:1/v1",
      apiKey: "q7x9", q7x9: 1, ab12: 1,
      auxiliary: { connections: { helper: { protocol: "openai-chat", baseURL: "https://h.example/v1", apiKey: "ab12" } } },
    }));
    const rt2 = makeRuntime();
    const opened2 = await rt2.openWorkspace(root);
    for (const s of [opened2.settingsWarnings, rt2.getState()!.settingsWarnings, new DesktopConnection(home).read().settingsWarnings]) {
      for (const w of s) {
        expect(w.includes("q7x9")).toBe(false);
        expect(w.includes("ab12")).toBe(false);
      }
    }
  });

  it("scrubs settingsWarnings again on saveConnection commit and serves snapshot from memory cache without disk reloads", async () => {
    const configFile = path.join(home, "config.json");
    const base = {
      protocol: "openai-chat", model: "big-model", baseURL: "http://127.0.0.1:1/v1",
      apiKey: "sk-base-secret-123456", context: { window: 300_000 },
    };
    await writeFile(configFile, JSON.stringify({ ...base, warnFirstKey: 1 }));
    const runtime = makeRuntime();
    await runtime.openWorkspace(root);
    const cached = runtime.getState()!.settingsWarnings;
    expect(cached.some((w) => w.includes("warnFirstKey"))).toBe(true);

    // Mutate/remove config.json on disk: getState() must keep returning cached warnings (zero disk/config reads for warnings).
    await rm(configFile, { force: true });
    for (let i = 0; i < 4; i++) {
      const st = runtime.getState()!;
      expect(st.settingsWarnings).toEqual(cached);
      expect(st.settingsWarnings.some((w) => w.includes("warnFirstKey"))).toBe(true);
    }

    // Also saveConnection refreshes cache and redacts new secrets on the saved values:
    const shortKey = "s7k2";
    const values = { ...base, apiKey: shortKey, [shortKey]: 1, warnSecondKey: 1 };
    await writeFile(configFile, JSON.stringify(values));
    const document = readSettingsDocument(home);
    const config = resolveConfig(parseSettings(values, document.file), { home });
    const saved = await runtime.saveConnection(config, document, values);
    expect(saved).not.toBeNull();
    expect(saved!.settingsWarnings.some((w) => w.includes("warnSecondKey"))).toBe(true);
    expect(saved!.settingsWarnings.some((w) => w.includes("warnFirstKey"))).toBe(false);
    for (const w of saved!.settingsWarnings) {
      expect(w.includes(shortKey)).toBe(false);
    }
    expect(runtime.getState()!.settingsWarnings).toEqual(saved!.settingsWarnings);
  });
});
