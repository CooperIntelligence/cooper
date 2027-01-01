import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import {
  SessionWriter,
  createBuiltinTools,
  loadSession,
  type Message,
  type ModelSelection,
  type Rule,
} from "@cooper/core";
import { render } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { createProvider, loadConfig } from "@cooper/host";
import { App } from "../src/app.js";

const providerControl = vi.hoisted(() => ({ failBuilds: 0 }));

vi.mock("@cooper/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cooper/host")>();
  return {
    ...actual,
    createProvider: (...args: Parameters<typeof actual.createProvider>) => {
      if (providerControl.failBuilds > 0) {
        providerControl.failBuilds -= 1;
        throw new Error("simulated provider build failure");
      }
      return actual.createProvider(...args);
    },
  };
});

const IDLE_PLACEHOLDER = "Ask Cooper to inspect or change the project…";
/** Collapse whitespace so assertions are immune to terminal wrap width. */
const flat = (s: string) => s.replace(/\s+/g, " ");

type WireMessage = { role: string; content?: unknown };
type WireBody = { model: string; messages: WireMessage[] };

function sseResponse(delta: Record<string, unknown>, finishReason: string): Response {
  const chunk = {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1,
    model: "test",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function sseText(text: string): Response {
  return sseResponse({ role: "assistant", content: text }, "stop");
}

function sseWriteCall(fileName: string, content: string, id: string): Response {
  return sseResponse({
    role: "assistant",
    tool_calls: [{
      index: 0,
      id,
      type: "function",
      function: { name: "write_file", arguments: JSON.stringify({ path: fileName, content }) },
    }],
  }, "tool_calls");
}

const FLAG_RULE: Rule = { action: "fs.write", resource: "flag-blocked.txt", effect: "deny", source: "prompt" };

type HarnessOptions = {
  initialSettings: Record<string, unknown>;
  initialRulesCount: number;
  sessionFactory?: (root: string) => SessionWriter;
  seedMessages?: Message[];
  localRules?: Record<string, unknown>;
};

const cleanups: Array<() => Promise<void>> = [];

const test = (name: string, fn: () => Promise<void>) => it(name, fn, 60_000);

afterEach(async () => {
  providerControl.failBuilds = 0;
  while (cleanups.length > 0) await cleanups.pop()!();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function boot(options: HarnessOptions) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-state-consistency-"));
  const home = path.join(root, ".cooper");
  fs.mkdirSync(home, { recursive: true });
  const configFile = path.join(home, "config.json");
  fs.writeFileSync(configFile, JSON.stringify(options.initialSettings, null, 2));
  if (options.localRules) {
    fs.writeFileSync(path.join(home, "permissions.local.json"), JSON.stringify(options.localRules));
  }

  const homedir = vi.spyOn(os, "homedir").mockReturnValue(root);
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 30 });
  const stderr = new PassThrough();
  let output = "";
  stdout.on("data", (chunk) => { output += String(chunk); });

  const fetchCalls: Array<{ url: string; body: WireBody; headers: Headers }> = [];
  let writeSeq = 0;
  let replySeq = 0;
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as WireBody;
    fetchCalls.push({ url: String(url), body, headers: new Headers(init?.headers) });
    const last = body.messages.at(-1);
    if (last?.role === "tool") return sseText(`TOOL_RESULT:${String(last.content)}`);
    if (last?.role === "user" && typeof last.content === "string" && last.content.startsWith("write-file ")) {
      const target = last.content.slice("write-file ".length).trim();
      writeSeq += 1;
      return sseWriteCall(target, `payload-${writeSeq}`, `call_write_${writeSeq}`);
    }
    replySeq += 1;
    return sseText(`reply-${replySeq}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  let session: SessionWriter | null = null;
  let resumed = null;
  if (options.sessionFactory) {
    session = options.sessionFactory(root);
    resumed = loadSession(session.file);
  } else if (options.seedMessages) {
    const seedWriter = SessionWriter.create({
      cwd: root, home: path.join(root, "seed-sessions"),
      model: String(options.initialSettings.model ?? "seed"), version: 3,
    });
    for (const message of options.seedMessages) seedWriter.appendMessage(message);
    seedWriter.close();
    resumed = loadSession(seedWriter.file);
  }

  const config = loadConfig({ showReasoning: false });
  const app = render(
    <App
      systemLocale="en-US"
      autoTitle={false}
      config={config}
      root={root}
      mode="ask"
      modeSource="default"
      instructions={{ text: "", sources: [] }}
      showReasoningFlag={false}
      provider={createProvider(config)}
      tools={createBuiltinTools(config.shell)}
      mcp={{ sources: [], statuses: [], warnings: [] }}
      session={session}
      resumed={resumed}
      rules={[FLAG_RULE]}
    />,
    { stdin, stdout, stderr, interactive: true, patchConsole: false, exitOnCtrlC: false },
  );

  const plainSince = (offset: number) => stripVTControlCharacters(output.slice(offset));
  const waitIdle = async () => {
    await vi.waitFor(() => {
      expect(stripVTControlCharacters(output).trimEnd().endsWith(IDLE_PLACEHOLDER)).toBe(true);
    }, { timeout: 20_000 });
  };

  const cleanup = async () => {
    app.unmount();
    await app.waitUntilExit();
    try { session?.close(); } catch { /* Already closed by App unmount. */ }
    homedir.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  };

  try {
    await vi.waitFor(() => expect(stdin.setRawMode).toHaveBeenCalledWith(true), { timeout: 15_000 });
    if (session) {
      // start() writes the permission-mode notice only after initial rules are committed.
      const sessionFile = session.file;
      await vi.waitFor(() => {
        expect(fs.readFileSync(sessionFile, "utf8")).toContain('"permission-mode"');
      }, { timeout: 15_000 });
    }
    await waitIdle();

    const press = async (keys: string, expected: string) => {
      const start = output.length;
      stdin.write(keys);
      await vi.waitFor(() => expect(flat(plainSince(start))).toContain(flat(expected)), { timeout: 20_000 });
    };

    const runCommand = async (command: string, until?: string | RegExp, opts?: { idleAfter?: boolean }) => {
      await waitIdle();
      const start = output.length;
      stdin.write(command);
      await vi.waitFor(() => expect(flat(plainSince(start))).toContain(flat(command)), { timeout: 20_000 });
      stdin.write("\r");
      if (until !== undefined) {
        await vi.waitFor(() => {
          const text = plainSince(start);
          if (typeof until === "string") expect(flat(text)).toContain(flat(until));
          else expect(text).toMatch(until);
        }, { timeout: 20_000 });
      }
      if (opts?.idleAfter !== false) await waitIdle();
      return plainSince(start);
    };

    const standingRules = async (): Promise<number> => {
      const slice = await runCommand("/status", /Standing rules: \d+/);
      const matches = [...slice.matchAll(/Standing rules: (\d+)/g)];
      expect(matches.length).toBeGreaterThan(0);
      return Number(matches.at(-1)![1]);
    };

    expect(await standingRules()).toBe(options.initialRulesCount);

    const writeProbe = async (fileName: string, outcome: "allowed" | "denied") => {
      await waitIdle();
      const start = output.length;
      const beforeFetch = fetchCalls.length;
      const targetPath = path.join(root, fileName);
      const contentBefore = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf8") : null;
      stdin.write(`write-file ${fileName}`);
      await vi.waitFor(() => expect(flat(plainSince(start))).toContain(flat(`write-file ${fileName}`)), { timeout: 20_000 });
      stdin.write("\r");
      if (outcome === "allowed") {
        await vi.waitFor(() => expect(flat(plainSince(start))).toMatch(/TOOL_RESULT:(Created|Updated) /), { timeout: 20_000 });
        await waitIdle();
        expect(fetchCalls.length).toBe(beforeFetch + 2);
        expect(String(fetchCalls[beforeFetch + 1]!.body.messages.at(-1)?.content)).toMatch(new RegExp(`(Created|Updated) ${fileName.replace(".", "\\.")}`));
        expect(fs.existsSync(targetPath)).toBe(true);
      } else {
        await vi.waitFor(() => expect(flat(plainSince(start))).toContain("TOOL_RESULT:Permission denied."), { timeout: 20_000 });
        await waitIdle();
        expect(fetchCalls.length).toBe(beforeFetch + 2);
        expect(String(fetchCalls[beforeFetch + 1]!.body.messages.at(-1)?.content)).toContain("Permission denied.");
        const contentAfter = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf8") : null;
        expect(contentAfter).toBe(contentBefore);
      }
    };

    cleanups.push(cleanup);
    return {
      root, home, configFile, stdin, session, fetchCalls,
      output: () => output, plainSince, press, runCommand, standingRules, writeProbe, waitIdle,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function fastSeedFactory(): (root: string) => SessionWriter {
  return (root: string) => {
    const writer = SessionWriter.create({
      cwd: root, home: path.join(root, "session-home"), model: "fast-v1", version: 1,
    });
    const selection: ModelSelection = {
      tier: "fast", model: "fast-v1", contextWindow: 200_000, maxOutputTokens: 4_000,
      reasoningEffort: "high", inputLimit: 168_000,
    };
    writer.appendModelSelection(selection);
    writer.appendMessage({ role: "user", content: "x".repeat(120_000) });
    writer.appendMessage({ role: "assistant", content: "seeded reply" });
    return writer;
  };
}

test("/reload commits model and permission rules together with flagRules and rule warnings on success", async () => {
  const base = {
    protocol: "openai-chat", model: "model-v1", baseURL: "https://one.example/v1", apiKey: "key-one",
    context: { window: 200_000 },
    permissions: [{ action: "fs.write", resource: "initial.txt", effect: "allow" }],
  };
  const h = await boot({
    initialSettings: base,
    initialRulesCount: 3, // 1 user + 1 local + 1 flag
    localRules: { permissions: [{ action: "fs.write", resource: "initial-local.txt", effect: "deny" }] },
  });
  await h.writeProbe("initial.txt", "allowed");
  await h.writeProbe("flag-blocked.txt", "denied");

  fs.writeFileSync(path.join(h.home, "permissions.local.json"), JSON.stringify({
    permissions: [
      { action: "fs.write", resource: "local-block.txt", effect: "deny" },
      { action: "fs.write", resource: "local-ignored.txt", effect: "allow" },
    ],
  }));
  fs.writeFileSync(h.configFile, JSON.stringify({
    ...base,
    model: "model-v2",
    baseURL: "https://two.example/v1",
    apiKey: "key-two",
    permissions: [
      { action: "fs.write", resource: "reloaded.txt", effect: "allow" },
      { action: "fs.write", resource: "initial.txt", effect: "deny" },
    ],
  }, null, 2));

  const slice = await h.runCommand("/reload", "Configuration reloaded");
  expect(flat(slice)).toContain("Permission rule:");
  expect(flat(slice)).toContain("Ignored allow");

  // Standing rules: 2 user + 1 local (ignored allow dropped) + 1 flag = 4.
  expect(await h.standingRules()).toBe(4);
  await h.writeProbe("reloaded.txt", "allowed");
  const initialContent = fs.readFileSync(path.join(h.root, "initial.txt"), "utf8");
  await h.writeProbe("initial.txt", "denied");
  expect(fs.readFileSync(path.join(h.root, "initial.txt"), "utf8")).toBe(initialContent);
  await h.writeProbe("local-block.txt", "denied");
  await h.writeProbe("flag-blocked.txt", "denied");

  const lastCall = h.fetchCalls.at(-1)!;
  expect(lastCall.url).toBe("https://two.example/v1/chat/completions");
  expect(lastCall.headers.get("authorization")).toBe("Bearer key-two");
  expect(lastCall.body.model).toBe("model-v2");
});

test("/reload keeps permission rules, model and history unchanged when provider construction fails", async () => {
  const base = {
    protocol: "openai-chat", model: "model-v1", baseURL: "https://one.example/v1", apiKey: "key-one",
    context: { window: 200_000 },
    permissions: [
      { action: "fs.write", resource: "old-only.txt", effect: "allow" },
      { action: "fs.write", resource: "old-two.txt", effect: "allow" },
    ],
  };
  const h = await boot({
    initialSettings: base,
    initialRulesCount: 3, // 2 user + 1 flag
  });
  await h.writeProbe("old-only.txt", "allowed");

  fs.writeFileSync(h.configFile, JSON.stringify({
    ...base,
    model: "model-v2",
    baseURL: "https://two.example/v1",
    permissions: [{ action: "fs.write", resource: "new-only.txt", effect: "allow" }],
  }, null, 2));
  fs.writeFileSync(path.join(h.home, "permissions.local.json"), JSON.stringify({
    permissions: [{ action: "fs.write", resource: "warn-local.txt", effect: "allow" }],
  }));
  providerControl.failBuilds = 1;

  const slice = await h.runCommand("/reload", "Still using the previous settings");
  expect(flat(slice)).toContain("simulated provider build failure");
  expect(flat(slice)).not.toContain("Configuration reloaded");
  expect(flat(slice)).not.toContain("Ignored allow");
  expect(flat(slice)).not.toContain("Permission rule:");

  expect(await h.standingRules()).toBe(3);
  fs.rmSync(path.join(h.root, "old-only.txt"));
  await h.writeProbe("old-only.txt", "allowed"); // old allow rule still active
  await h.writeProbe("flag-blocked.txt", "denied");

  await h.runCommand("after-failed-reload", "reply-");
  const lastCall = h.fetchCalls.at(-1)!;
  expect(lastCall.url).toBe("https://one.example/v1/chat/completions");
  expect(lastCall.body.model).toBe("model-v1");
  expect(lastCall.body.messages.some((m) => m.content === "after-failed-reload")).toBe(true);
});

test("/reload keeps permission rules, model, history and session file unchanged when compaction is cancelled", async () => {
  const settings = {
    protocol: "openai-chat", model: "base-model", baseURL: "https://one.example/v1", apiKey: "key-one",
    context: { window: 200_000 },
    modelTiers: { fast: { model: "fast-v1", contextWindow: 200_000, maxOutputTokens: 4_000 } },
    permissions: [{ action: "fs.write", resource: "keep-old.txt", effect: "allow" }],
  };
  const h = await boot({
    initialSettings: settings,
    initialRulesCount: 2, // 1 user + 1 flag
    sessionFactory: fastSeedFactory(),
  });
  const writer = h.session!;
  await h.writeProbe("keep-old.txt", "allowed");
  const beforeSession = fs.readFileSync(writer.file, "utf8");

  fs.writeFileSync(h.configFile, JSON.stringify({
    ...settings,
    modelTiers: { fast: { model: "fast-v2", contextWindow: 24_000, maxOutputTokens: 4_000 } },
    permissions: [
      { action: "fs.write", resource: "brand-new-1.txt", effect: "allow" },
      { action: "fs.write", resource: "brand-new-2.txt", effect: "allow" },
      { action: "fs.write", resource: "brand-new-3.txt", effect: "allow" },
    ],
  }, null, 2));

  await h.press("/reload", "/reload");
  await h.press("\r", "Compact and switch");
  await h.press("2", IDLE_PLACEHOLDER);
  await h.waitIdle();

  // Session file untouched (no model-selection append, no checkpoint).
  expect(fs.readFileSync(writer.file, "utf8")).toBe(beforeSession);
  expect(await h.standingRules()).toBe(2);
  fs.rmSync(path.join(h.root, "keep-old.txt"));
  await h.writeProbe("keep-old.txt", "allowed");
  await h.writeProbe("flag-blocked.txt", "denied");
  expect(await h.runCommand("/status", /Context usage/)).toMatch(/\/ 200000 tokens/);

  await h.runCommand("after-cancel", "reply-");
  const lastCall = h.fetchCalls.at(-1)!;
  expect(lastCall.body.model).toBe("fast-v1");
  expect(lastCall.url).toBe("https://one.example/v1/chat/completions");
  expect(lastCall.body.messages.some((m) => typeof m.content === "string" && m.content.length === 120_000)).toBe(true);
});

test("/reload keeps permission rules, model and history unchanged when compaction fails", async () => {
  const settings = {
    protocol: "openai-chat", model: "base-model", baseURL: "https://one.example/v1", apiKey: "key-one",
    context: { window: 200_000 },
    modelTiers: { fast: { model: "fast-v1", contextWindow: 200_000, maxOutputTokens: 4_000 } },
    permissions: [{ action: "fs.write", resource: "compact-old.txt", effect: "allow" }],
  };
  const h = await boot({
    initialSettings: settings,
    initialRulesCount: 2,
    sessionFactory: fastSeedFactory(),
  });

  fs.writeFileSync(h.configFile, JSON.stringify({
    ...settings,
    context: { window: 200_000, compact: false },
    modelTiers: { fast: { model: "fast-v2", contextWindow: 24_000, maxOutputTokens: 4_000 } },
    permissions: [
      { action: "fs.write", resource: "never-a.txt", effect: "allow" },
      { action: "fs.write", resource: "never-b.txt", effect: "allow" },
      { action: "fs.write", resource: "never-c.txt", effect: "allow" },
    ],
  }, null, 2));

  const slice = await h.runCommand("/reload", "Still using the previous settings");
  expect(flat(slice)).toContain("Context compaction is disabled");
  expect(flat(slice)).not.toContain("Configuration reloaded");

  expect(await h.standingRules()).toBe(2);
  await h.writeProbe("compact-old.txt", "allowed");
  await h.runCommand("after-compact-failure", "reply-");
  const lastCall = h.fetchCalls.at(-1)!;
  expect(lastCall.body.model).toBe("fast-v1");
  expect(lastCall.body.messages.some((m) => typeof m.content === "string" && m.content.length === 120_000)).toBe(true);
});

test("/reload keeps permission rules when saveModelSelection fails", async () => {
  const base = {
    protocol: "openai-chat", model: "model-v1", baseURL: "https://one.example/v1", apiKey: "key-one",
    context: { window: 200_000 },
    permissions: [{ action: "fs.write", resource: "old-save.txt", effect: "allow" }],
  };
  const h = await boot({
    initialSettings: base,
    initialRulesCount: 2,
    sessionFactory: (root) => {
      return SessionWriter.create({ cwd: root, home: path.join(root, "session-home"), model: "model-v1", version: 1 });
    },
  });
  vi.spyOn(h.session!, "appendModelSelection").mockReturnValue(new Error("simulated disk full"));

  fs.writeFileSync(h.configFile, JSON.stringify({
    ...base,
    model: "model-v2",
    permissions: [
      { action: "fs.write", resource: "new-save-a.txt", effect: "allow" },
      { action: "fs.write", resource: "new-save-b.txt", effect: "allow" },
    ],
  }, null, 2));

  const slice = await h.runCommand("/reload", "Still using the previous settings");
  expect(flat(slice)).toContain("Could not save model selection");
  expect(flat(slice)).not.toContain("Configuration reloaded");

  expect(await h.standingRules()).toBe(2);
  await h.writeProbe("old-save.txt", "allowed");
  await h.runCommand("after-save-failure", "reply-");
  expect(h.fetchCalls.at(-1)!.body.model).toBe("model-v1");
});

test("/config applies permissions immediately, preserves flagRules and session grants, and cleans mode:auto on disk", async () => {
  const base = {
    protocol: "openai-chat", model: "cfg-v1", baseURL: "https://cfg.example/v1", apiKey: "cfg-key",
    context: { window: 200_000 },
    permissions: [{ action: "fs.write", resource: "old-cfg.txt", effect: "allow" }],
    webSearch: false,
  };
  const h = await boot({ initialSettings: base, initialRulesCount: 2 });

  // Create an in-memory session grant via approval panel (ask rule for grant-ok.txt).
  fs.writeFileSync(h.configFile, JSON.stringify({
    ...base,
    permissions: [
      { action: "fs.write", resource: "old-cfg.txt", effect: "allow" },
      { action: "fs.write", resource: "grant-ok.txt", effect: "ask" },
    ],
  }, null, 2));
  await h.runCommand("/reload", "Configuration reloaded");
  expect(await h.standingRules()).toBe(3);

  await h.waitIdle();
  const grantStart = h.output().length;
  h.stdin.write("write-file grant-ok.txt");
  await vi.waitFor(() => expect(flat(h.plainSince(grantStart))).toContain("write-file grant-ok.txt"), { timeout: 15_000 });
  h.stdin.write("\r");
  await vi.waitFor(() => expect(flat(h.plainSince(grantStart))).toContain("Waiting for approval"), { timeout: 15_000 });
  await h.press("2", "Confirm");
  await h.press("1", IDLE_PLACEHOLDER);
  await h.waitIdle();
  expect(fs.existsSync(path.join(h.root, "grant-ok.txt"))).toBe(true);
  expect(flat(await h.runCommand("/status", /Session grants:/))).toContain("Session grants:");

  // Externally edit config.json with mode:"auto" + new permissions + unedited fields.
  fs.writeFileSync(h.configFile, JSON.stringify({
    ...base,
    model: "cfg-v2",
    mode: "auto",
    maxOutputTokens: 8192,
    permissions: [
      { action: "fs.write", resource: "cfg-new.txt", effect: "allow" },
      { action: "fs.write", resource: "old-cfg.txt", effect: "deny" },
    ],
  }, null, 2));

  const saveStart = h.output().length;
  await h.runCommand("/config maxOutputTokens", "Config · maxOutputTokens", { idleAfter: false });
  await h.press("\r", "maxOutputTokens >");
  await h.press("16000", "16000");
  await h.press("\r", "Config · maxOutputTokens  16000");
  await h.press("\x13", "Configuration saved and applied");
  await h.waitIdle();
  const saveSlice = h.plainSince(saveStart);
  expect(flat(saveSlice)).toContain('Ignored and removed invalid persistent mode "auto"');
  expect(flat(saveSlice)).not.toContain("Could not save configuration");

  const saved = JSON.parse(fs.readFileSync(h.configFile, "utf8")) as Record<string, unknown>;
  expect("mode" in saved).toBe(false);
  expect(saved.maxOutputTokens).toBe(16_000);
  expect(saved.webSearch).toBe(false);
  expect(saved.model).toBe("cfg-v2");
  expect(saved.permissions).toEqual([
    { action: "fs.write", resource: "cfg-new.txt", effect: "allow" },
    { action: "fs.write", resource: "old-cfg.txt", effect: "deny" },
  ]);

  // permissionRules.current updated immediately without /reload (same count 3, different rules).
  expect(await h.standingRules()).toBe(3);
  await h.writeProbe("cfg-new.txt", "allowed");
  await h.writeProbe("old-cfg.txt", "denied");
  await h.writeProbe("flag-blocked.txt", "denied");

  // In-memory grants preserved: grant-ok.txt still allowed without an approval prompt.
  await h.writeProbe("grant-ok.txt", "allowed");

  await h.runCommand("ping-after-config", "reply-");
  expect(h.fetchCalls.at(-1)!.body.model).toBe("cfg-v2");
});

test("/config keeps previous model and permission rules when saveModelSelection fails after write", async () => {
  const base = {
    protocol: "openai-chat", model: "cfg-v1", baseURL: "https://cfg.example/v1", apiKey: "cfg-key",
    context: { window: 200_000 },
    permissions: [{ action: "fs.write", resource: "old-keep.txt", effect: "allow" }],
  };
  const h = await boot({
    initialSettings: base,
    initialRulesCount: 2,
    sessionFactory: (root) =>
      SessionWriter.create({ cwd: root, home: path.join(root, "session-home"), model: "cfg-v1", version: 1 }),
  });
  vi.spyOn(h.session!, "appendModelSelection").mockReturnValue(new Error("simulated disk full"));

  fs.writeFileSync(h.configFile, JSON.stringify({
    ...base,
    model: "cfg-v2",
    mode: "auto",
    permissions: [
      { action: "fs.write", resource: "cfg-rule-a.txt", effect: "allow" },
      { action: "fs.write", resource: "cfg-rule-b.txt", effect: "allow" },
      { action: "fs.write", resource: "cfg-rule-c.txt", effect: "allow" },
    ],
  }, null, 2));

  const before = h.output().length;
  await h.runCommand("/config", "Config · model", { idleAfter: false });
  await h.press("\x13", "Configuration saved. The running session kept its previous model and permission rules.");
  await h.waitIdle();
  const slice = h.plainSince(before);
  expect(flat(slice)).not.toContain("Configuration saved and applied");
  // Disk write succeeded, so the mode:"auto" cleanup did happen and its notice is truthful.
  expect(flat(slice)).toContain('Ignored and removed invalid persistent mode "auto"');

  // Disk has the written model/permissions (existing beforeApply semantics)...
  const onDisk = JSON.parse(fs.readFileSync(h.configFile, "utf8")) as Record<string, unknown>;
  expect(onDisk.model).toBe("cfg-v2");
  expect("mode" in onDisk).toBe(false);
  // ...but running session kept old model and old permission rules.
  expect(await h.standingRules()).toBe(2);
  await h.writeProbe("old-keep.txt", "allowed");
  await h.writeProbe("flag-blocked.txt", "denied");
  await h.runCommand("ping-old-model", "reply-");
  expect(h.fetchCalls.at(-1)!.body.model).toBe("cfg-v1");
});

test("/config compaction cancel leaves mode:auto file untouched and emits no cleanup notice", async () => {
  const settings = {
    protocol: "openai-chat", model: "base-model", baseURL: "https://one.example/v1", apiKey: "key-one",
    context: { window: 200_000 },
    modelTiers: { fast: { model: "fast-v1", contextWindow: 200_000, maxOutputTokens: 4_000 } },
    permissions: [{ action: "fs.write", resource: "save-old.txt", effect: "allow" }],
  };
  const h = await boot({
    initialSettings: settings,
    initialRulesCount: 2,
    sessionFactory: fastSeedFactory(),
  });

  fs.writeFileSync(h.configFile, JSON.stringify({
    ...settings,
    mode: "auto",
    modelTiers: { fast: { model: "fast-v2", contextWindow: 24_000, maxOutputTokens: 4_000 } },
    permissions: [
      { action: "fs.write", resource: "never-save-a.txt", effect: "allow" },
      { action: "fs.write", resource: "never-save-b.txt", effect: "allow" },
      { action: "fs.write", resource: "never-save-c.txt", effect: "allow" },
    ],
  }, null, 2));
  const beforeDisk = fs.readFileSync(h.configFile, "utf8");
  expect((JSON.parse(beforeDisk) as Record<string, unknown>).mode).toBe("auto");

  const start = h.output().length;
  await h.runCommand("/config maxOutputTokens", "Config · maxOutputTokens", { idleAfter: false });
  await h.press("\x13", "Compact and switch");
  await h.press("2", "Config · maxOutputTokens");
  await h.press("\x1b", IDLE_PLACEHOLDER);
  await h.waitIdle();

  const slice = h.plainSince(start);
  expect(flat(slice)).not.toContain("Ignored and removed");
  expect(flat(slice)).not.toContain("Configuration saved and applied");
  expect(flat(slice)).not.toContain("Could not save configuration");
  expect(fs.readFileSync(h.configFile, "utf8")).toBe(beforeDisk);
  expect(await h.standingRules()).toBe(2);
  await h.runCommand("after-cancel-save", "reply-");
  expect(h.fetchCalls.at(-1)!.body.model).toBe("fast-v1");
});

test("/config failed write after external concurrent edit emits no mode:auto cleanup notice", async () => {
  const base = {
    protocol: "openai-chat", model: "cfg-v1", baseURL: "https://cfg.example/v1", apiKey: "cfg-key",
    context: { window: 200_000 },
    permissions: [{ action: "fs.write", resource: "keep-concurrent.txt", effect: "allow" }],
  };
  const h = await boot({ initialSettings: base, initialRulesCount: 2 });
  fs.writeFileSync(h.configFile, JSON.stringify({ ...base, mode: "auto" }, null, 2));

  await h.runCommand("/config maxOutputTokens", "Config · maxOutputTokens", { idleAfter: false });
  // External edit after editor opened makes writeSettingsDocument's optimistic check fail.
  fs.writeFileSync(h.configFile, JSON.stringify({ ...base, mode: "auto", maxOutputTokens: 4321 }, null, 2));
  const concurrentDisk = fs.readFileSync(h.configFile, "utf8");

  const start = h.output().length;
  await h.press("\x13", "Could not save configuration");
  await vi.waitFor(() => expect(flat(h.plainSince(start))).toContain("config.json changed"), { timeout: 20_000 });
  await h.press("\x1b", IDLE_PLACEHOLDER);
  await h.waitIdle();

  const slice = h.plainSince(start);
  expect(flat(slice)).not.toContain("Ignored and removed");
  expect(flat(slice)).not.toContain("Configuration saved and applied");
  expect(fs.readFileSync(h.configFile, "utf8")).toBe(concurrentDisk);
  expect(await h.standingRules()).toBe(2);
});

test("/config rejects invalid number staging input inline without save error lines in <Static>", async () => {
  const base = {
    protocol: "openai-chat", model: "cfg-v1", baseURL: "https://cfg.example/v1", apiKey: "cfg-key",
    permissions: [],
  };
  const h = await boot({ initialSettings: base, initialRulesCount: 1 });
  const original = fs.readFileSync(h.configFile, "utf8");

  await h.runCommand("/config maxOutputTokens", "Config · maxOutputTokens", { idleAfter: false });
  const start = h.output().length;
  await h.press("\r", "maxOutputTokens >");
  await h.press("not-a-number", "not-a-number");
  await h.press("\r", "Invalid maxOutputTokens: enter a positive integer");
  expect(flat(h.plainSince(start))).not.toContain("Could not save configuration");
  // Press Ctrl+S while still editing must not save a corrupt draft or push save errors.
  h.stdin.write("\x13");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(flat(h.plainSince(start))).not.toContain("Could not save configuration");
  expect(fs.readFileSync(h.configFile, "utf8")).toBe(original);

  await h.press("\x1b", "Config · maxOutputTokens");
  await h.press("\x1b", IDLE_PLACEHOLDER);
  expect(fs.readFileSync(h.configFile, "utf8")).toBe(original);
});

test("/reload rebuilds the provider when only imageInput changes", async () => {
  const base = {
    protocol: "openai-chat", model: "vision-model", baseURL: "https://vision.example/v1", apiKey: "vision-key",
    context: { window: 200_000 }, imageInput: false,
    permissions: [],
  };
  const seedMessages: Message[] = [
    { role: "user", content: "look at this" },
    { role: "assistant", content: "", toolCalls: [{ id: "img-1", name: "view_image", arguments: '{"path":"pic.png"}' }] },
    {
      role: "tool", toolCallId: "img-1", content: "image bytes attached",
      images: [{ type: "image", ref: { id: "a".repeat(64), mediaType: "image/png", bytes: 4096, width: 1024, height: 1024 } }],
    },
    { role: "assistant", content: "I saw the image" },
  ];
  const h = await boot({ initialSettings: base, initialRulesCount: 1, seedMessages });

  const readContextUsed = async () => {
    const slice = await h.runCommand("/status", /Context usage \(estimated\):/);
    const match = /Context usage \(estimated\): (\d+) \/ (\d+) tokens/.exec(slice);
    expect(match).not.toBeNull();
    return Number(match![1]);
  };

  const withoutImages = await readContextUsed();

  fs.writeFileSync(h.configFile, JSON.stringify({ ...base, imageInput: true }, null, 2));
  await h.runCommand("/reload", "Configuration reloaded");
  const withImages = await readContextUsed();
  expect(withImages).toBeGreaterThan(withoutImages + 500);

  fs.writeFileSync(h.configFile, JSON.stringify({ ...base, imageInput: false }, null, 2));
  await h.runCommand("/reload", "Configuration reloaded");
  const backWithoutImages = await readContextUsed();
  expect(backWithoutImages).toBeLessThan(withImages - 500);
  expect(Math.abs(backWithoutImages - withoutImages)).toBeLessThan(250);
});
