import { execFile } from "node:child_process";
import { accessSync, constants, promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { resolveInRoot } from "./paths.js";
import type { Tool, ToolContext, ToolPreview, ToolResult } from "./tool.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_CHARS = 48_000;
const DEFAULT_LOG_LIMIT = 12;
const MAX_LOG_LIMIT = 100;

let cachedGit: string | undefined;

/** Resolve git once so the sandbox request can carry an absolute executable. */
function gitExecutable(): string {
  if (cachedGit !== undefined) return cachedGit;
  const candidates = process.platform === "win32" ? ["git.exe", "git.cmd"] : ["git"];
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (directory === "") continue;
    for (const name of candidates) {
      const file = path.join(directory, name);
      try {
        accessSync(file, process.platform === "win32" ? constants.F_OK : constants.X_OK);
        cachedGit = file;
        return file;
      } catch {
        // Try the next PATH entry.
      }
    }
  }
  cachedGit = "git";
  return cachedGit;
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_EDITOR: "true",
    GIT_PAGER: "cat",
    GIT_OPTIONAL_LOCKS: "0",
    ...(process.platform === "win32" ? {} : { GIT_ASKPASS: "/bin/false" }),
  };
}

type GitRun = { code: number; stdout: string; stderr: string };

function runHostGit(
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = gitEnv(),
): Promise<GitRun> {
  return new Promise((resolve) => {
    execFile(
      gitExecutable(),
      args,
      {
        cwd,
        env,
        timeout: DEFAULT_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        ...(signal === undefined ? {} : { signal }),
      },
      (error, stdout, stderr) => {
        const rawCode = error === null ? 0 : (error as { code?: number | string }).code;
        const code = typeof rawCode === "number" ? rawCode : error === null ? 0 : 1;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

async function runGit(args: string[], cwd: string, ctx: ToolContext): Promise<GitRun> {
  if (ctx.requireShellSandbox) {
    if (!ctx.shellSandbox) {
      throw new Error("The shell sandbox is unavailable. No git command was started.");
    }
    const result = await ctx.shellSandbox({
      root: ctx.root,
      cwd,
      kind: "bash",
      executable: gitExecutable(),
      args,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      ...(ctx.shellNetwork ? { network: true } : {}),
      ...(ctx.shellSandboxSettings ? { settings: ctx.shellSandboxSettings } : {}),
    }, ctx.signal);
    switch (result.kind) {
      case "exited":
        return { code: result.code, stdout: result.stdout, stderr: result.stderr };
      case "timed-out":
        return {
          code: 1,
          stdout: result.stdout,
          stderr: `${result.stderr}\nGit command timed out.`,
        };
      case "cancelled":
        return { code: 1, stdout: "", stderr: "Git command cancelled." };
    }
  }
  return runHostGit(args, cwd, ctx.signal);
}

type GitIdentity = { name: string; email: string };

/**
 * Read the developer's git identity from local/global config. The identity
 * read is the only git operation allowed to see the global config; command
 * execution still runs with GIT_CONFIG_GLOBAL disabled.
 */
async function identityFor(cwd: string): Promise<GitIdentity | undefined> {
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const [name, email] = await Promise.all([
    runHostGit(["config", "--get", "user.name"], cwd, undefined, env),
    runHostGit(["config", "--get", "user.email"], cwd, undefined, env),
  ]);
  if (name.code !== 0 || email.code !== 0) return undefined;
  const value = { name: name.stdout.trim(), email: email.stdout.trim() };
  return value.name !== "" && value.email !== "" ? value : undefined;
}

function formatResult(run: GitRun): ToolResult {
  const parts: string[] = [];
  if (run.stdout.trim()) parts.push(run.stdout.trimEnd());
  if (run.stderr.trim()) parts.push(`[stderr]\n${run.stderr.trimEnd()}`);
  if (parts.length === 0) parts.push("(no output)");
  parts.push(`exit code: ${run.code}`);
  const content = parts.join("\n\n");
  return {
    content: content.length > MAX_OUTPUT_CHARS
      ? `${content.slice(0, MAX_OUTPUT_CHARS)}\n\n[truncated]`
      : content,
    isError: run.code !== 0,
  };
}

async function resolveCwd(ctx: ToolContext, input: string | undefined): Promise<string> {
  const cwd = await resolveInRoot(ctx.root, input ?? ".");
  const stat = await fs.stat(cwd).catch(() => null);
  if (!stat?.isDirectory()) throw new Error(`Not a directory: ${input ?? "."}`);
  return cwd;
}

async function resolvePaths(
  ctx: ToolContext,
  cwd: string,
  paths: readonly string[],
): Promise<string[]> {
  const resolved: string[] = [];
  for (const raw of paths) {
    const absolute = await resolveInRoot(ctx.root, path.resolve(cwd, raw));
    const relative = path.relative(cwd, absolute);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`Path "${raw}" is outside the working directory.`);
    }
    resolved.push(relative.split(path.sep).join("/"));
  }
  return resolved;
}

async function repoRoot(ctx: ToolContext, cwd: string): Promise<string> {
  const run = await runGit(["rev-parse", "--show-toplevel"], cwd, ctx);
  if (run.code !== 0) {
    throw new Error(run.stderr.trim() || "Not a git repository.");
  }
  return resolveInRoot(ctx.root, path.relative(ctx.root, run.stdout.trim()) || ".");
}

const cwdField = z.string().optional().describe("Working directory relative to the workspace root. Defaults to the workspace root.");

const gitSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("status"),
    cwd: cwdField,
  }),
  z.object({
    operation: z.literal("diff"),
    cwd: cwdField,
    staged: z.boolean().optional().describe("Show the staged diff (git diff --cached)."),
    paths: z.array(z.string()).optional().describe("Optional paths relative to cwd."),
  }),
  z.object({
    operation: z.literal("log"),
    cwd: cwdField,
    limit: z.number().int().min(1).max(MAX_LOG_LIMIT).optional().describe("Number of commits. Defaults to 12."),
  }),
  z.object({
    operation: z.literal("add"),
    cwd: cwdField,
    paths: z.array(z.string()).min(1).describe("Paths to stage, relative to cwd."),
  }),
  z.object({
    operation: z.literal("commit"),
    cwd: cwdField,
    message: z.string().trim().min(1).max(4_096).describe("Commit message."),
    all: z.boolean().optional().describe("Stage tracked changes before committing (git commit -a)."),
  }),
  z.object({
    operation: z.literal("init"),
    cwd: cwdField,
  }),
  z.object({
    operation: z.literal("hook_install"),
    cwd: cwdField,
    path: z.string().optional().describe("Hook file relative to cwd. Defaults to .githooks/pre-commit."),
  }),
]);

