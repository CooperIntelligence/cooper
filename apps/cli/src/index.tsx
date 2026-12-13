#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { isSea } from "node:sea";
import { fileURLToPath } from "node:url";
import React from "react";
import { render } from "ink";
import cliPackage from "../package.json" with { type: "json" };
import {
  SessionWriter,
  discoverSkills,
  listSessions,
  loadProjectInstructions,
  resumeSession,
  sessionsDir,
  type LoadedInstructions,
  type LoadedSession,
  type Rule,
} from "@cooper/core";
import { App, tuiRenderOptions } from "./app.js";
import { reloadReadySession } from "./session-run.js";
import {
  parseArgs,
  resolveStartupMode,
  type ModeResolution,
  type ParsedArgs,
} from "./args.js";
import {
  IncompleteConfigError,
  loadConfig,
  selectModelTier,
  localShellSandbox,
  shellSandboxPlatform,
  windowsAgentShell,
  writeOnboardingConfig,
  type ApprovalMode,
  type Config,
} from "@cooper/host";
import { runHeadless } from "./headless.js";
import { prepareTools, type PreparedTools } from "@cooper/host";
import { runOnboarding } from "./onboarding.js";
import { createProvider } from "@cooper/host";
import { userConfigFile } from "@cooper/host";

declare const COOPER_BUILD_VERSION: string | undefined;
const cliVersion = typeof COOPER_BUILD_VERSION === "string" ? COOPER_BUILD_VERSION : cliPackage.version;

const HELP = `Cooper — Cooperation with Your Own Intelligence.

Usage:
  cooper                          start the interactive TUI
  cooper --version                print the CLI version
  cooper -p "fix the failing test"  one-shot; prints the answer to stdout
  cooper -p - < prompt.txt        read the prompt from stdin
  cooper update [--check]         online update command (updater pending)
  cooper rollback                 activate the previous native CLI version

Options:
  -m, --mode <mode>   override the startup mode: ask | acceptEdits | auto | plan
  -C, --cwd <dir>     workspace directory (default: current directory)
  -p, --print [text]  non-interactive; omit text or use "-" for stdin
  -r, --resume <id>   continue a saved session
      --output-format <format>
                      headless stdout: text | json | stream-json
      --json          shorthand for --output-format json
      --metrics-out <file>
                      write a JSONL run ledger (with -p)
      --tier <tier>   select sera | cher | thr (overrides a saved tier)
      --sessions      list saved sessions for this workspace and exit
      --no-session    do not save this run's conversation
      --mcp-config <file>
                      load an MCP server config (repeatable)
      --mcp-project   allow <workspace>/.cooper/mcp.json
      --allow <glob>  allow fs writes matching the workspace glob (repeatable)
      --allow-exec <pattern>
                      allow commands whose analyzed segment matches (repeatable)
      --allow-network allow public network access for this headless run
      --allow-host <host>
                      allow one network host for this run (repeatable)
      --show-reasoning
                      stream the model's reasoning summary (dim, display-only)
  -h, --help          show this help

Modes:
  plan          read-only: inspect files, deny writes, commands, web requests, and MCP calls
  ask           ask before file writes, commands, web requests, and MCP calls
  acceptEdits   accept workspace file edits; commands, web requests, and MCP calls still ask
  auto          accept edits; an independent reviewer judges commands, web requests, and MCP calls

  With -p nobody can answer an approval prompt, so ask denies anything a
  standing rule does not allow. auto adds a reviewer for every ask; anything
  the reviewer cannot decide is denied. --allow, --allow-exec, --allow-host
  and --allow-network add rules for this run. A denied tool exits with code 2
  (1 means the run failed).
  Startup precedence: --mode > config.json mode > ask. A session never
  restores its mode.
  Config defaults accept plan, ask, and acceptEdits. In the TUI, /plan, /ask,
  /accept-edits and /auto switch the mode while idle.

Configuration:
  Set protocol, model, baseURL, and apiKey in ~/.cooper/config.json.
  The supported protocols are openai-chat, openai-responses, and anthropic-messages.
  Run cooper interactively to complete setup.
  Use /config in the TUI to edit and apply settings.
  Use /reload to apply edits made to config.json elsewhere.

Sessions are saved by default; use --no-session to keep a run ephemeral.
Use /skills to list skills in the TUI, or /skill <name> [request] to use one.
In headless mode, pass '/skill <name> [request]' as the prompt.
`;

