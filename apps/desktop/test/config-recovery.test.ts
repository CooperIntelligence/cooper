import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseSettings, userConfigFile, writeSettingsDocument } from "@cooper/host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopConnection } from "../src/connection.js";
import { registerConfigOpenIpc, type ConfigShell } from "../src/config-ipc.js";
import { createTrustedHandle } from "../src/ipc-guard.js";
import type { ConnectionStatus } from "../src/ipc.js";

const input = {
  protocol: "openai-chat",
  baseURL: "https://gateway.example/v1",
  model: "model-v1",
  apiKey: "sk-config-recovery-secret-123456",
} as const;

let directory: string;
let home: string;
let file: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "cooper-config-recovery-"));
  home = path.join(directory, ".cooper");
  await mkdir(home, { recursive: true });
  file = path.join(home, "config.json");
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe("connection status recovery projections", () => {
  it("surfaces settingsWarnings from parse and resolveConfig without exposing apiKey", async () => {
    delete process.env.COOPER_TEST_MISSING_TAVILY_ENV_9911;
    await writeFile(file, JSON.stringify({
      ...input,
      env: { COOPER_BASE_URL: "https://legacy.example" },
      customTypoKey: 1,
      webSearch: { provider: "tavily", apiKeyEnv: "COOPER_TEST_MISSING_TAVILY_ENV_9911" },
    }));
    const status = new DesktopConnection(home).read();
    expect(status.kind).toBe("ready");
    if (status.kind !== "ready") return;
    expect(status.settingsWarnings.some((w) => w.includes("unknown setting \"customTypoKey\""))).toBe(true);
    expect(status.settingsWarnings.some((w) => w.includes('"env" is no longer supported'))).toBe(true);
    expect(status.settingsWarnings.some((w) => w.includes("Web search is disabled"))).toBe(true);
    expect(JSON.stringify(status)).not.toContain(input.apiKey);
  });

  it("keeps settingsWarnings on incomplete and schema-failing auxiliary references", async () => {
    await writeFile(file, JSON.stringify({
      baseURL: input.baseURL,
      apiKey: input.apiKey,
      unknownNestedHint: "ignored",
      auxiliary: { connections: { helper: { protocol: "openai-chat", baseURL: input.baseURL, apiKey: input.apiKey } } },
    }));
    const incomplete = new DesktopConnection(home).read();
    expect(incomplete.kind).toBe("incomplete");
    expect(JSON.stringify(incomplete)).not.toContain(input.apiKey);
    if (incomplete.kind !== "incomplete") return;
    expect(incomplete.settingsWarnings.some((w) => w.includes("unknown setting"))).toBe(true);
    expect(incomplete.hasKey).toBe(true);

    // Valid JSON object that fails schema on a field the form can fix.
    await writeFile(file, JSON.stringify({ ...input, model: "" }));
    const invalid = new DesktopConnection(home).read();
    expect(invalid.kind).toBe("invalid-schema");
    if (invalid.kind !== "invalid-schema") throw new Error("Expected invalid-schema status");
    expect(invalid.hasKey).toBe(true);
    expect(invalid.fields.protocol).toBe(input.protocol);
    expect(invalid.fields.baseURL).toBe(input.baseURL);
    expect(invalid.issues.some((issue) => issue.path === "model")).toBe(true);
    expect(JSON.stringify(invalid)).not.toContain(input.apiKey);
  });

  it("never leaks SyntaxError.message, source snippets, or tokens for invalid-json (including root non-object)", async () => {
    const token = "sk-live-SUPERSECRETTOKEN-774411";
    const malformed = `{"protocol":"openai-chat","apiKey":"${token}","baseURL":"https://example.com/v1", "broken": ${token} }`;
    await writeFile(file, malformed);
    let nativeMessage = "";
    try { JSON.parse(malformed); } catch (error) { nativeMessage = (error as Error).message; }
    expect(nativeMessage.length).toBeGreaterThan(0);

    const status = new DesktopConnection(home).read();
    expect(status.kind).toBe("invalid-json");
    if (status.kind !== "invalid-json") return;
    expect(status.reason).toBe("syntax");
    expect(status.file).toBe(file);
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain("SUPERSECRETTOKEN");
    expect(serialized).not.toContain(nativeMessage);
    expect(status).not.toHaveProperty("raw");
    expect(status).not.toHaveProperty("contents");
    expect(await readFile(file, "utf8")).toBe(malformed);

    const arrayToken = "sk-array-SECRET-556677";
    await writeFile(file, JSON.stringify([{ apiKey: arrayToken }]));
    const nonObject = new DesktopConnection(home).read();
    expect(nonObject.kind).toBe("invalid-json");
    if (nonObject.kind !== "invalid-json") return;
    expect(nonObject.reason).toBe("not-object");
    expect(JSON.stringify(nonObject)).not.toContain(arrayToken);
  });

  it("prefills non-secret fields on invalid-schema, scrubs secret-like keys, and saves a corrected form cleanly", async () => {
    const secret = "sk-EMBEDDED-IN-UNKNOWN-KEY-998877";
    await writeFile(file, JSON.stringify({
      ...input,
      apiKey: secret,
      model: "prefill-model",
      context: { window: "not-a-number" },
      modelTiers: { [secret]: { model: "x" } },
      mode: "plan",
    }));
    const connection = new DesktopConnection(home);
    const status = connection.read();
    expect(status.kind).toBe("invalid-schema");
    if (status.kind !== "invalid-schema") return;
    expect(status.hasKey).toBe(true);
    expect(status.fields).toMatchObject({ protocol: input.protocol, baseURL: input.baseURL, model: "prefill-model" });
    expect(status.issues.some((issue) => issue.path === "context.window")).toBe(true);
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain(secret);
    expect(serialized).toContain("[redacted]");

    // External fix of non-form field + form correction of model, retaining saved key host-side.
    await writeFile(file, JSON.stringify({ ...input, model: "", mode: "plan" }));
    const formFix = connection.read();
    expect(formFix.kind).toBe("invalid-schema");
    if (formFix.kind !== "invalid-schema") return;
    const { document, values } = connection.prepare(formFix.revision, {
      protocol: input.protocol, baseURL: input.baseURL, model: "fixed-model",
    });
    writeSettingsDocument(document, values);
    const onDisk = JSON.parse(await readFile(file, "utf8"));
    expect(onDisk.model).toBe("fixed-model");
    expect(onDisk.apiKey).toBe(input.apiKey);
    expect(onDisk.mode).toBe("plan");
    expect(parseSettings(onDisk, file).settings?.model).toBe("fixed-model");
    expect(connection.read().kind).toBe("ready");

    // Non-form schema error fixed externally can be saved from the prefilled form afterwards.
    await writeFile(file, JSON.stringify({ ...input, context: { window: -1 } }));
    const contextBroken = connection.read();
    expect(contextBroken.kind).toBe("invalid-schema");
    if (contextBroken.kind !== "invalid-schema") return;
    expect(contextBroken.issues.some((issue) => issue.path.startsWith("context.window"))).toBe(true);
  });

  it("redacts apiKey values from prepare() validation errors too", async () => {
    const secret = "sk-PREPARE-LEAK-CHECK-445566";
    await writeFile(file, JSON.stringify({
      ...input,
      apiKey: secret,
      context: { window: "bad" },
      modelTiers: { [secret]: {} },
    }));
    const connection = new DesktopConnection(home);
    const status = connection.read();
    expect(status.kind).toBe("invalid-schema");
    if (status.kind !== "invalid-schema") return;
    let caught: unknown;
    try {
      connection.prepare(status.revision, { ...input, model: "another-model" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain(secret);
  });

  it("keeps short apiKey values from masking enum options or type names, while still hiding key-name leaks", async () => {
    for (const shortKey of ["pro", "fast"]) {
      await writeFile(file, JSON.stringify({
        ...input,
        apiKey: shortKey,
        defaultTier: "not-a-tier",
        modelTiers: { fast: { model: "ok", contextWindow: "bad-type" } },
      }));
      const status = new DesktopConnection(home).read();
      expect(status.kind).toBe("invalid-schema");
      if (status.kind !== "invalid-schema") throw new Error("Expected invalid-schema");
      const tierIssue = status.issues.find((issue) => issue.path === "defaultTier");
      expect(tierIssue).toBeDefined();
      expect(tierIssue!.message).toContain("fast");
      expect(tierIssue!.message).toContain("pro");
      expect(tierIssue!.message).not.toContain("[redacted]");
      // Path modelTiers.fast.contextWindow keeps "fast" in path even when apiKey is "fast".
      expect(status.issues.some((issue) => issue.path === "modelTiers.fast.contextWindow")).toBe(true);
    }

    await writeFile(file, JSON.stringify({
      ...input,
      apiKey: "string",
      context: { window: "not-a-number" },
    }));
    const typeStatus = new DesktopConnection(home).read();
    expect(typeStatus.kind).toBe("invalid-schema");
    if (typeStatus.kind !== "invalid-schema") throw new Error("Expected invalid-schema");
    const windowIssue = typeStatus.issues.find((issue) => issue.path === "context.window");
    expect(windowIssue?.message).toBe("Invalid input: expected number, received string");

    // A short secret used as an unknown key name is masked only in the key-list/path parts,
    // in both ConnectionStatus issues and prepare() thrown messages.
    await writeFile(file, JSON.stringify({
      ...input,
      apiKey: "q7x",
      modelTiers: { q7x: { model: "m" } },
    }));
    const conn = new DesktopConnection(home);
    const keyStatus = conn.read();
    expect(keyStatus.kind).toBe("invalid-schema");
    if (keyStatus.kind !== "invalid-schema") throw new Error("Expected invalid-schema");
    expect(JSON.stringify(keyStatus.issues)).not.toContain("q7x");
    expect(JSON.stringify(keyStatus.issues)).toContain('Unrecognized key: \\"[redacted]\\"');
    let prepareError = "";
    try {
      conn.prepare(keyStatus.revision, { ...input, apiKey: "q7x", model: "other-model" });
    } catch (error) {
      prepareError = (error as Error).message;
    }
    expect(prepareError).not.toContain("q7x");
    expect(prepareError).toContain('Unrecognized key: "[redacted]"');

    // >=8 character real keys are fully redacted in both path and message.
    await writeFile(file, JSON.stringify({
      ...input,
      apiKey: "realSecretKey123",
      auxiliary: {
        connections: { realSecretKey123: { protocol: "openai-chat", baseURL: 123, apiKey: "auxRealSecret999" } },
      },
    }));
    const pathSecretStatus = new DesktopConnection(home).read();
    expect(pathSecretStatus.kind).toBe("invalid-schema");
    expect(JSON.stringify(pathSecretStatus)).not.toContain("realSecretKey123");
    expect(JSON.stringify(pathSecretStatus)).not.toContain("auxRealSecret999");

  });

  it("classifies cross-field resolveConfig baseURL failures as invalid-schema without leaking apiKey", async () => {
    await writeFile(file, JSON.stringify({ ...input, baseURL: "not-a-url" }));
    const status = new DesktopConnection(home).read();
    expect(status.kind).toBe("invalid-schema");
    if (status.kind !== "invalid-schema") throw new Error("Expected invalid-schema status");
    expect(status.issues.some((issue) => issue.path === "baseURL")).toBe(true);
    expect(status.fields.baseURL).toBe("not-a-url");
    expect(JSON.stringify(status)).not.toContain(input.apiKey);
  });

  it("masks <8 secrets in dynamic connection path segments, invalid record keys, and unescaped unknown-key names", async () => {
    const baseConnection = { ...input };
    const scenarios: {
      label: string;
      secret: string;
      extra: Record<string, unknown>;
      expectMessageExact?: string;
      expectPathExact?: string;
      inputWithNewKey?: Record<string, unknown>;
    }[] = [
      {
        label: "short secret equal to connection name in path segment",
        secret: "q7x9",
        extra: { auxiliary: { connections: { q7x9: { protocol: "openai-chat", baseURL: 123, apiKey: "q7x9" } } } },
      },
      {
        label: "short secret with punctuation as invalid record key",
        secret: "q!",
        extra: { auxiliary: { connections: { "q!": { protocol: "openai-chat", baseURL: "https://ok.example/v1", apiKey: "other" } } } },
      },
      {
        label: "short secret containing double quote as unknown modelTiers key",
        secret: 'a"b',
        extra: { modelTiers: { 'a"b': { model: "x" } } },
        expectMessageExact: 'Unrecognized key: "[redacted]"',
      },
      {
        label: "short secret containing backslash as unknown modelTiers key",
        secret: "a\\b",
        extra: { modelTiers: { "a\\b": { model: "x" } } },
        expectMessageExact: 'Unrecognized key: "[redacted]"',
      },
      {
        label: "short secret containing dot as connection name",
        secret: "a.b",
        extra: { auxiliary: { connections: { "a.b": { protocol: "openai-chat", baseURL: 123 } } } },
      },
      {
        label: "short secret in unknown auxiliary connection reference",
        secret: "q9!",
        extra: { auxiliary: { tasks: { title: { model: { model: "m", connection: "q9!" } } } } },
      },
    ];

    for (const s of scenarios) {
      // Use raw string .includes checks on issue.path / issue.message / prepare Error.message
      // (never JSON.stringify, which would escape quotes/backslashes and cause false negatives).
      await writeFile(file, JSON.stringify({ ...baseConnection, apiKey: s.secret, ...s.extra }));
      const connection = new DesktopConnection(home);
      const status = connection.read();
      expect(status.kind, s.label).toBe("invalid-schema");
      if (status.kind !== "invalid-schema") throw new Error("Expected invalid-schema status");
      expect(status.issues.length, s.label).toBeGreaterThan(0);
      for (const issue of status.issues) {
        expect(issue.path.includes(s.secret), `${s.label} path leaked secret: ${issue.path}`).toBe(false);
        expect(issue.message.includes(s.secret), `${s.label} message leaked secret: ${issue.message}`).toBe(false);
      }
      if (s.expectMessageExact) {
        expect(status.issues.some((i) => i.message === s.expectMessageExact), s.label).toBe(true);
      }

      let prepareMessage = "";
      try {
        connection.prepare(status.revision, {
          protocol: input.protocol,
          baseURL: input.baseURL,
          model: "edited-model",
          apiKey: s.secret,
        });
      } catch (error) {
        prepareMessage = (error as Error).message;
      }
      expect(prepareMessage, `${s.label} prepare threw an error`).not.toBe("");
      expect(prepareMessage.includes(s.secret), `${s.label} prepare message leaked secret: ${prepareMessage}`).toBe(false);
    }
  });
});

describe("closed-enum config open IPC, trusted sender guard, and read-only reload IPC", () => {
  function makeIpc(homeDir: string | undefined, shell: ConfigShell) {
    const pageUrl = pathToFileURL(path.join(os.tmpdir(), "cooper-desktop-test-index.html")).href;
    const mainFrame = { url: pageUrl };
    const webContents = { mainFrame };
    let destroyed = false;
    const listeners = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const fakeIpcMain = {
      handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) {
        listeners.set(channel, listener);
      },
    };
    const fakeWindow = { isDestroyed: () => destroyed, webContents };
    const handle = createTrustedHandle(
      fakeIpcMain as unknown as Parameters<typeof createTrustedHandle>[0],
      fakeWindow as unknown as Parameters<typeof createTrustedHandle>[1],
      pageUrl,
    );
    registerConfigOpenIpc(handle, shell, homeDir);
    const connection = new DesktopConnection(homeDir);
    handle("cooper:config", () => connection.read());

    const validEvent = () => ({ sender: webContents, senderFrame: mainFrame });
    const invoke = async (channel: string, event: unknown, ...args: unknown[]) => listeners.get(channel)!(event, ...args);
    return {
      pageUrl, mainFrame, webContents, validEvent, invoke,
      setDestroyed(value: boolean) { destroyed = value; },
      connection,
    };
  }

  it("rejects arbitrary paths, unknown enums, extra keys, and untrusted senders/frames without calling shell", async () => {
    const shell = { openPath: vi.fn(async () => ""), showItemInFolder: vi.fn() };
    const ipc = makeIpc(home, shell);

    const badPayloads: unknown[] = [
      file,
      "/etc/passwd",
      "C:\\Windows\\System32\\drivers\\etc\\hosts",
      "",
      null,
      undefined,
      42,
      ["config-file"],
      { target: file, action: "open" },
      { target: "config-file", action: "open", path: file },
      { target: "config-file", action: "open", home: directory },
      { target: "config-file", action: "delete" },
      { target: "config-dir", action: "reveal" },
      { target: "config-dir", action: "open", extra: 1 },
      { target: "config-file" },
      { action: "open" },
      {},
    ];
    for (const payload of badPayloads) {
      await expect(async () => { await ipc.invoke("cooper:config-open", ipc.validEvent(), payload); })
        .rejects.toThrow(/Invalid configuration target/);
    }

    // Sender / frame / URL / destroyed-window checks (same guard main.ts uses).
    await expect(async () => {
      await ipc.invoke("cooper:config-open", { sender: {}, senderFrame: ipc.mainFrame }, { target: "config-file", action: "open" });
    }).rejects.toThrow("Untrusted desktop request.");
    await expect(async () => {
      await ipc.invoke("cooper:config-open", { sender: ipc.webContents, senderFrame: { url: ipc.pageUrl } }, { target: "config-file", action: "open" });
    }).rejects.toThrow("Untrusted desktop request.");
    const savedUrl = ipc.mainFrame.url;
    ipc.mainFrame.url = "file:///tmp/evil.html";
    await expect(async () => {
      await ipc.invoke("cooper:config-open", ipc.validEvent(), { target: "config-file", action: "open" });
    }).rejects.toThrow("Untrusted desktop request.");
    ipc.mainFrame.url = savedUrl;
    ipc.setDestroyed(true);
    await expect(async () => {
      await ipc.invoke("cooper:config-open", ipc.validEvent(), { target: "config-file", action: "open" });
    }).rejects.toThrow("Untrusted desktop request.");
    ipc.setDestroyed(false);

    expect(shell.openPath).not.toHaveBeenCalled();
    expect(shell.showItemInFolder).not.toHaveBeenCalled();

    // Renderer-supplied home or path never changes resolution even when valid request is sent by trusted frame:
    await writeFile(file, JSON.stringify(input));
    await ipc.invoke("cooper:config-open", ipc.validEvent(), { target: "config-file", action: "open" });
    expect(shell.openPath).toHaveBeenCalledTimes(1);
    expect(shell.openPath).toHaveBeenLastCalledWith(file);

    await ipc.invoke("cooper:config-open", ipc.validEvent(), { target: "config-dir", action: "open" });
    expect(shell.openPath).toHaveBeenLastCalledWith(home);

    await ipc.invoke("cooper:config-open", ipc.validEvent(), { target: "config-file", action: "reveal" });
    expect(shell.showItemInFolder).toHaveBeenCalledTimes(1);
    expect(shell.showItemInFolder).toHaveBeenLastCalledWith(file);

    // When config.json does not exist yet, open falls back to directory without creating config.json.
    await rm(file);
    shell.openPath.mockClear();
    await ipc.invoke("cooper:config-open", ipc.validEvent(), { target: "config-file", action: "open" });
    expect(shell.openPath).toHaveBeenCalledWith(home);
    expect(existsSync(file)).toBe(false);
  });

  it("reload IPC recovers invalid-json -> invalid-schema -> ready read-only (mtime and bytes unchanged)", async () => {
    const shell = { openPath: vi.fn(async () => ""), showItemInFolder: vi.fn() };
    const ipc = makeIpc(home, shell);
    const token = "sk-RELOAD-DOES-NOT-LEAK-112233";
    const past = new Date("2026-01-01T00:00:00.000Z");

    const pin = async (text: string) => {
      await writeFile(file, text, "utf8");
      await utimes(file, past, past);
    };
    const expectUnchanged = async (expected: string) => {
      expect(await readFile(file, "utf8")).toBe(expected);
      expect((await stat(file)).mtimeMs).toBe(past.getTime());
    };

    const badJson = `{"protocol":"openai-chat","apiKey":"${token}","model":`;
    await pin(badJson);
    const s1 = (await ipc.invoke("cooper:config", ipc.validEvent())) as ConnectionStatus;
    expect(s1.kind).toBe("invalid-json");
    expect(JSON.stringify(s1)).not.toContain(token);
    await expectUnchanged(badJson);
    // Reading during invalid-json never sets up a valid prepare revision.
    expect(() => ipc.connection.prepare("anything", input)).toThrow(/Reopen/);

    const schemaBad = JSON.stringify({ ...input, apiKey: token, model: "" });
    await pin(schemaBad);
    const s2 = (await ipc.invoke("cooper:config", ipc.validEvent())) as ConnectionStatus;
    expect(s2.kind).toBe("invalid-schema");
    expect(JSON.stringify(s2)).not.toContain(token);
    await expectUnchanged(schemaBad);

    const readyJson = JSON.stringify({ ...input, apiKey: token });
    await pin(readyJson);
    const s3 = (await ipc.invoke("cooper:config", ipc.validEvent())) as ConnectionStatus;
    expect(s3.kind).toBe("ready");
    expect(s3.file).toBe(userConfigFile(home));
    expect(JSON.stringify(s3)).not.toContain(token);
    await expectUnchanged(readyJson);
  });
});

describe("adjacency-slot secret scrubbing on raw strings", () => {
  function assertIssuesClean(issues: readonly { path: string; message: string }[], secrets: readonly string[]): void {
    expect(issues.length).toBeGreaterThan(0);
    for (const issue of issues) {
      for (const secret of secrets) {
        expect(issue.path.includes(secret), `path leaked ${JSON.stringify(secret)}: ${issue.path}`).toBe(false);
        expect(issue.message.includes(secret), `message leaked ${JSON.stringify(secret)}: ${issue.message}`).toBe(false);
      }
    }
  }

  function assertPrepareClean(connection: DesktopConnection, revision: string, secrets: readonly string[], inputPatch: Record<string, unknown> = {}): void {
    let prepareMessage = "";
    try {
      connection.prepare(revision, { ...input, ...inputPatch });
    } catch (error) {
      prepareMessage = (error as Error).message;
    }
    expect(prepareMessage.length).toBeGreaterThan(0);
    for (const secret of secrets) {
      expect(prepareMessage.includes(secret), `prepare message leaked ${JSON.stringify(secret)}: ${prepareMessage}`).toBe(false);
    }
  }

  it("scrubs '; ' inside key names and second list items without span truncation", async () => {
    const cases: { secret: string; secretsToCheck: string[]; cfg: Record<string, unknown> }[] = [
      {
        secret: "a; b",
        secretsToCheck: ["a; b"],
        cfg: { ...input, apiKey: "a; b", modelTiers: { "a; b": { model: "x" } } },
      },
      {
        secret: "x; y",
        secretsToCheck: ["x; y"],
        cfg: { ...input, apiKey: "x; y", modelTiers: { "x; y": { model: "x" } } },
      },
      {
        secret: "q7x9",
        secretsToCheck: ["q7x9"],
        cfg: { ...input, apiKey: "q7x9", modelTiers: { "x; y": { model: "x" }, q7x9: { model: "x" } } },
      },
    ];
    for (const c of cases) {
      await writeFile(file, JSON.stringify(c.cfg));
      const connection = new DesktopConnection(home);
      const status = connection.read();
      expect(status.kind).toBe("invalid-schema");
      if (status.kind !== "invalid-schema") throw new Error("Expected invalid-schema");
      assertIssuesClean(status.issues, c.secretsToCheck);
      assertPrepareClean(connection, status.revision, c.secretsToCheck);
      // Where all keys redacted cleanly, no raw leftover separator half-keys appear:
      for (const s of c.secretsToCheck) {
        expect(status.issues.every((i) => !i.message.includes(s))).toBe(true);
      }
    }
  });

  it("scrubs connection names containing space, double quote, or colon+space", async () => {
    for (const secret of ["a b", 'a"b', "a: b", "a\nb"]) {
      await writeFile(file, JSON.stringify({
        ...input,
        apiKey: secret,
        auxiliary: {
          connections: { [secret]: { protocol: "openai-chat", baseURL: "https://ok.example/v1", apiKey: "other-long-value" } },
        },
        model: 123,
      }));
      const connection = new DesktopConnection(home);
      const status = connection.read();
      expect(status.kind, secret).toBe("invalid-schema");
      if (status.kind !== "invalid-schema") throw new Error("Expected invalid-schema");
      assertIssuesClean(status.issues, [secret]);
      assertPrepareClean(connection, status.revision, [secret]);
    }
  });

  it("scrubs short secret keys in ConnectionStatus warnings across slots without masking ordinary words", async () => {
    await writeFile(file, JSON.stringify({
      ...input,
      apiKey: "mytoken",
      mytoken: 1,
      modelTiers: { sera: { model: "m" } },
      webSearch: { provider: "tavily", apiKeyEnv: "COOPER_TEST_ABSENT_TAVILY_SLOT_777" },
    }));
    delete process.env.COOPER_TEST_ABSENT_TAVILY_SLOT_777;
    const status = new DesktopConnection(home).read();
    expect(status.kind).toBe("ready");
    expect(status.settingsWarnings.length).toBeGreaterThan(0);
    for (const w of status.settingsWarnings) {
      expect(w.includes("mytoken")).toBe(false);
    }
    expect(status.settingsWarnings.some((w) => w.includes('"[redacted]"'))).toBe(true);
    const retiredWarn = status.settingsWarnings.find((w) => w.includes("modelTiers.sera"));
    expect(retiredWarn).toBeDefined();
    expect(retiredWarn!.includes('"fast"') && retiredWarn!.includes('"pro"')).toBe(true);
    expect(retiredWarn!.includes("[redacted]")).toBe(false);
  });

  it("preserves enum options, fixed paths, and Unrecognized key labels for fast/pro/string/number/key/expected", async () => {
    for (const s of ["fast", "pro", "string", "number", "key", "expected"]) {
      await writeFile(file, JSON.stringify({
        ...input,
        apiKey: s,
        defaultTier: "bad",
        model: 123,
        modelTiers: { fast: { contextWindow: "bad" }, bogus: 1 },
      }));
      const connection = new DesktopConnection(home);
      const status = connection.read();
      expect(status.kind).toBe("invalid-schema");
      if (status.kind !== "invalid-schema") throw new Error("Expected invalid-schema");
      const combined = status.issues.map((i) => `${i.path}: ${i.message}`).join("\n");
      expect(combined.includes('"fast"'), s).toBe(true);
      expect(combined.includes('"pro"'), s).toBe(true);
      expect(combined.includes("modelTiers.fast.contextWindow"), s).toBe(true);
      expect(combined.includes("Unrecognized key"), s).toBe(true);
      // <8 secrets never trigger full-text replacement; "expected" is 8 chars and follows the >=8 bare rule.
      if (s.length < 8) {
        expect(combined.includes("[redacted]"), `${s} caused false redaction`).toBe(false);
      }

      let prepareMessage = "";
      try { connection.prepare(status.revision, input); } catch (e) { prepareMessage = (e as Error).message; }
      expect(prepareMessage.includes('"fast"'), `prepare enum fast (${s})`).toBe(true);
      expect(prepareMessage.includes('"pro"'), `prepare enum pro (${s})`).toBe(true);
      expect(prepareMessage.includes("Unrecognized key"), `prepare label (${s})`).toBe(true);
      if (s.length < 8) {
        expect(prepareMessage.includes("[redacted]"), `prepare ${s}`).toBe(false);
      }
    }
  });
});