type GitInput = z.infer<typeof gitSchema>;

function summarizeGit(input: GitInput): string {
  switch (input.operation) {
    case "status": return "git status";
    case "diff": return `git diff${input.staged ? " --cached" : ""}${input.paths?.length ? ` -- ${input.paths.join(" ")}` : ""}`;
    case "log": return `git log -n${input.limit ?? DEFAULT_LOG_LIMIT}`;
    case "add": return `git add -- ${input.paths.join(" ")}`;
    case "commit": return `git commit${input.all ? " -a" : ""}: ${input.message.split(/\r?\n/, 1)[0] ?? input.message}`;
    case "init": return `git init in ${input.cwd ?? "."}`;
    case "hook_install": return `Install git hook ${input.path ?? ".githooks/pre-commit"}`;
  }
}

async function previewGit(input: GitInput, ctx: ToolContext): Promise<ToolPreview | undefined> {
  try {
    if (input.operation === "commit") {
      const cwd = await resolveCwd(ctx, input.cwd);
      const [stat, status] = await Promise.all([
        runGit(["diff", "--cached", "--stat"], cwd, ctx),
        runGit(["status", "--short"], cwd, ctx),
      ]);
      const text = [
        stat.stdout.trim() || "(nothing staged)",
        status.stdout.trim() ? `\nStatus:\n${status.stdout.trimEnd()}` : "",
      ].join("");
      return { kind: "text", title: `Commit: ${input.message.split(/\r?\n/, 1)[0] ?? input.message}`, text };
    }
    if (input.operation === "init") {
      return { kind: "text", title: "Initialize git repository", text: `git init --template= in ${input.cwd ?? "."}` };
    }
    if (input.operation === "hook_install") {
      const cwd = await resolveCwd(ctx, input.cwd);
      const root = await repoRoot(ctx, cwd);
      const hook = await resolveInRoot(ctx.root, path.resolve(cwd, input.path ?? ".githooks/pre-commit"));
      const relative = path.relative(root, hook);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        return { kind: "invalid", reason: "The hook must live inside the repository." };
      }
      if (path.dirname(relative) === ".") {
        return { kind: "invalid", reason: "The hook must live in a subdirectory of the repository." };
      }
      const content = await fs.readFile(hook, "utf8");
      return {
        kind: "text",
        title: `Install ${relative.split(path.sep).join("/")} as core.hooksPath`,
        text: `This hook runs on every matching git operation.\n\n${content}`,
      };
    }
  } catch (error) {
    return { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) };
  }
  return undefined;
}

