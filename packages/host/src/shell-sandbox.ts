import { execFile, spawn } from "node:child_process";
import { accessSync, constants, promises as fs, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { cooperHome, resolveSandboxProjectRoot } from "@cooper/core";
import type { CommandShell, ShellSandbox, ShellSandboxPlatform, ShellSandboxRequest, ShellSandboxResult, ShellSandboxSettings, ShellSandboxSupport } from "@cooper/core";

const maxReplyBytes = 512 * 1024;
const shutdownGraceMs = 5_000;

const replySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("exited"), code: z.number().int(), stdout: z.string(), stderr: z.string() }),
  z.object({ kind: z.literal("timed-out"), stdout: z.string(), stderr: z.string() }),
  z.object({ kind: z.literal("cancelled") }),
  z.object({ kind: z.literal("error"), message: z.string() }),
]);

const supportSchema = z.object({
  isSupported: z.boolean(),
  reason: z.string().nullable().optional(),
  availableMethods: z.array(z.string()),
  bubblewrapNetwork: z.object({
    proxyEnforcement: z.enum(["supported", "unsupported"]),
    warnings: z.array(z.string()),
  }).optional(),
});

const execFileAsync = promisify(execFile);

export function windowsAgentShell(appDirectory: string): CommandShell | undefined {
  if (process.platform !== "win32") return undefined;
  const executable = path.resolve(appDirectory, "powershell", "pwsh.exe");
  try {
    if (statSync(executable).isFile()) return { kind: "pwsh", executable };
  } catch {
    // Source and npm builds can use the host shell without a bundled runtime.
  }
  return undefined;
}

export const shellSandboxPlatform: ShellSandboxPlatform | undefined =
  process.platform === "linux" ? "linux" : undefined;

/** Only exact, explicitly configured workspaces receive outbound access. */
export function linuxWorkspaceNetwork(root: string, workspaces?: readonly string[]): boolean {
  if (shellSandboxPlatform !== "linux" || !workspaces?.length) return false;
  let workspace: string;
  try { workspace = realpathSync(root); }
  catch { return false; }
  return workspaces.some((entry) => path.resolve(entry) === workspace);
}

export function localShellSandbox(appDirectory: string): ShellSandbox | undefined {
  if (shellSandboxPlatform !== "linux") return undefined;
  const executable = findShellSandboxExecutable(appDirectory);
  if (executable === undefined) return undefined;
  const run: ShellSandbox = (request, signal) => runLinuxShell(executable, request, signal);
  let support: Promise<ShellSandboxSupport> | undefined;
  run.probe = () => (support ??= probeLinuxShellSandbox(executable));
  return run;
}

function findShellSandboxExecutable(appDirectory: string): string | undefined {
  const name = "cooper-shell-sandbox";
  for (const executable of [
    path.resolve(appDirectory, "sandbox", `linux-${process.arch}`, name),
    path.resolve(appDirectory, name),
  ]) {
    try {
      if (!statSync(executable).isFile()) continue;
      accessSync(executable, constants.X_OK);
    } catch {
      continue;
    }
    return executable;
  }
  return undefined;
}

async function probeLinuxShellSandbox(executable: string): Promise<ShellSandboxSupport> {
  const { stdout } = await execFileAsync(executable, ["--probe"], {
    timeout: 5_000,
    maxBuffer: 64 * 1024,
    windowsHide: true,
    env: process.env,
  });
  return supportSchema.parse(JSON.parse(stdout));
}

const userToolBinRoots = [
  ".local/bin",
  ".cargo/bin",
  "go/bin",
  ".volta/bin",
  ".bun/bin",
  ".deno/bin",
  ".local/share/pnpm",
] as const;

const userToolRoots = [
  ...userToolBinRoots,
  ".local/lib",
  ".rustup",
  ".local/share/fnm",
  ".local/opt",
  ".nvm/versions/node",
  ".sdkman/candidates",
] as const;

