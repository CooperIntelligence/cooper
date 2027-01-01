import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CONTEXT_WINDOW, resolveContextWindow } from "@cooper/core";
import { DEFAULT_MAX_OUTPUT_TOKENS, parseSettings, resolveConfig } from "@cooper/host";
import { ConfigEditor, configFieldIndex } from "../src/config-editor.js";
import { resolveStartupMode } from "../src/args.js";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); cleanup = undefined; });

function makeStreams() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 24 });
  const stderr = new PassThrough();
  let output = "";
  stdout.on("data", (chunk) => { output += String(chunk); });
  return { stdin, stdout, stderr, text: () => stripVTControlCharacters(output), raw: () => output };
}

const expectedOrder = [
  "model", "protocol", "baseURL", "apiKey", "maxOutputTokens", "showReasoning",
  "mode", "shell", "context.window", "context.reserveOutputTokens", "context.compact", "language",
] as const;

it("keeps the 12-field order and shows real defaults instead of a bare default label", async () => {
  expectedOrder.forEach((name, index) => expect(configFieldIndex(name)).toBe(index));
  expect(configFieldIndex("unknownField")).toBe(-1);

  const resolved = resolveConfig(parseSettings({
    protocol: "openai-chat", model: "probe-model", baseURL: "https://probe.invalid/v1", apiKey: "probe-key",
  }, "config.json"));
  expect(resolved.maxOutputTokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
  expect(resolved.context.window).toBe(DEFAULT_CONTEXT_WINDOW);
  expect(resolved.context.reserveOutputTokens).toBe(resolveConfig(parseSettings({
    protocol: "openai-chat", model: "probe-model", baseURL: "https://probe.invalid/v1", apiKey: "probe-key",
    context: { reserveOutputTokens: 16_384, compact: true },
  }, "config.json")).context.reserveOutputTokens);

  const expectedByName: Record<string, string> = {
    model: "unset",
    protocol: "unset",
    baseURL: "unset",
    apiKey: "unset",
    maxOutputTokens: String(resolved.maxOutputTokens),
    showReasoning: String(resolved.showReasoning),
    mode: resolveStartupMode(undefined, resolved.defaultMode).mode,
    shell: resolved.shell.kind,
    "context.window": String(resolved.context.window),
    "context.reserveOutputTokens": String(resolved.context.reserveOutputTokens),
    "context.compact": String(resolved.context.enabled),
    language: resolved.language,
  };
  expect(expectedByName.language).toBe("auto");
  expect(expectedByName.showReasoning).toBe("false");
  expect(expectedByName.mode).toBe("ask");

  const s = makeStreams();
  const app = render(
    <ConfigEditor
      initial={{}}
      initialIndex={0}
      onSave={() => {}}
      onCancel={() => {}}
      pasteTargetRef={{ current: null }}
      locale="en"
    />,
    { stdin: s.stdin, stdout: s.stdout, stderr: s.stderr, debug: true, patchConsole: false, exitOnCtrlC: false },
  );
  cleanup = async () => { app.unmount(); await app.waitUntilExit(); };
  await vi.waitFor(() => expect(s.text()).toContain(`Config · model  ${expectedByName.model}`));
  for (let index = 1; index < expectedOrder.length; index++) {
    const name = expectedOrder[index]!;
    const start = s.raw().length;
    s.stdin.write("\x1b[B");
    await vi.waitFor(() => expect(stripVTControlCharacters(s.raw().slice(start)))
      .toContain(`Config · ${name}  ${expectedByName[name]}`));
  }
  expect(s.text()).not.toMatch(/Config · \S+ {2}default\b/);
  app.unmount();
  await app.waitUntilExit();
  cleanup = undefined;
});

it("derives the context.window default from the current draft model via resolveContextWindow", async () => {
  expect(resolveContextWindow("").window).toBe(DEFAULT_CONTEXT_WINDOW);
  expect(resolveContextWindow("deepseek-chat").window).toBe(128_000);
  expect(resolveContextWindow("gpt-4o").window).toBe(128_000);
  const deepseekResolved = resolveConfig(parseSettings({
    protocol: "openai-chat", model: "deepseek-chat", baseURL: "https://api.deepseek.com", apiKey: "probe-key",
  }, "config.json"));
  expect(deepseekResolved.context.window).toBe(128_000);

  const s = makeStreams();
  const app = render(
    <ConfigEditor
      initial={{ model: "deepseek-chat" }}
      initialIndex={configFieldIndex("context.window")}
      onSave={() => {}}
      onCancel={() => {}}
      pasteTargetRef={{ current: null }}
      locale="en"
    />,
    { stdin: s.stdin, stdout: s.stdout, stderr: s.stderr, debug: true, patchConsole: false, exitOnCtrlC: false },
  );
  cleanup = async () => { app.unmount(); await app.waitUntilExit(); };
  await vi.waitFor(() => expect(s.text()).toContain("Config · context.window  128000"));
  expect(s.text()).not.toContain("Config · context.window  200000");

  // Editing draft model updates the displayed context.window default on each model change.
  const press = async (keys: string, expected: string) => {
    const start = s.raw().length;
    s.stdin.write(keys);
    await vi.waitFor(() => expect(stripVTControlCharacters(s.raw().slice(start))).toContain(expected));
  };
  const editModelAndCheckWindow = async (nextModel: string, expectedWindow: string) => {
    for (let index = configFieldIndex("context.window") - 1; index >= 0; index--) {
      await press("\x1b[A", `Config · ${expectedOrder[index]}`);
    }
    await press("\r", "model >");
    await press(nextModel, nextModel);
    await press("\r", `Config · model  ${nextModel}`);
    for (let index = 1; index <= configFieldIndex("context.window"); index++) {
      const expected = index === configFieldIndex("context.window")
        ? `Config · context.window  ${expectedWindow}`
        : `Config · ${expectedOrder[index]}`;
      await press("\x1b[B", expected);
    }
  };

  await editModelAndCheckWindow("gpt-4o", "128000");
  await editModelAndCheckWindow("unknown-xyz-model", "200000");
  await editModelAndCheckWindow("deepseek-chat", "128000");

  app.unmount();
  await app.waitUntilExit();
  cleanup = undefined;
});

it("rejects invalid number and boolean staging input inline without changing the draft", async () => {
  const s = makeStreams();
  let saved: Record<string, unknown> | undefined;
  const app = render(
    <ConfigEditor
      initial={{}}
      initialIndex={configFieldIndex("maxOutputTokens")}
      onSave={(values) => { saved = values; }}
      onCancel={() => {}}
      pasteTargetRef={{ current: null }}
      locale="en"
    />,
    { stdin: s.stdin, stdout: s.stdout, stderr: s.stderr, debug: true, patchConsole: false, exitOnCtrlC: false },
  );
  cleanup = async () => { app.unmount(); await app.waitUntilExit(); };

  const press = async (keys: string, expected: string) => {
    const start = s.raw().length;
    s.stdin.write(keys);
    await vi.waitFor(() => expect(stripVTControlCharacters(s.raw().slice(start))).toContain(expected));
  };
  const stage = async (value: string, browseLine: string) => {
    await press("\r", "maxOutputTokens >");
    await press(value, value);
    await press("\r", browseLine);
  };

  await vi.waitFor(() => expect(s.text()).toContain("Config · maxOutputTokens  64000"));
  for (const bad of ["abc", "0", "-5", "12.5"]) {
    await press("\r", "maxOutputTokens >");
    await press(bad, bad);
    const beforeSubmit = s.raw().length;
    s.stdin.write("\r");
    await vi.waitFor(() => expect(stripVTControlCharacters(s.raw().slice(beforeSubmit)))
      .toContain("Invalid maxOutputTokens: enter a positive integer"));
    // Input stays in the live editing line and never enters the draft/browse region.
    const submitFrame = stripVTControlCharacters(s.raw().slice(beforeSubmit));
    expect(submitFrame).toContain(`maxOutputTokens > ${bad}`);
    expect(submitFrame).not.toContain("Config · maxOutputTokens");
    await press("\x1b", "Config · maxOutputTokens  64000");
  }
  await stage("32000", "Config · maxOutputTokens  32000");

  await press("\x1b[B", "Config · showReasoning  false");
  await press("\r", "showReasoning >");
  await press("yes", "yes");
  const beforeBoolSubmit = s.raw().length;
  s.stdin.write("\r");
  await vi.waitFor(() => expect(stripVTControlCharacters(s.raw().slice(beforeBoolSubmit)))
    .toContain("Invalid showReasoning: enter true or false"));
  const boolSubmitFrame = stripVTControlCharacters(s.raw().slice(beforeBoolSubmit));
  expect(boolSubmitFrame).toContain("showReasoning > yes");
  expect(boolSubmitFrame).not.toContain("Config · showReasoning");
  await press("\x1b", "Config · showReasoning  false");
  await press("\r", "showReasoning >");
  await press("true", "true");
  await press("\r", "Config · showReasoning  true");

  expect(saved).toBeUndefined();
  s.stdin.write("\x13");
  await vi.waitFor(() => expect(saved).toEqual({ maxOutputTokens: 32_000, showReasoning: true }));
  app.unmount();
  await app.waitUntilExit();
  cleanup = undefined;
});

it("localizes staging validation errors in zh", async () => {
  const s = makeStreams();
  const app = render(
    <ConfigEditor
      initial={{}}
      initialIndex={configFieldIndex("showReasoning")}
      onSave={() => {}}
      onCancel={() => {}}
      pasteTargetRef={{ current: null }}
      locale="zh"
    />,
    { stdin: s.stdin, stdout: s.stdout, stderr: s.stderr, debug: true, patchConsole: false, exitOnCtrlC: false },
  );
  cleanup = async () => { app.unmount(); await app.waitUntilExit(); };
  await vi.waitFor(() => expect(s.text()).toContain("配置 · showReasoning  false"));
  s.stdin.write("\r");
  await vi.waitFor(() => expect(s.text()).toContain("showReasoning >"));
  s.stdin.write("maybe");
  await vi.waitFor(() => expect(s.text()).toContain("maybe"));
  s.stdin.write("\r");
  await vi.waitFor(() => expect(s.text()).toContain("showReasoning 的值无效：请输入 true 或 false。"));
  app.unmount();
  await app.waitUntilExit();
  cleanup = undefined;
});

it("renders mode hint including acceptEdits in en and zh and localizes values", async () => {
  for (const [locale, expectedTitle, expectedHint] of [
    ["en", "Config · mode", "Startup default: plan, ask, or acceptEdits"],
    ["zh", "配置 · mode", "启动默认模式：plan、ask 或 acceptEdits"],
  ] as const) {
    const s = makeStreams();
    const app = render(
      <ConfigEditor
        initial={{ apiKey: "" }}
        initialIndex={configFieldIndex("mode")}
        onSave={() => {}}
        onCancel={() => {}}
        pasteTargetRef={{ current: null }}
        locale={locale}
      />,
      { stdin: s.stdin, stdout: s.stdout, stderr: s.stderr, debug: true, patchConsole: false, exitOnCtrlC: false },
    );
    cleanup = async () => { app.unmount(); await app.waitUntilExit(); };
    await vi.waitFor(() => expect(s.text()).toContain(expectedTitle));
    s.stdin.write("\r");
    await vi.waitFor(() => expect(s.text()).toContain(expectedHint));
    app.unmount();
    await app.waitUntilExit();
    cleanup = undefined;
  }
});

it("localizes field values in zh browse view", async () => {
  const s = makeStreams();
  const app = render(
    <ConfigEditor
      initial={{ apiKey: "secret" }}
      initialIndex={configFieldIndex("apiKey")}
      onSave={() => {}}
      onCancel={() => {}}
      pasteTargetRef={{ current: null }}
      locale="zh"
    />,
    { stdin: s.stdin, stdout: s.stdout, stderr: s.stderr, debug: true, patchConsole: false, exitOnCtrlC: false },
  );
  cleanup = async () => { app.unmount(); await app.waitUntilExit(); };
  await vi.waitFor(() => expect(s.text()).toContain("配置 · apiKey  已设置"));
  expect(s.text()).toContain("Ctrl+S 保存并应用");
  s.stdin.write("\r");
  await vi.waitFor(() => expect(s.text()).toContain("留空将保留当前值"));
});
