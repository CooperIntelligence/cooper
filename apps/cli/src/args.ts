import { modelTierSchema, type ModelTier } from "@cooper/core";
import type { ApprovalMode } from "@cooper/host";
import type { Settings } from "@cooper/host";

export type OutputFormat = "text" | "json" | "stream-json";

export type ParsedArgs = {
  maintenance?: "update" | "check-update" | "rollback";
  tier?: ModelTier;
  /** Explicit --mode; otherwise use the saved or configured mode. */
  mode: ApprovalMode | undefined;
  /** Workspace directory. undefined means "the launch directory". */
  cwd: string | undefined;
  /** Prompt for a non-interactive run. "-" means read stdin. null starts the TUI. */
  prompt: string | null;
  /** stdout contract for a headless run. */
  outputFormat: OutputFormat;
  /** Optional JSONL run ledger written to this path. */
  metricsOut: string | null;
  /** Stream the model's reasoning summary instead of just an indicator. */
  showReasoning: boolean;
  /** Session id to continue. null starts a fresh conversation. */
  resume: string | null;
  /** Persist this run to a session file. `--no-session` turns it off. */
  session: boolean;
  /** List sessions for the workspace and exit. */
  sessions: boolean;
  /** Explicit MCP config files, merged after user/project config. */
  mcpConfig: string[];
  /** Allow loading <workspace>/.cooper/mcp.json. */
  mcpProject: boolean;
  /** Extra fs.write allow rules from the command line (workspace-relative globs). */
  allow: string[];
  /** Extra exec allow rules from the command line (command patterns). */
  allowExec: string[];
  /** Allow public network access for this headless run. */
  allowNetwork: boolean;
  /** Extra net allow rules from the command line (host names). */
  allowHost: string[];
  help: boolean;
  version?: true;
};

function isMode(value: string): value is ApprovalMode {
  return value === "ask" || value === "auto" || value === "plan" || value === "acceptEdits";
}

function parseModeValue(value: string | undefined): ApprovalMode {
  if (value !== undefined && isMode(value)) return value;
  throw new Error(`Invalid --mode "${value ?? ""}". Use ask, acceptEdits, auto, or plan.`);
}

function parseOutputFormat(value: string | undefined): OutputFormat {
  if (value === "text" || value === "json" || value === "stream-json") return value;
  throw new Error(`Invalid --output-format "${value ?? ""}". Use text, json, or stream-json.`);
}

