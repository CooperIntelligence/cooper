import { describe, expect, it } from "vitest";
import {
  parseArgs,
  resolveStartupMode,
} from "../src/args.js";

describe("parseArgs", () => {
  it("defaults to the interactive TUI", () => {
    expect(parseArgs([])).toEqual({
      mode: undefined,
      cwd: undefined,
      prompt: null,
      outputFormat: "text",
      metricsOut: null,
      showReasoning: false,
      resume: null,
      session: true,
      sessions: false,
      mcpConfig: [],
      mcpProject: false,
      allow: [],
      allowExec: [],
      allowNetwork: false,
      allowHost: [],
      help: false,
    });
  });

  it("reads --mode and -m", () => {
    expect(parseArgs(["--mode", "plan"]).mode).toBe("plan");
    expect(parseArgs(["-m", "auto"]).mode).toBe("auto");
    expect(parseArgs(["--mode=plan"]).mode).toBe("plan");
  });

  it("rejects an invalid or missing mode", () => {
    expect(() => parseArgs(["--mode", "yolo"])).toThrow(/Invalid --mode/);
    expect(() => parseArgs(["--mode"])).toThrow(/requires a value/);
  });

  it("reads headless network grants", () => {
    const parsed = parseArgs([
      "-p", "install",
      "--allow-network",
      "--allow-host", "registry.npmjs.org",
      "--allow-host=files.pythonhosted.org",
    ]);
    expect(parsed.allowNetwork).toBe(true);
    expect(parsed.allowHost).toEqual(["registry.npmjs.org", "files.pythonhosted.org"]);
    expect(() => parseArgs(["--allow-network=yes"])).toThrow(/does not take a value/);
    expect(() => parseArgs(["--allow-host", ""])).toThrow(/non-empty host/);
  });

  it("reads repeatable --allow and --allow-exec rules", () => {
    const parsed = parseArgs([
      "-p", "go",
      "--allow", "docs/**",
      "--allow=src/**",
      "--allow-exec", "git status *",
      "--allow-exec=npm test *",
    ]);
    expect(parsed.allow).toEqual(["docs/**", "src/**"]);
    expect(parsed.allowExec).toEqual(["git status *", "npm test *"]);
  });

  it("rejects an empty --allow pattern", () => {
    expect(() => parseArgs(["-p", "go", "--allow="])).toThrow("non-empty");
    expect(() => parseArgs(["-p", "go", "--allow-exec="])).toThrow("non-empty");
  });

  it("reads --cwd and -C", () => {
    expect(parseArgs(["--cwd", "../app"]).cwd).toBe("../app");
    expect(parseArgs(["-C", "../app"]).cwd).toBe("../app");
    expect(parseArgs(["--cwd=../app"]).cwd).toBe("../app");
  });

  it("rejects bare text and unknown commands with a prompt migration hint", () => {
    expect(() => parseArgs(["fix it"])).toThrow(/Unknown command: fix it\. Use -p/);
    expect(() => parseArgs(["udpate"])).toThrow(/Unknown command: udpate\. Use -p/);
    expect(() => parseArgs(["--mode", "ask", "update"])).toThrow(/Unknown command: update/);
  });

  it("separates maintenance commands from explicit prompts", () => {
    expect(parseArgs(["update"])).toMatchObject({ maintenance: "update", prompt: null });
    expect(parseArgs(["update", "--check"])).toMatchObject({ maintenance: "check-update", prompt: null });
    expect(parseArgs(["rollback"])).toMatchObject({ maintenance: "rollback", prompt: null });
    expect(parseArgs(["-p", "update"]).prompt).toBe("update");
    expect(parseArgs(["--print=rollback"]).prompt).toBe("rollback");
    expect(() => parseArgs(["update", "-p", "request"])).toThrow(/Usage: cooper update/);
    expect(() => parseArgs(["rollback", "--check"])).toThrow(/Usage: cooper rollback/);
  });

  it("reads the prompt after -p/--print", () => {
    expect(parseArgs(["-p", "hello"]).prompt).toBe("hello");
    expect(parseArgs(["--print", "hello"]).prompt).toBe("hello");
    expect(parseArgs(["--print=hello"]).prompt).toBe("hello");
  });

  it("falls back to stdin when --print has no prompt", () => {
    expect(parseArgs(["--print"]).prompt).toBe("-");
    expect(parseArgs(["-p", "-"]).prompt).toBe("-");

    const withFlag = parseArgs(["-p", "--mode", "plan"]);
    expect(withFlag.prompt).toBe("-");
    expect(withFlag.mode).toBe("plan");
  });

  it("rejects two prompts", () => {
    expect(() => parseArgs(["-p", "a", "b"])).toThrow(/extra argument/);
  });

  it("accepts a positional prompt after intervening flags", () => {
    const parsed = parseArgs(["-p", "--resume", "abc", "follow up"]);
    expect(parsed.prompt).toBe("follow up");
    expect(parsed.resume).toBe("abc");
  });

  it("reads --output-format and --metrics-out for headless runs", () => {
    expect(parseArgs(["-p", "go", "--output-format", "json"]).outputFormat).toBe("json");
    expect(parseArgs(["-p", "go", "--output-format=stream-json"]).outputFormat).toBe("stream-json");
    expect(parseArgs(["-p", "go", "--json"]).outputFormat).toBe("json");
    expect(parseArgs(["-p", "go", "--metrics-out", "run.jsonl"]).metricsOut).toBe("run.jsonl");
    expect(parseArgs(["-p", "go", "--metrics-out=run.jsonl"]).metricsOut).toBe("run.jsonl");
  });

  it("rejects output and metrics flags without a headless prompt", () => {
    expect(() => parseArgs(["--output-format", "json"])).toThrow(/require[s]? -p/);
    expect(() => parseArgs(["--json"])).toThrow(/require[s]? -p/);
    expect(() => parseArgs(["--metrics-out", "run.jsonl"])).toThrow(/require[s]? -p/);
    expect(() => parseArgs(["-p", "go", "--output-format", "xml"])).toThrow("Invalid --output-format");
  });

  it("rejects unknown flags", () => {
    expect(() => parseArgs(["--nope"])).toThrow(/Unknown argument/);
  });

  it("enables reasoning output with --show-reasoning", () => {
    expect(parseArgs(["--show-reasoning"]).showReasoning).toBe(true);
    expect(parseArgs(["-p", "hi"]).showReasoning).toBe(false);
  });

  it("recognises help", () => {
    expect(parseArgs(["--help"]).help).toBe(true);
    expect(parseArgs(["-h"]).help).toBe(true);
  });

  it("parses version as a standalone command", () => {
    expect(parseArgs(["--version"]).version).toBe(true);
    expect(() => parseArgs(["--version", "-p", "request"])).toThrow(/Usage: cooper --version/);
    expect(parseArgs(["--print=--version"]).prompt).toBe("--version");
  });

  it("reads --resume and -r", () => {
    expect(parseArgs(["--resume", "abc123"]).resume).toBe("abc123");
    expect(parseArgs(["--resume=abc123"]).resume).toBe("abc123");
    expect(parseArgs(["-r", "abc123"]).resume).toBe("abc123");
  });

  it("requires an explicit session id", () => {
    expect(() => parseArgs(["--resume"])).toThrow(/requires a session id/);
    expect(() => parseArgs(["--resume= "])).toThrow(/requires a session id/);
    expect(() => parseArgs(["--resume", "-p", "hi"])).toThrow(
      /requires a session id/,
    );
  });

  it("disables persistence with --no-session", () => {
    expect(parseArgs(["--no-session"]).session).toBe(false);
    expect(parseArgs(["-p", "hi"]).session).toBe(true);
    expect(() => parseArgs(["--resume", "abc", "--no-session"])).toThrow(
      /cannot be combined/,
    );
  });

  it("lists sessions with --sessions", () => {
    expect(parseArgs(["--sessions"]).sessions).toBe(true);
    expect(() => parseArgs(["--sessions", "-p", "hi"])).toThrow(
      /cannot run a prompt/,
    );
    expect(() => parseArgs(["--sessions", "--resume", "abc"])).toThrow(
      /cannot run a prompt/,
    );
  });

  it("reads repeatable MCP config flags and the project opt-in", () => {
    expect(parseArgs(["--mcp-config", "a.json"]).mcpConfig).toEqual(["a.json"]);
    expect(
      parseArgs(["--mcp-config=a.json", "--mcp-config", "b.json"]).mcpConfig,
    ).toEqual(["a.json", "b.json"]);
    expect(parseArgs(["--mcp-project"]).mcpProject).toBe(true);
    expect(parseArgs([]).mcpProject).toBe(false);
    expect(() => parseArgs(["--mcp-config"])).toThrow(/requires a value/);
  });
});

it("rejects the former provider override flags", () => {
  expect(() => parseArgs(["--model=gpt-x"])).toThrow(/Unknown argument/);
  expect(() => parseArgs(["--env-file", "run.env"])).toThrow(/Unknown argument/);
});

describe("resolveStartupMode", () => {
  it("prefers the explicit flag", () => {
    expect(resolveStartupMode("auto", "ask")).toEqual({ mode: "auto", source: "flag" });
  });

  it("uses the configured default", () => {
    expect(resolveStartupMode(undefined, "acceptEdits")).toEqual({
      mode: "acceptEdits",
      source: "config",
    });
  });

  it("defaults to ask", () => {
    expect(resolveStartupMode(undefined)).toEqual({ mode: "ask", source: "default" });
  });
});
