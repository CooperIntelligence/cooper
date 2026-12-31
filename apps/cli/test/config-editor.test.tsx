import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { ConfigEditor, configFieldIndex } from "../src/config-editor.js";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => { await cleanup?.(); cleanup = undefined; });

function makeStreams() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 24 });
  const stderr = new PassThrough();
  let output = "";
  stdout.on("data", (chunk) => { output += String(chunk); });
  return { stdin, stdout, stderr, text: () => stripVTControlCharacters(output) };
}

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
