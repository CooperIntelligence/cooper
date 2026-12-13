import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { createBuiltinTools, type Provider, type ToolCall } from "@cooper/core";
import { render, type RenderOptions } from "ink";
import { expect, it, vi } from "vitest";
import { App, tuiRenderOptions } from "../src/app.js";
import { loadConfig } from "@cooper/host";

function call(id: string, name: string, input: object): ToolCall {
  return { id, name, arguments: JSON.stringify(input) };
}

it("renders the approval panel with the repository-root dev JSX transform", () => {
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  const env = { ...process.env };
  delete env.TSX_TSCONFIG_PATH;
  const output = execFileSync(process.execPath, [tsx, "--input-type=module", "--eval", `
    import { createElement } from "react";
    import { renderToString } from "ink";
    import { ApprovalPanel } from "./apps/cli/src/approval.js";
    const request = {
      call: { id: "test", name: "write", arguments: "{}" },
      toolName: "write", summary: "Write sample.txt", input: {}, capabilities: ["write"],
      preview: { kind: "diff", path: "sample.txt", before: "", after: "1\\n", createsFile: true },
    };
    console.log(renderToString(createElement(ApprovalPanel, {
      request, onDecision() {}, onInterrupt() {}, deferUntilReady: false,
    })));
  `], {
    cwd: new URL("../../../", import.meta.url),
    env,
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  expect(output).toContain("Waiting for approval · Create file");
  expect(output).toContain("sample.txt · +1");
}, 20_000);

it("offers a project-scoped grant for network approvals", () => {
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  const env = { ...process.env };
  delete env.TSX_TSCONFIG_PATH;
  const output = execFileSync(process.execPath, [tsx, "--input-type=module", "--eval", `
    import { createElement } from "react";
    import { renderToString } from "ink";
    import { ApprovalPanel } from "./apps/cli/src/approval.js";
    const request = {
      call: { id: "net", name: "network", arguments: "{}" },
      toolName: "network", summary: "Network access to registry.npmjs.org:443",
      input: { host: "registry.npmjs.org", port: 443 }, capabilities: ["network"],
      preview: { kind: "text", title: "Network access", text: "The command wants to reach registry.npmjs.org:443.\\n\\n$ npm install" },
      allowSessionGrant: true,
    };
    console.log(renderToString(createElement(ApprovalPanel, {
      request, onDecision() {}, onInterrupt() {}, deferUntilReady: false,
    })));
  `], {
    cwd: new URL("../../../", import.meta.url),
    env,
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  expect(output).toContain("Network access");
  expect(output).toContain("registry.npmjs.org:443");
  expect(output).toContain("Allow for this project");
  expect(output).not.toContain("Allow for this session");
}, 20_000);

it("shows the full web request and offers single approval only", async () => {
  const app = fixture(() => [call("fetch", "web_fetch", { url: "https://example.com/docs?version=22" })]);
  try {
    await app.submit("Read the docs", "GET https://example.com/docs?version=22");
    expect(app.history()).toContain("1 Allow once");
    expect(app.history()).toContain("2 Allow for this session");
    expect(app.history()).not.toContain("until exit");
    await app.press("3", "Denied");
  } finally {
    await app.close();
  }
});

function fixture(callsFor: (prompt: string) => ToolCall[], renderOptions: RenderOptions = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-approval-"));
  const home = vi.spyOn(os, "homedir").mockReturnValue(root);
  const configFile = path.join(root, ".cooper", "config.json");
  fs.mkdirSync(path.dirname(configFile));
  const settings = { protocol: "openai-chat", model: "test", baseURL: "https://test.invalid/v1", apiKey: "test" };
  const writeConfig = (extra = {}) => fs.writeFileSync(configFile, JSON.stringify({ ...settings, ...extra }));
  writeConfig();
  const config = loadConfig();
  const provider: Provider = {
    async *stream({ messages }) {
      const prompt = messages.findLast((message) => message.role === "user" && message.runtime === undefined)?.content ?? "";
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
    <App config={config} root={root} mode="ask" modeSource="default"
      instructions={{ text: "", sources: [] }} showReasoningFlag={false}
      provider={provider} tools={createBuiltinTools(config.shell)}
      mcp={{ sources: [], statuses: [], warnings: [] }} session={null} resumed={null}
    />,
    { stdin, stdout, interactive: true, patchConsole: false, exitOnCtrlC: false, ...renderOptions },
  );
  const press = async (key: string, expected: string) => {
    const start = output.length;
    stdin.write(key);
    return vi.waitFor(() => {
      const update = stripVTControlCharacters(output.slice(start));
      expect(update).toContain(expected);
      return update;
    });
  };
  return {
    root, writeConfig, press, stdin,
    history: () => stripVTControlCharacters(output),
    async submit(text: string, expected: string) {
      await vi.waitFor(() => expect(output).toContain("Ask Cooper to inspect or change the project"));
      await press(text, text);
      await press("\r", expected);
    },
    async close() {
      app.unmount();
      await app.waitUntilExit();
      home.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

it("requires an explicit selection, ignores legacy hotkeys, and accepts LF Enter", async () => {
  const fixtureApp = fixture(() => [
    call("call_safe", "edit", { path: "safe.txt", old_string: "old", new_string: "new" }),
  ]);
  const { root, press, submit, stdin } = fixtureApp;
  fs.writeFileSync(path.join(root, "safe.txt"), "old\n");
  try {
    await submit("Safe approval", "Waiting for approval");

    stdin.write("\r");
    await press("\x1b[B", "> 1 Allow once");
    expect(fs.readFileSync(path.join(root, "safe.txt"), "utf8")).toBe("old\n");

    stdin.write("11");
    await press("\x1b[B", "> 2 Allow for this session…");
    expect(fs.readFileSync(path.join(root, "safe.txt"), "utf8")).toBe("old\n");

    stdin.write("y");
    await press("\x1b[B", "> 3 Deny");
    stdin.write("a");
    await press("\x1b[B", "> 1 Allow once");
    stdin.write("n");
    await press("\x1b[B", "> 2 Allow for this session…");
    expect(fs.readFileSync(path.join(root, "safe.txt"), "utf8")).toBe("old\n");

    await press("\x1b[A", "> 1 Allow once");
    stdin.write("\n");
    await vi.waitFor(() => expect(fixtureApp.history()).toContain("Finished Safe approval"));
    expect(fs.readFileSync(path.join(root, "safe.txt"), "utf8")).toBe("new\n");
  } finally {
    await fixtureApp.close();
  }
});

it("recognizes full-width numeric shortcuts", async () => {
  const fixtureApp = fixture(() => [
    call("call_full_width", "edit", { path: "full-width.txt", old_string: "old", new_string: "new" }),
  ]);
  const { root, press, submit, history } = fixtureApp;
  fs.writeFileSync(path.join(root, "full-width.txt"), "old\n");
  try {
    await submit("Full-width approval", "Waiting for approval");
    await press("２", "Confirm tool permission");
    await press("１", "Allowed for this session");
    await vi.waitFor(() => expect(history()).toContain("Finished Full-width approval"));
    expect(fs.readFileSync(path.join(root, "full-width.txt"), "utf8")).toBe("new\n");
  } finally {
    await fixtureApp.close();
  }
});

it("supports arrow selection and a two-step session grant menu", async () => {
  const fixtureApp = fixture(() => [
    call("call_menu", "edit", { path: "menu.txt", old_string: "old", new_string: "new" }),
  ]);
  const { root, press, submit, history } = fixtureApp;
  fs.writeFileSync(path.join(root, "menu.txt"), "old\n");
  try {
    await submit("Menu approval", "Waiting for approval");
    await press("\x1b[B", "> 1 Allow once");
    await press("2", "Confirm tool permission");
    expect(history()).toContain("Allow this call and identical calls for the rest of this session.");
    await press("1", "Allowed for this session");
    await vi.waitFor(() => expect(history()).toContain("Finished Menu approval"));
    expect(fs.readFileSync(path.join(root, "menu.txt"), "utf8")).toBe("new\n");
  } finally {
    await fixtureApp.close();
  }
});

it.runIf(process.platform === "win32")("updates the typed character without repainting the Windows prompt", async () => {
  const app = fixture(() => [], tuiRenderOptions);
  try {
    await app.submit("Show a reply", "Finished Show a reply");
    await app.press("x", "x");
    const update = await app.press("j", "j");
    expect(update).not.toContain("ask >");
    expect(update).not.toContain("Finished Show a reply");
  } finally {
    await app.close();
  }
});

it("wraps input at the remaining terminal columns after switching modes", async () => {
  const app = fixture(() => []);
  try {
    await app.submit("/plan", "plan > Ask Cooper");
    await app.submit("/auto", "auto > Ask Cooper");
    await app.submit("/accept-edits", "acceptEdits > Ask Cooper");

    const editInput = "b".repeat(66);
    const editUpdate = await app.press(`${editInput}xy`, "b".repeat(50));
    expect(editUpdate.split("\n").map((line) => line.trimEnd()).filter(Boolean)).toEqual([
      `acceptEdits > ${editInput}`,
      `${" ".repeat(14)}xy`,
    ]);

    await app.press("\r", "Finished");
    await app.submit("/ask", "ask > Ask Cooper");
    const askInput = "c".repeat(74);
    const askUpdate = await app.press(`${askInput}yz`, "c".repeat(50));
    expect(askUpdate.split("\n").map((line) => line.trimEnd()).filter(Boolean)).toEqual([
      `ask > ${askInput}`,
      `${" ".repeat(6)}yz`,
    ]);
  } finally {
    await app.close();
  }
});

it("discards an outdated approval when the file changes", async () => {
  const fixtureApp = fixture(() => [
    call("call_first", "edit", { path: "first.txt", old_string: "old", new_string: "new" }),
    call("call_second", "edit", { path: "second.txt", old_string: "old", new_string: "new" }),
  ]);
  const { root, press, submit, history } = fixtureApp;
  const first = path.join(root, "first.txt");
  const second = path.join(root, "second.txt");
  fs.writeFileSync(first, "old at the top\n");
  fs.writeFileSync(second, "old\n");
  try {
    await submit("Edit both files", "first.txt · +1 −1");
    fs.writeFileSync(first, "new heading\nold at a different location\n");
    await press("1", "File changed. Review the updated preview.");
    expect(fs.readFileSync(first, "utf8")).toBe("new heading\nold at a different location\n");
    expect(history()).toContain("+new at a different location");
    expect(history()).not.toContain("Allowed for this session ·");
    await press("1", "second.txt · +1 −1");
    expect(fs.readFileSync(first, "utf8")).toBe("new heading\nnew at a different location\n");
    await press("\x1b", "Finished Edit both files");
    expect(fs.readFileSync(second, "utf8")).toBe("old\n");
  } finally {
    await fixtureApp.close();
  }
});

it("asks again when a command's working directory changes during approval", async () => {
  const fixtureApp = fixture(() => [
    call("call_command", "shell", { command: "echo approved > marker.txt", description: "Write an approval marker.", cwd: "linked" }),
  ]);
  const { root, press, submit, history } = fixtureApp;
  const first = path.join(root, "first");
  const second = path.join(root, "second");
  const linked = path.join(root, "linked");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  try {
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    fs.symlinkSync(first, linked, linkType);
    await submit("Run in linked directory", "Waiting for approval · Run command");
    expect(history()).toContain("first");
    fs.unlinkSync(linked);
    fs.symlinkSync(second, linked, linkType);
    await press("1", "Working directory changed. Review the updated preview.");
    expect(history()).toContain("second");
    expect(history()).not.toContain("Allowed for this session ·");
    expect(fs.existsSync(path.join(first, "marker.txt"))).toBe(false);
    expect(fs.existsSync(path.join(second, "marker.txt"))).toBe(false);

    await press("1", "Finished Run in linked directory");
    expect(fs.existsSync(path.join(first, "marker.txt"))).toBe(false);
    expect(fs.existsSync(path.join(second, "marker.txt"))).toBe(true);
    await submit("Run another command", "Waiting for approval · Run command");
    await press("3", "Finished Run another command");
  } finally {
    await fixtureApp.close();
  }
});

it("asks again after a reload because a command approval is never a standing grant", async () => {
  const fixtureApp = fixture((prompt) => [call(prompt, prompt === "command-second" ? "shell" : "run_command", {
    command: "echo cooper-approval", description: "Check shell output after approval.",
  })]);
  const { press, submit, writeConfig, history } = fixtureApp;
  try {
    await submit("command-first", "Waiting for approval · Run command");
    await press("1", "Finished command-first");
    await submit("/clear", "COOPER");
    await submit("/reload", "Configuration reloaded");
    await submit("command-second", "Waiting for approval · Run command");
    expect(history()).not.toContain("Allowed for this session");
    await press("3", "Finished command-second");

    writeConfig({ shell: { kind: process.platform === "win32" ? "cmd" : "sh" } });
    await submit("/reload", "Configuration reloaded");
    await submit("command-third", "Waiting for approval · Run command");
    await press("3", "Finished command-third");
  } finally {
    await fixtureApp.close();
  }
});

it("shows a long command through its redirection at the end", async () => {
  const command = Array.from({ length: 36 }, (_, index) => `echo part-${index}`).join("\n") + "\necho tail | more > result.txt";
  const description = "Print the command output and write the final line to result.txt.";
  const fixtureApp = fixture(() => [call("call_long", "shell", { command, description })]);
  try {
    await fixtureApp.submit("Long command", "Page 1/3");
    expect(fixtureApp.history()).toContain("cwd:");
    expect(fixtureApp.history()).toContain(`Purpose: ${description}`);
    await fixtureApp.press("\x1b[C", "Page 2/3");
    await fixtureApp.press("\x1b[C", "echo tail | more > result.txt");
    await fixtureApp.press("3", "Finished Long command");
    expect(fs.existsSync(path.join(fixtureApp.root, "result.txt"))).toBe(false);
  } finally {
    await fixtureApp.close();
  }
});