/**
 * Parses argv into CLI options. Pure: no I/O, no env reads, so it is unit
 * testable without booting Ink.
 *
 * Accepted forms:
 *   cooper                                interactive
 *   cooper update [--check] / rollback    maintenance
 *   cooper -p "..." / --print=...         non-interactive
 *   cooper -p -   / -p                    prompt from stdin
 *   -m/--mode, -C/--cwd, --flag=value
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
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
  };

  if (argv[0] === "update") {
    if (argv.length === 1) return { ...parsed, maintenance: "update" };
    if (argv.length === 2 && argv[1] === "--check") {
      return { ...parsed, maintenance: "check-update" };
    }
    throw new Error("Usage: cooper update [--check]");
  }
  if (argv[0] === "rollback") {
    if (argv.length === 1) return { ...parsed, maintenance: "rollback" };
    throw new Error("Usage: cooper rollback");
  }

  const takeValue = (index: number, flag: string): string => {
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${flag} requires a value.`);
    return value;
  };

  // A bare `-p` means "read stdin", but a positional prompt after intervening
  // flags (`-p --resume <id> "follow up"`) should win instead of being
  // rejected as a second prompt.
  let barePrint = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;

    // Support --flag=value in addition to --flag value.
    let name = arg;
    let inline: string | undefined;
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      if (equals !== -1) {
        name = arg.slice(0, equals);
        inline = arg.slice(equals + 1);
      }
    }

    switch (name) {
      case "--version": {
        if (inline !== undefined || argv.length !== 1) throw new Error("Usage: cooper --version");
        parsed.version = true;
        break;
      }

      case "--help":
      case "-h": {
        parsed.help = true;
        break;
      }

      case "--mode":
      case "-m": {
        let value = inline;
        if (value === undefined) {
          value = takeValue(index, name);
          index += 1;
        }
        parsed.mode = parseModeValue(value);
        break;
      }

      case "--allow": {
        const value = inline ?? takeValue(index, name);
        if (inline === undefined) index += 1;
        if (value.trim() === "") throw new Error("--allow requires a non-empty pattern.");
        parsed.allow.push(value);
        break;
      }

      case "--allow-exec": {
        const value = inline ?? takeValue(index, name);
        if (inline === undefined) index += 1;
        if (value.trim() === "") throw new Error("--allow-exec requires a non-empty pattern.");
        parsed.allowExec.push(value);
        break;
      }

      case "--allow-network": {
        if (inline !== undefined) throw new Error("--allow-network does not take a value.");
        parsed.allowNetwork = true;
        break;
      }

      case "--allow-host": {
        const value = inline ?? takeValue(index, name);
        if (inline === undefined) index += 1;
        if (value.trim() === "") throw new Error("--allow-host requires a non-empty host.");
        parsed.allowHost.push(value.trim());
        break;
      }

      case "--tier": {
        const value = inline ?? takeValue(index, name);
        if (inline === undefined) index += 1;
        const tier = modelTierSchema.safeParse(value);
        if (!tier.success) throw new Error(`Invalid --tier "${value}". Use sera, cher, or thr.`);
        parsed.tier = tier.data;
        break;
      }

      case "--cwd":
      case "-C": {
        let value = inline;
        if (value === undefined) {
          value = takeValue(index, name);
          index += 1;
        }
        if (value.trim() === "") throw new Error("--cwd requires a directory.");
        parsed.cwd = value;
        break;
      }

      case "--show-reasoning": {
        parsed.showReasoning = true;
        break;
      }

      case "--output-format": {
        const value = inline ?? takeValue(index, name);
        if (inline === undefined) index += 1;
        parsed.outputFormat = parseOutputFormat(value);
        break;
      }

      case "--json": {
        parsed.outputFormat = "json";
        break;
      }

      case "--metrics-out": {
        const value = inline ?? takeValue(index, name);
        if (inline === undefined) index += 1;
        if (value.trim() === "") throw new Error("--metrics-out requires a file path.");
        parsed.metricsOut = value;
        break;
      }

      case "--resume":
      case "-r": {
        let value = inline;
        if (value === undefined) {
          const next = argv[index + 1];
          // Session ids never start with a dash; that keeps `--resume -p`
          // from silently swallowing the next flag as an id.
          if (next !== undefined && !next.startsWith("-")) {
            value = next;
            index += 1;
          }
        }
        if (value === undefined || value.trim() === "") {
          throw new Error(`${name} requires a session id.`);
        }
        parsed.resume = value.trim();
        break;
      }

      case "--sessions": {
        parsed.sessions = true;
        break;
      }

      case "--no-session": {
        parsed.session = false;
        break;
      }

      case "--mcp-config": {
        let value = inline;
        if (value === undefined) {
          value = takeValue(index, name);
          index += 1;
        }
        if (value.trim() === "") {
          throw new Error("--mcp-config requires a file path.");
        }
        parsed.mcpConfig.push(value);
        break;
      }

      case "--mcp-project": {
        parsed.mcpProject = true;
        break;
      }

      case "--print":
      case "-p": {
        let value = inline;
        if (value === undefined) {
          const next = argv[index + 1];
          // "-" is the stdin sentinel; anything else starting with "-" is a
          // flag, not a prompt, so bare --print falls back to stdin.
          if (next !== undefined && (next === "-" || !next.startsWith("-"))) {
            value = next;
            index += 1;
          }
        }
        if (parsed.prompt !== null) {
          throw new Error("Only one prompt can be given.");
        }
        parsed.prompt = value ?? "-";
        barePrint = value === undefined;
        break;
      }

      default: {
        if (name.startsWith("-")) {
          throw new Error(`Unknown argument: ${arg}. Try --help.`);
        }
        if (parsed.prompt !== null) {
          if (barePrint) {
            parsed.prompt = arg;
            barePrint = false;
            break;
          }
          throw new Error(`Unexpected extra argument: ${arg}. Try --help.`);
        }
        throw new Error(`Unknown command: ${arg}. Use -p to send a prompt, or try --help.`);
      }
    }
  }

  if (parsed.resume !== null && !parsed.session) {
    throw new Error("--resume cannot be combined with --no-session.");
  }
  if (parsed.sessions && (parsed.prompt !== null || parsed.resume !== null)) {
    throw new Error("--sessions lists sessions and cannot run a prompt.");
  }
  if (parsed.prompt === null && parsed.outputFormat !== "text") {
    throw new Error("--output-format and --json require -p.");
  }
  if (parsed.prompt === null && parsed.metricsOut !== null) {
    throw new Error("--metrics-out requires -p.");
  }

  return parsed;
}

export type ModeResolution = {
  mode: ApprovalMode;
  source: "flag" | "config" | "default";
};

/**
 * Resolve the startup mode. The mode is a process-level choice: it is never
 * read from a saved session, so resuming a conversation cannot restore an
 * authorization the user did not pick this time.
 *
 * Precedence: explicit --mode > configured default > ask.
 */
export function resolveStartupMode(
  flag: ApprovalMode | undefined,
  configuredMode?: Settings["mode"],
): ModeResolution {
  if (flag !== undefined) return { mode: flag, source: "flag" };
  if (configuredMode !== undefined) return { mode: configuredMode, source: "config" };
  return { mode: "ask", source: "default" };
}
