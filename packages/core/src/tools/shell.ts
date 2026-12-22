import { spawn, type SpawnOptions } from "node:child_process";
import { accessSync, constants, lstatSync, promises as fs, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { analyzeShell } from "../permission/shell.js";
import { resolveInRoot } from "./paths.js";
import type { Tool, ToolResult } from "./tool.js";

const MAX_STREAM_CHARS = 60_000;
const MAX_OUTPUT_CHARS = 30_000;
// Match the variable in raw command text, including braced and PowerShell-scoped forms.
const HOME_VARIABLE = /\$(?:\{[#!]?)?(?:(?:env|global|local|private|script|using|variable):)?home(?![\p{L}\p{N}_])/iu;
// PowerShell also lets scripts rebind the automatic variable by name.
const HOME_VARIABLE_REBIND = /\b(?:Set|New|Remove)-Variable\b(?:\s+['"]?home['"]?(?![\p{L}\p{N}_])|\s+-Name\s+['"]?home['"]?(?![\p{L}\p{N}_]))/iu;
const HOME_VARIABLE_BLOCKED =
  "PowerShell commands that reference or rebind $HOME are blocked in the host shell: " +
  "PowerShell variable names are case-insensitive, so `$home = ...` would overwrite the automatic `$HOME` variable. " +
  "Use a different variable name such as `$workDir`. No command was started.";

function blocksPowerShellHome(command: string): boolean {
  return HOME_VARIABLE.test(command) || HOME_VARIABLE_REBIND.test(command);
}

export const commandShellKinds = [
  "powershell", "pwsh", "cmd", "sh", "bash", "zsh", "git-bash",
] as const;

export type CommandShell = {
  kind: (typeof commandShellKinds)[number];
  executable: string;
};

const windows = process.platform === "win32";
const windowsDirectory = process.env.SystemRoot || "C:\\Windows";
const system32 = path.join(windowsDirectory, "System32");
const systemPowerShell = path.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
const systemCmd = path.join(system32, "cmd.exe");

export function isWindowsStorePowerShellAlias(executable: string): boolean {
  const localData = process.env.LOCALAPPDATA;
  if (!windows || !localData || !path.isAbsolute(localData)) return false;
  const aliasDirectory = path.join(localData, "Microsoft", "WindowsApps");
  return [
    path.join(aliasDirectory, "pwsh.exe"),
    path.join(aliasDirectory, "Microsoft.PowerShell_8wekyb3d8bbwe", "pwsh.exe"),
  ].some((candidate) => path.relative(candidate, executable) === "");
}

export function resolveCommandShell(settings?: {
  kind: CommandShell["kind"];
  executable?: string;
}): CommandShell {
  if (settings === undefined) {
    switch (process.platform) {
      case "win32":
        return { kind: "powershell", executable: systemPowerShell };
      case "linux":
        return { kind: "bash", executable: "/bin/bash" };
      case "darwin":
        return { kind: "zsh", executable: "/bin/zsh" };
      default:
        return { kind: "sh", executable: "/bin/sh" };
    }
  }

  const { kind, executable } = settings;
  if (!windows && (kind === "powershell" || kind === "cmd" || kind === "git-bash")) {
    throw new Error(`Command shell "${kind}" is only available on Windows.`);
  }
  if (executable !== undefined && (
    !path.isAbsolute(executable) || (windows && /^[\\/](?![\\/])/.test(executable))
  )) {
    throw new Error("shell.executable must be an absolute path.");
  }
  if (windows && kind === "bash" && executable === undefined) {
    throw new Error('Set an absolute shell.executable for "bash" on Windows, or use "git-bash".');
  }

  let candidates: string[];
  if (executable !== undefined) {
    candidates = [executable];
  } else if (kind === "powershell") {
    candidates = [systemPowerShell];
  } else if (kind === "cmd") {
    candidates = [systemCmd];
  } else if (kind === "sh" && !windows) {
    candidates = ["/bin/sh"];
  } else if (kind === "git-bash") {
    candidates = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
      .filter((directory): directory is string => directory !== undefined && path.isAbsolute(directory))
      .map((directory) => path.join(directory, "Git", "bin", "bash.exe"));
  } else {
    const name = windows ? `${kind}.exe` : kind;
    candidates = (process.env.PATH ?? "").split(path.delimiter)
      .map((directory) => directory.replace(/^"(.*)"$/, "$1"))
      .filter((directory) => path.isAbsolute(directory))
      .map((directory) => path.join(directory, name));
    if (windows && kind === "pwsh" && process.env.ProgramFiles && path.isAbsolute(process.env.ProgramFiles)) {
      candidates.push(path.join(process.env.ProgramFiles, "PowerShell", "7", name));
    }
  }

  for (const candidate of candidates) {
    if (kind === "pwsh" && isWindowsStorePowerShellAlias(candidate)) continue;
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return { kind, executable: candidate };
    } catch {
      // Continue to the next trusted installation or PATH entry.
    }
  }
  if (kind === "pwsh") {
    const alias = candidates.find((candidate) => {
      if (!isWindowsStorePowerShellAlias(candidate)) return false;
      try {
        // App execution aliases are reparse points. stat() tries to follow
        // them and can fail even though Windows can launch the alias.
        const entry = lstatSync(candidate);
        if (entry.isDirectory()) return false;
        accessSync(candidate, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
    if (alias) return { kind, executable: alias };
  }
  const hint = windows && kind === "pwsh"
    ? "Set shell.executable to your PowerShell 7 executable in config.json."
    : "Check shell in config.json.";
  throw new Error(`Command shell "${kind}" was not found${executable ? ` at "${executable}"` : ""}. ${hint}`);
}

function shellArgs(kind: CommandShell["kind"], command: string, stopOnError = false): string[] {
  if (kind === "powershell" || kind === "pwsh") {
    const script = [
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
      "$OutputEncoding = [Console]::OutputEncoding",
      "$ProgressPreference = 'SilentlyContinue'",
      ...(stopOnError ? ["$ErrorActionPreference = 'Stop'"] : []),
      command,
      "if ($?) { exit 0 }",
      "if ($LASTEXITCODE) { exit $LASTEXITCODE }",
      "exit 1",
    ].join("\n");
    // Windows PowerShell serializes diagnostics as CLIXML with -EncodedCommand.
    // Decode the script inside -Command to keep both quoting and text output.
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const launcher =
      `$cooperCommand = [ScriptBlock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encoded}'))); & $cooperCommand`;
    return [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text",
      "-Command", launcher,
    ];
  }
  if (kind === "bash" || kind === "git-bash") {
    return ["--noprofile", "--norc", "-c", command];
  }
  if (kind === "zsh") return ["-f", "-c", command];
  return ["-c", command];
}

function appendCapped(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length > MAX_STREAM_CHARS
    ? next.slice(-MAX_STREAM_CHARS)
    : next;
}

function truncateOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const half = Math.floor(MAX_OUTPUT_CHARS / 2);
  return `${text.slice(0, half)}\n\n[… output truncated …]\n\n${text.slice(-half)}`;
}

function commandResult(
  code: number | null,
  stdout: string,
  stderr: string,
  status?: string,
  signal?: NodeJS.Signals | null,
): ToolResult {
  const sections: string[] = [];
  if (status) sections.push(status);
  sections.push(`exit code: ${code ?? "unknown"}${signal ? ` (signal ${signal})` : ""}`);
  if (stdout.trim()) sections.push(stdout.trimEnd());
  if (stderr.trim()) sections.push(`[stderr]\n${stderr.trimEnd()}`);
  if (!stdout.trim() && !stderr.trim()) sections.push("(no output)");
  return { content: truncateOutput(sections.join("\n\n")), isError: status !== undefined || code !== 0 };
}

function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      // Best effort only.
    }
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Best effort only.
    }
  }
}

function runProcess(
  shell: CommandShell,
  command: string,
  cwd: string,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<ToolResult> {
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let stopped: "timeout" | "abort" | undefined;
    let finished = false;

    let child;
    try {
      const options: SpawnOptions = {
        cwd,
        windowsHide: true,
        detached: !windows,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      };
      // Node handles cmd.exe's /d /s /c quoting rules.
      child = shell.kind === "cmd"
        ? spawn(command, { ...options, shell: shell.executable })
        : spawn(shell.executable, shellArgs(shell.kind, command), options);
    } catch (error) {
      resolvePromise({
        content: `Error: failed to start command: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      });
      return;
    }

    const stop = (reason: typeof stopped) => {
      if (finished || stopped !== undefined) return;
      stopped = reason;
      if (child.pid !== undefined) killProcessTree(child.pid);
      else child.kill("SIGKILL");
    };
    const abort = () => stop("abort");
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    const finish = () => {
      finished = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", abort);
    };

    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = appendCapped(stderr, chunk);
    });

    child.on("error", (error) => {
      if (finished) return;
      finish();
      const detail = (error as NodeJS.ErrnoException).code === "ENOENT"
        ? `Could not launch ${shell.executable} in ${cwd}. Check the working directory and shell setting in config.json.`
        : `Error: failed to run command: ${error.message}`;
      resolvePromise({
        content: detail,
        isError: true,
      });
    });

    child.on("close", (code, signal) => {
      if (finished) return;
      finish();

      const status = stopped === "timeout" ? `Command timed out after ${timeoutMs}ms and was killed.`
        : stopped === "abort" ? "Command cancelled." : undefined;
      resolvePromise(commandResult(code, stdout, stderr, status, signal));
    });
    abortSignal?.addEventListener("abort", abort, { once: true });
    if (abortSignal?.aborted) abort();
  });
}

const runCommandSchema = z.object({
  command: z.string()
    .describe("Shell command to execute."),
  description: z
    .string()
    .trim()
    .min(1, "Explain the command's purpose and main effects for the user.")
    .overwrite((description) => description.replace(/\s+/g, " "))
    .describe("Briefly explain to the user why this command is needed and what it will do. Cover each significant step and side effect of a compound command."),
  cwd: z
    .string()
    .optional()
    .describe("Working directory relative to the workspace root. Defaults to the root."),
  timeout_ms: z
    .number()
    .int()
    .min(1000)
    .max(600_000)
    .optional()
    .describe("How long to wait for the command in milliseconds. Defaults to 120000. " +
      "When the limit is reached the command keeps running as a background job instead of being killed."),
  run_in_background: z
    .boolean()
    .optional()
    .describe("Start the command and return a job id immediately without waiting; " +
      "read its output later with job_output and stop it with job_kill."),
  job_timeout_ms: z
    .number()
    .int()
    .min(1000)
    .max(86_400_000)
    .optional()
    .describe("Total lifetime of the job in milliseconds from launch; when it expires the job is killed. " +
      "Optional; a job without one runs until it exits or is stopped."),
});

export function createRunCommandTool(shell: CommandShell): Tool<typeof runCommandSchema> {
  const shellName = shell.kind === "powershell" ? "Windows PowerShell 5.1"
    : shell.kind === "pwsh" ? "PowerShell (pwsh)" : shell.kind;
  const powerShell = shell.kind === "powershell" || shell.kind === "pwsh";
  const flavor = powerShell ? "powershell"
    : shell.kind === "cmd" ? "cmd" : "posix";
  async function resolveCwd(root: string, relative: string): Promise<string> {
    const cwd = await resolveInRoot(root, relative);
    const stat = await fs.stat(cwd).catch(() => null);
    if (!stat?.isDirectory()) throw new Error(`Not a directory: ${relative}`);
    return cwd;
  }
  return {
    name: "shell",
    aliases: ["run_command"],
    description:
      `Run a command in the workspace using ${shellName} on ${process.platform}. ` +
      "Use this shell's syntax. Returns combined output and the exit code. Commands require user approval. " +
      "Set run_in_background to start it as a job you can read and stop later.",
    inputSchema: runCommandSchema,
    capabilities: ["execute"],
    actionOf(input) {
      return {
        kind: input.run_in_background ? "exec.background" : "exec",
        command: input.command,
        analysis: analyzeShell(input.command, flavor),
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      };
    },
    summarize(input) {
      const background = input.run_in_background ? " · background" : "";
      return `${input.description} · [${shellName} · cwd: ${input.cwd ?? "."}]${background}\n$ ${input.command}`;
    },
    async preview(input, ctx) {
      if (powerShell && blocksPowerShellHome(input.command)) {
        return { kind: "invalid", reason: HOME_VARIABLE_BLOCKED };
      }
      if (input.run_in_background && ctx.jobs === undefined) {
        return { kind: "invalid", reason: "Background jobs are unavailable in this session." };
      }
      try {
        const relativeCwd = input.cwd ?? ".";
        const cwd = await resolveCwd(ctx.root, relativeCwd);
        const note = input.run_in_background
          ? "Runs in the background: returns a job id immediately and keeps running until it exits, is stopped, or reaches job_timeout_ms."
          : ctx.jobs !== undefined
            ? "If the command does not finish within the wait limit, it keeps running as a background job instead of being killed."
            : undefined;
        return {
          kind: "command", shell: shellName, executable: shell.executable,
          cwd, command: input.command, description: input.description,
          ...(note === undefined ? {} : { note }),
          async revalidate() {
            const current = await resolveCwd(ctx.root, relativeCwd).catch(() => null);
            return current === cwd;
          },
        };
      } catch (error) {
        return { kind: "invalid", reason: error instanceof Error ? error.message : String(error) };
      }
    },
    async execute(input, ctx, approvedPreview) {
      if (powerShell && blocksPowerShellHome(input.command)) {
        return { content: HOME_VARIABLE_BLOCKED, isError: true };
      }
      const cwd = await resolveCwd(ctx.root, input.cwd ?? ".");
      if (approvedPreview?.kind === "command" && cwd !== approvedPreview.cwd) {
        throw new Error("Command working directory changed after approval.");
      }
      ctx.signal?.throwIfAborted();
      const timeoutMs = input.timeout_ms ?? 120_000;

      if (input.run_in_background && ctx.jobs === undefined) {
        return {
          content: "Background jobs are unavailable in this session, so the command was not started.",
          isError: true,
        };
      }
      // Hosts without a job scope keep the legacy wait-then-kill behavior.
      if (ctx.jobs === undefined) {
        return runProcess(shell, input.command, cwd, timeoutMs, ctx.signal);
      }

      const isCmd = shell.kind === "cmd";
      const started = ctx.jobs.start({
        command: input.command,
        cwd,
        executable: isCmd ? input.command : shell.executable,
        args: isCmd ? [] : shellArgs(shell.kind, input.command),
        ...(isCmd ? { spawnOptions: { shell: shell.executable } } : {}),
        ...(input.job_timeout_ms === undefined ? {} : { deadlineMs: input.job_timeout_ms }),
      });
      if (!started.started) {
        return { content: `Error: ${started.reason}`, isError: true };
      }
      const jobId = started.job.id;

      if (input.run_in_background) {
        return {
          content: [
            `Started background job ${jobId}: ${input.command}`,
            `Read its output with job_output(job_id: "${jobId}"), stop it with job_kill(job_id: "${jobId}").`,
          ].join("\n"),
        };
      }

      // Foreground: wait up to the limit. The process keeps running past it,
      // so the wait limit is no longer a lifetime; abort still stops this call.
      let onAbort: (() => void) | undefined;
      const abortRace = new Promise<"abort">((resolve) => {
        if (ctx.signal === undefined) return;
        if (ctx.signal.aborted) {
          resolve("abort");
          return;
        }
        onAbort = () => resolve("abort");
        ctx.signal.addEventListener("abort", onAbort, { once: true });
      });
      let outcome: { exited: boolean } | "abort";
      try {
        outcome = await Promise.race([ctx.jobs.wait(jobId, timeoutMs), abortRace]);
      } finally {
        if (onAbort !== undefined && ctx.signal !== undefined) {
          ctx.signal.removeEventListener("abort", onAbort);
        }
      }

      if (outcome === "abort") {
        await ctx.jobs.kill(jobId);
        const chunk = await ctx.jobs.read(jobId);
        const status = chunk.status === "killed" ? "Command cancelled." : undefined;
        return commandResult(chunk.exitCode ?? null, chunk.stdout, chunk.stderr, status, chunk.signal ?? null);
      }

      const chunk = await ctx.jobs.read(jobId);
      if (chunk.status !== "running") {
        return commandResult(chunk.exitCode ?? null, chunk.stdout, chunk.stderr, undefined, chunk.signal ?? null);
      }

      const sections = [
        `Command is still running after ${timeoutMs}ms. It continues as background job ${jobId}.`,
        `Read its output with job_output(job_id: "${jobId}"), stop it with job_kill(job_id: "${jobId}").`,
      ];
      if (chunk.truncated) sections.push("[… older output dropped …]");
      if (chunk.stdout.trim()) sections.push(chunk.stdout.trimEnd());
      if (chunk.stderr.trim()) sections.push(`[stderr]\n${chunk.stderr.trimEnd()}`);
      if (!chunk.stdout.trim() && !chunk.stderr.trim()) sections.push("(no output yet)");
      return { content: truncateOutput(sections.join("\n\n")) };
    },
  };
}

export const runCommandTool = createRunCommandTool(resolveCommandShell());