export const gitTool: Tool<typeof gitSchema> = {
  name: "git",
  description:
    "Run structured git operations in the workspace. Read operations (status, diff, log) are read-only. " +
    "Mutating operations (add, commit, init) and hook installation go through the same permission engine as other tools. " +
    "Use hook_install to install a repository-tracked hook via core.hooksPath instead of writing .git/hooks.",
  inputSchema: gitSchema,
  capabilities: ["execute"],
  actionOf(input) {
    const cwd = input.cwd;
    switch (input.operation) {
      case "status":
      case "diff":
      case "log":
        return { kind: "git.read", operation: input.operation, ...(cwd === undefined ? {} : { cwd }) };
      case "add":
      case "commit":
      case "init":
        return { kind: "git.write", operation: input.operation, ...(cwd === undefined ? {} : { cwd }) };
      case "hook_install":
        return { kind: "git.hooks", operation: "hook_install", ...(cwd === undefined ? {} : { cwd }) };
    }
  },
  summarize: summarizeGit,
  preview: previewGit,
  async execute(input, ctx, approvedPreview) {
    const cwd = await resolveCwd(ctx, input.cwd);
    switch (input.operation) {
      case "status":
        return formatResult(await runGit(["status", "--short", "--branch"], cwd, ctx));
      case "diff": {
        const paths = input.paths === undefined ? [] : await resolvePaths(ctx, cwd, input.paths);
        return formatResult(await runGit([
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          ...(input.staged ? ["--cached"] : []),
          ...(paths.length > 0 ? ["--", ...paths] : []),
        ], cwd, ctx));
      }
      case "log":
        return formatResult(await runGit([
          "log",
          `-n${input.limit ?? DEFAULT_LOG_LIMIT}`,
          "--oneline",
          "--decorate",
        ], cwd, ctx));
      case "add": {
        const paths = await resolvePaths(ctx, cwd, input.paths);
        return formatResult(await runGit(["add", "--", ...paths], cwd, ctx));
      }
      case "commit": {
        const identity = await identityFor(cwd);
        if (identity === undefined) {
          throw new Error("Set user.name and user.email in git config before committing.");
        }
        return formatResult(await runGit([
          "-c", `user.name=${identity.name}`,
          "-c", `user.email=${identity.email}`,
          "commit",
          "-m",
          input.message,
          ...(input.all ? ["-a"] : []),
        ], cwd, ctx));
      }
      case "init": {
        const result = await runHostGit(["init", "--template="], cwd, ctx.signal);
        if (result.code === 0) {
          await fs.mkdir(path.join(cwd, ".git", "hooks"), { recursive: true });
        }
        return formatResult(result);
      }
      case "hook_install": {
        const root = await repoRoot(ctx, cwd);
        const hook = await resolveInRoot(ctx.root, path.resolve(cwd, input.path ?? ".githooks/pre-commit"));
        const relative = path.relative(root, hook);
        if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          throw new Error("The hook must live inside the repository.");
        }
        const hooksDir = path.dirname(relative);
        if (hooksDir === ".") {
          throw new Error("The hook must live in a subdirectory of the repository.");
        }
        const content = await fs.readFile(hook, "utf8");
        if (approvedPreview?.kind === "text" && !approvedPreview.text.includes(content)) {
          throw new Error("The hook changed after approval. Review it again.");
        }
        const relativeHook = relative.split(path.sep).join("/");
        const result = await runHostGit([
          "config",
          "--local",
          "core.hooksPath",
          hooksDir.split(path.sep).join("/"),
        ], root, ctx.signal);
        if (result.code !== 0) return formatResult(result);
        if (process.platform !== "win32") await fs.chmod(hook, 0o755);
        return {
          content: `Installed ${relativeHook} as core.hooksPath (${hooksDir.split(path.sep).join("/")}).`,
        };
      }
    }
  },
};