function fail(error: unknown): never {
  console.error(`\n${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

function resolveRoot(cwd: string | undefined): string {
  const root = path.resolve(process.cwd(), cwd ?? ".");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(root);
  } catch {
    throw new Error(`Workspace directory not found: ${root}`);
  }
  if (!stat.isDirectory()) throw new Error(`Not a directory: ${root}`);
  return root;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    process.stderr.write("Reading prompt from stdin (ctrl+d to finish)…\n");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function printSessions(root: string): void {
  const dir = sessionsDir(root);
  const sessions = listSessions(dir);
  if (sessions.length === 0) {
    console.log(`No saved sessions for ${root}.`);
    return;
  }

  console.log(`Sessions for ${root}`);
  console.log(dir);
  for (const entry of sessions) {
    const when = new Date(entry.updatedAt).toLocaleString();
    console.log(
      `${entry.id}  ${when}  ${entry.model}  ${entry.preview}`,
    );
  }
  console.log("\nResume with: cooper --resume <id>");
}

async function main(): Promise<void> {
  const native = isSea();  // Check if Single Executable Application
  const entry = native ? process.execPath : fileURLToPath(import.meta.url);  // Check the paths to Cooper Runtime.
  const linuxSourceRuntime = entry.endsWith(".tsx") ? path.resolve(path.dirname(entry), "../dist") : path.dirname(entry);
  const appDirectory = native ? path.dirname(process.execPath)
    : process.platform === "linux"
      ? process.env.COOPER_LINUX_RUNTIME_DIR ?? linuxSourceRuntime
      : process.env.COOPER_WINDOWS_RUNTIME_DIR ?? path.dirname(entry);
  const windowsShell = windowsAgentShell(appDirectory);
  let args: ParsedArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error);
  }

  if (args.version) {
    console.log(cliVersion);
    return;
  }

  if (args.maintenance === "rollback") {
    fail("Rollback requires Cooper's native launcher. Run cooper rollback from the native installation.");
  }
  if (args.maintenance !== undefined) {
    fail("Online updates are unavailable in this build. For an npm installation, use npm to update Cooper.");
  }

  if (args.help) {
    console.log(HELP);
    return;
  }
  if (args.mode === "auto" && args.prompt !== null) {
    // Headless auto uses the reviewer, which needs a configured model; it is
    // allowed, but make the consequence visible.
    console.error("auto with -p: commands, web requests, and MCP calls are reviewed by the model; anything it cannot decide is denied.");
  }

  let root: string;
  try {
    root = resolveRoot(args.cwd);
    // Tools, sessions, and child processes share the same workspace root.
    process.chdir(root);
  } catch (error) {
    fail(error);
  }

  if (args.sessions) {
    printSessions(root);
    return;
  }

  let config: Config;
  let mode: ApprovalMode;
  let modeSource: ModeResolution["source"] = "default";
  let modeNotice: string | undefined;
  let instructions: LoadedInstructions;
  let session: SessionWriter | null = null;
  let resumed: LoadedSession | null = null;
  try {

    // Any missing required field (protocol/model/baseURL/apiKey) + interactive
    // TUI is the one entry point into onboarding; headless and every other
    // config error fail closed as before.
    try {
      config = loadConfig({ showReasoning: args.showReasoning, windowsShell });
    } catch (error) {
      if (!(error instanceof IncompleteConfigError)) throw error;
      if (args.prompt !== null || !process.stdin.isTTY || !process.stdout.isTTY) {
        for (const warning of error.warnings) console.error(`warning: ${warning}`);
        throw error;
      }

      const result = await runOnboarding(error.settings);
      if (result === null) {
        fail(
          `Setup cancelled. Set protocol, model, baseURL, and ` +
            `apiKey in ${userConfigFile()}, ` +
            `then run cooper again.`,
        );
      }
      writeOnboardingConfig(undefined, result);
      config = loadConfig({ showReasoning: args.showReasoning, windowsShell });
    }

    for (const warning of config.settingsWarnings) {
      console.error(`warning: ${warning}`);
    }
    instructions = await loadProjectInstructions(root);

    if (args.resume !== null) {
      resumed = resumeSession({ cwd: root, id: args.resume });
      if (resumed.header.version === 2) {
        if (!args.session) throw new Error("Resuming a v2 conversation requires session writes.");
        session = SessionWriter.from(resumed, { writeV2: true });
        resumed = reloadReadySession(session);
      }
    }
    config = selectModelTier(config, args.tier ?? (resumed?.modelSelection ? resumed.modelSelection.tier : undefined));

    const resolution = resolveStartupMode(args.mode, config.defaultMode);
    mode = resolution.mode;
    modeSource = resolution.source;
    if (args.resume !== null && resumed !== null) {
      // The mode is a process-level choice: a resumed conversation never
      // restores the mode it was recorded with.
      modeNotice = `Saved session does not restore its mode; starting in ${mode}.`;
    }

    if (args.resume !== null && resumed !== null) {
      session ??= args.session ? SessionWriter.from(resumed) : null;
    } else if (args.session) {
      session = SessionWriter.create({ cwd: root, model: config.model });
    }
  } catch (error) {
    fail(error);
  }

  const showReasoning = config.showReasoning;
  const provider = createProvider(config);

  const skills = await discoverSkills(root);
  const shellSandbox = localShellSandbox(appDirectory);
  let prepared: PreparedTools;
  try {
    prepared = await prepareTools({
      root,
      explicit: args.mcpConfig,
      loadProject: args.mcpProject,
      shell: config.shell,
      webSearch: config.webSearch,
    });
  } catch (error) {
    fail(error);
  }
  const { tools, mcp } = prepared;

  const flagRules: Rule[] = [
    ...args.allow.map((resource) => ({
      action: "fs.write" as const, resource, effect: "allow" as const, source: "prompt" as const,
    })),
    ...args.allowExec.map((resource) => ({
      action: "exec" as const, resource, effect: "allow" as const, source: "prompt" as const,
    })),
    ...(args.allowNetwork
      ? [{ action: "net" as const, resource: "*", effect: "allow" as const, source: "prompt" as const }]
      : []),
    ...args.allowHost.map((resource) => ({
      action: "net" as const, resource, effect: "allow" as const, source: "prompt" as const,
    })),
  ];

  if (args.prompt !== null) {
    const prompt = (
      args.prompt === "-" ? await readStdin() : args.prompt
    ).trim();
    if (prompt === "") fail(new Error("Empty prompt."));

    const controller = new AbortController();
    process.once("SIGINT", () => controller.abort());

    let code: number;
    try {
      code = await runHeadless({
        config,
        root,
        mode,
        shellSandbox,
        sandboxPlatform: shellSandboxPlatform,
        prompt,
        provider,
        instructions,
        skills,
        showReasoning,
        tools,
        mcp,
        modeNotice,
        out: process.stdout,
        err: process.stderr,
        signal: controller.signal,
        session,
        resumed,
        allow: args.allow,
        allowExec: args.allowExec,
        allowNetwork: args.allowNetwork,
        allowHost: args.allowHost,
        outputFormat: args.outputFormat,
        metricsOut: args.metricsOut,
        cooperVersion: cliVersion,
      });
    } finally {
      session?.close();
      await prepared.close();
    }
    process.exitCode = code;
    return;
  }

  try {
    const { waitUntilExit } = render(
      <App
        config={config}
        root={root}
        mode={mode}
        rules={flagRules}
        shellSandbox={shellSandbox}
        sandboxPlatform={shellSandboxPlatform}
        windowsShell={windowsShell}
        modeSource={modeSource}
        instructions={instructions}
        skills={skills}
        showReasoningFlag={args.showReasoning}
        provider={provider}
        tools={tools}
        mcp={mcp}
        modeNotice={modeNotice}
        session={session}
        resumed={resumed}
      />,
      tuiRenderOptions,
    );
    await waitUntilExit();
  } finally {
    session?.close();
    await prepared.close();
  }
}

main().catch((error) => fail(error));
