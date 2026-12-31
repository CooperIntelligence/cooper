import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { createBuiltinTools, type Provider, type ToolCall } from "@cooper/core";
import { render } from "ink";
import { afterEach, expect, it, vi } from "vitest";
import { App, tuiRenderOptions } from "../src/app.js";
import { loadConfig } from "@cooper/host";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function call(id: string, name: string, input: object): ToolCall {
  return { id, name, arguments: JSON.stringify(input) };
}

function fixture(callsFor: (prompt: string) => ToolCall[] = () => [], delayMs = 0) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-prompt-input-"));
  const home = vi.spyOn(os, "homedir").mockReturnValue(root);
  const configFile = path.join(root, ".cooper", "config.json");
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({
    protocol: "openai-chat",
    model: "test",
    baseURL: "https://test.invalid/v1",
    apiKey: "test",
  }));
  const config = loadConfig({ home: path.join(root, ".cooper") });
  const prompts: string[] = [];
  const provider: Provider = {
    async *stream({ messages }) {
      const prompt = messages.findLast((message) => message.role === "user" && message.runtime === undefined)?.content ?? "";
      prompts.push(prompt);
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const calls = messages.at(-1)?.role === "tool" ? [] : callsFor(prompt);
      yield {
        type: "done",
        message: { content: calls.length === 0 ? `Finished ${prompt}` : "", toolCalls: calls },
        finishReason: calls.length === 0 ? "stop" : "tool_calls",
      };
    },
  };
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  let output = "";
  stdout.on("data", (chunk) => { output += String(chunk); });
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
      provider={provider}
      tools={createBuiltinTools(config.shell)}
      mcp={{ sources: [], statuses: [], warnings: [] }}
      session={null}
      resumed={null}
    />,
    { stdin, stdout, interactive: true, ...tuiRenderOptions, patchConsole: false },
  );

  const press = async (sequence: string, wait = 50) => {
    stdin.write(sequence);
    await new Promise((resolve) => setTimeout(resolve, wait));
  };

  const api = {
    root,
    prompts,
    press,
    raw: () => output,
    plain: () => stripVTControlCharacters(output),
    async ready() {
      await vi.waitFor(() => expect(stripVTControlCharacters(output)).toContain("Ask Cooper to inspect or change the project"));
    },
    async close() {
      app.unmount();
      await app.waitUntilExit();
      home.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
  cleanups.push(api.close);
  return api;
}

it("keeps the cursor visible at the right end boundary instead of dropping it to length + 1", async () => {
  const app = fixture();
  await app.ready();
  await app.press("abcdef");
  await app.press("\x1b[C");
  await app.press("\x1b[C");
  await app.press("X");
  await app.press("\r", 200);
  expect(app.prompts).toEqual(["abcdefX"]);
});

it("applies burst backspaces and burst arrow keys from a single stdin chunk sequentially", async () => {
  const app = fixture();
  await app.ready();
  await app.press("hello world");
  await app.press("\x7f".repeat(5));
  await app.press("\r", 200);
  expect(app.prompts).toEqual(["hello"]);

  await app.press("abcdef");
  await app.press("\x1b[D\x1b[D\x1b[D");
  await app.press("X");
  await app.press("\r", 200);
  expect(app.prompts).toEqual(["hello", "abcXdef"]);
});

it("edits emoji by grapheme clusters without corrupting surrogate pairs", async () => {
  const app = fixture();
  await app.ready();
  await app.press("😀😀");
  await app.press("\x7f");
  await app.press("\r", 200);
  expect(app.prompts).toEqual(["😀"]);

  await app.press("😀");
  await app.press("\x1b[D");
  await app.press("X");
  await app.press("\r", 200);
  expect(app.prompts).toEqual(["😀", "X😀"]);
});

it("supports readline editing shortcuts without typing control letters", async () => {
  const app = fixture();
  await app.ready();
  await app.press("hello world");
  await app.press("\x17"); // Ctrl+W
  await app.press("foo");
  await app.press("\r", 200);
  expect(app.prompts).toEqual(["hello foo"]);

  await app.press("abc def");
  await app.press("\x15"); // Ctrl+U
  await app.press("new");
  await app.press("\r", 200);
  expect(app.prompts).toEqual(["hello foo", "new"]);
});

it("enables bracketed paste and inserts multiline paste without auto-submitting", async () => {
  const app = fixture();
  await app.ready();
  expect(app.raw()).toContain("\x1b[?2004h");

  await app.press("\x1b[200~line one\r\nline two\tend\x1b[201~", 100);
  expect(app.prompts).toEqual([]);
  await app.press("\r", 200);
  expect(app.prompts).toEqual(["line one\nline two  end"]);

  await app.press("\x1b[200~\x1b[2Jhello\x03 world\x1b[201~", 100);
  await app.press("\r", 200);
  expect(app.prompts).toEqual(["line one\nline two  end", "hello world"]);
});

it("inserts newlines with Ctrl+J in multiline input and submits with Enter", async () => {
  const app = fixture();
  await app.ready();
  await app.press("first");
  await app.press("\n"); // Ctrl+J
  await app.press("second");
  await app.press("\r", 200);
  expect(app.prompts).toEqual(["first\nsecond"]);
});

it("keeps bracketed paste active over the approval panel and ignores pasted digits", async () => {
  const app = fixture((prompt) => prompt === "change file"
    ? [call("call_write", "write", { path: "target.txt", content: "written\n" })]
    : []);
  await app.ready();
  await app.press("change file");
  await app.press("\r");
  await vi.waitFor(() => expect(app.plain()).toContain("1 Allow once"));

  const pasteStart = app.raw().length;
  await app.press("\x1b[200~1\x1b[201~", 150);
  expect(app.raw().slice(pasteStart)).not.toContain("\x1b[?2004l");
  expect(fs.existsSync(path.join(app.root, "target.txt"))).toBe(false);
  expect(app.plain()).toContain("Waiting for approval");

  await app.press("1", 20);
  await vi.waitFor(() => expect(fs.readFileSync(path.join(app.root, "target.txt"), "utf8")).toBe("written\n"));
  await vi.waitFor(() => expect(app.plain()).toContain("Finished"));
});