function pathContains(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

/**
 * User-level tool directories that may be exposed read-only to the sandbox.
 *
 * Whole-home access is deliberately not granted: PATH entries are filtered to
 * known toolchain roots so `.ssh`, `.aws`, and other profile data stay hidden.
 */
export function linuxSandboxUserToolPaths(
  home: string,
  hostPath: string = process.env.PATH ?? "",
): { roots: string[]; binRoots: string[]; pathEntries: string[] } {
  const roots = userToolRoots.map((entry) => path.resolve(home, entry));
  const binRoots = userToolBinRoots.map((entry) => path.resolve(home, entry));
  const rootSet = new Set(roots);
  const pathEntries = hostPath
    .split(path.delimiter)
    .filter(Boolean)
    .map((entry) => path.resolve(entry))
    .filter((entry, index, entries) =>
      entries.indexOf(entry) === index && [...rootSet].some((root) => pathContains(root, entry)));
  return { roots, binRoots, pathEntries };
}

async function runLinuxShell(
  executable: string,
  request: ShellSandboxRequest,
  signal?: AbortSignal,
): Promise<ShellSandboxResult> {
  if (signal?.aborted) return { kind: "cancelled" };
  const [helper, shell, workspace, cwd, home, temp] = await Promise.all([
    fs.realpath(executable), fs.realpath(request.executable), resolveSandboxProjectRoot(request.root),
    fs.realpath(request.cwd), fs.realpath(os.homedir()), fs.realpath(os.tmpdir()),
  ]);
  const configHome = await fs.realpath(cooperHome()).catch(() => cooperHome());
  if (inside(workspace, helper)) {
    throw new Error(
      "The shell sandbox helper is inside the writable workspace. "
      + "Set COOPER_LINUX_RUNTIME_DIR to a runtime directory outside the workspace, or choose a different workspace.",
    );
  }
  if (!inside(workspace, cwd)) {
    throw new Error("The command working directory must be inside the workspace.");
  }
  if (inside(workspace, temp)) {
    throw new Error("Choose a project directory separate from the system temp directory.");
  }
  const scratch = await fs.mkdtemp(path.join(temp, "cooper-shell-"));
  try {
    const toolPaths = new Set(["/usr/local/bin", "/usr/bin", "/bin"]);
    const readOnly = new Set<string>();
    const readWrite = new Set<string>([workspace, scratch]);
    const userToolPaths = linuxSandboxUserToolPaths(home);
    const allowed = (resolved: string): boolean => {
      if (inside(workspace, resolved) || inside(resolved, workspace) || inside(configHome, resolved)) return false;
      // Never expose the profile root or one of its ancestors. Individual
      // user tool roots below the profile are explicitly allowlisted.
      if (pathContains(resolved, home)) return false;
      if (pathContains(home, resolved)) {
        return userToolPaths.roots.some((root) => pathContains(root, resolved));
      }
      return true;
    };
    const addReadOnly = async (directory: string): Promise<string | undefined> => {
      const resolved = await fs.realpath(directory).catch(() => undefined);
      if (!resolved || !allowed(resolved)) return undefined;
      readOnly.add(resolved);
      return resolved;
    };
    const addPath = async (directory: string): Promise<void> => {
      const resolved = await addReadOnly(directory);
      if (resolved) toolPaths.add(resolved);
    };

    await addReadOnly("/usr/local");
    toolPaths.add("/usr/local/bin");
    await addPath(path.dirname(shell));
    await addPath(path.dirname(process.execPath));
    for (const root of userToolPaths.roots) await addReadOnly(root);
    for (const binRoot of userToolPaths.binRoots) await addPath(binRoot);
    for (const entry of userToolPaths.pathEntries) await addPath(entry);

    const settings: ShellSandboxSettings | undefined = request.settings;
    const forbiddenPath = (candidate: string): boolean =>
      inside(workspace, candidate) || inside(candidate, workspace)
      || inside(configHome, candidate) || inside(candidate, configHome)
      || inside(candidate, home);
    const reservedEnv = new Set(["PATH", "HOME", "TMPDIR"]);
    for (const [key, value] of Object.entries(settings?.env ?? {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes("\0")) {
        throw new Error(`shellSandbox.env contains an invalid variable: ${key}`);
      }
      if (reservedEnv.has(key) || key.startsWith("XDG_")) {
        throw new Error(`shellSandbox.env cannot replace sandbox ${key}.`);
      }
    }
    const configuredReadOnly: string[] = [];
    for (const entry of settings?.readOnly ?? []) {
      if (!path.isAbsolute(entry)) throw new Error(`shellSandbox.readOnly must be absolute: ${entry}`);
      const resolved = await fs.realpath(entry).catch(() => undefined);
      if (!resolved) throw new Error(`shellSandbox.readOnly path does not exist: ${entry}`);
      if (forbiddenPath(resolved)) {
        throw new Error(`shellSandbox.readOnly path overlaps the workspace, Cooper configuration, or profile root: ${entry}`);
      }
      configuredReadOnly.push(resolved);
      readOnly.add(resolved);
    }
    const configuredReadWrite: string[] = [];
    for (const entry of settings?.readWrite ?? []) {
      if (!path.isAbsolute(entry)) throw new Error(`shellSandbox.readWrite must be absolute: ${entry}`);
      if (forbiddenPath(path.resolve(entry))) {
        throw new Error(`shellSandbox.readWrite path overlaps the workspace, Cooper configuration, or profile root: ${entry}`);
      }
      await fs.mkdir(entry, { recursive: true });
      const resolved = await fs.realpath(entry);
      if (forbiddenPath(resolved)) {
        throw new Error(`shellSandbox.readWrite path overlaps the workspace, Cooper configuration, or profile root: ${entry}`);
      }
      configuredReadWrite.push(resolved);
      readWrite.add(resolved);
    }

    const rustupHome = path.join(home, ".rustup");
    const hasRustup = await fs.stat(rustupHome)
      .then((stat) => stat.isDirectory())
      .catch(() => false);
    const baseEnv: Record<string, string> = {
      PATH: [...toolPaths].join(path.delimiter),
      HOME: scratch,
      TMPDIR: scratch,
      XDG_CACHE_HOME: path.join(scratch, "cache"),
      XDG_CONFIG_HOME: path.join(scratch, "config"),
      XDG_DATA_HOME: path.join(scratch, "data"),
      LANG: "C.UTF-8",
      // rustup's shim reads the real toolchain directory even when HOME is
      // redirected to the per-command scratch directory. The directory stays
      // read-only; persistent overrides still require explicit configuration.
      ...(hasRustup ? { RUSTUP_HOME: rustupHome } : {}),
    };
    const env = Object.entries({ ...baseEnv, ...(settings?.env ?? {}) });
    const payload = JSON.stringify({
      protocol: 1,
      argv: [shell, ...request.args],
      cwd,
      env,
      timeoutMs: request.timeoutMs,
      readOnly: [...readOnly],
      readWrite: [...readWrite],
      denied: [".git", ".cooper", ".env"].map((name) => path.join(workspace, name)),
      network: request.network === true,
    });
    return await runHelper(helper, payload, request.timeoutMs, signal, { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" });
  } finally {
    await fs.rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function runHelper(
  helper: string,
  payload: string,
  timeoutMs: number,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<ShellSandboxResult> {
  if (signal?.aborted) return Promise.resolve({ kind: "cancelled" });
  return new Promise((resolve, reject) => {
    const child = spawn(helper, [], { cwd: path.dirname(helper), env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    const stdout: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    let watchdog = setTimeout(() => stop("Shell sandbox did not respond."), timeoutMs + shutdownGraceMs);

    function stop(message: string): void {
      failure ??= new Error(message);
      child.kill();
    }

    function cancel(): void {
      // EOF requests native job termination. Force-close the helper if it stalls.
      child.stdin.end();
      clearTimeout(watchdog);
      watchdog = setTimeout(() => stop("Shell sandbox did not confirm cancellation."), shutdownGraceMs);
    }

    child.stdin.on("error", () => { /* The helper may have already exited. */ });
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxReplyBytes) stop("Shell sandbox response was too large.");
      else stdout.push(chunk);
    });
    child.on("error", (error) => { failure ??= error; });
    child.once("close", (code) => {
      clearTimeout(watchdog);
      signal?.removeEventListener("abort", cancel);
      if (failure) return reject(failure);
      if (code !== 0) return reject(new Error(`Shell sandbox failed (exit code ${code ?? "unknown"}).`));
      try {
        const reply = replySchema.parse(JSON.parse(Buffer.concat(stdout).toString("utf8")));
        if (reply.kind === "error") return reject(new Error(reply.message));
        resolve(signal?.aborted ? { kind: "cancelled" } : reply);
      } catch {
        reject(new Error("Shell sandbox returned an invalid response."));
      }
    });
    child.stdin.write(payload + "\n");
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}
