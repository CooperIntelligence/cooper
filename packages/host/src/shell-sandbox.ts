import { execFile, spawn } from "node:child_process";
import { accessSync, constants, promises as fs, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { cooperHome, resolveSandboxProjectRoot, workspaceKey } from "@cooper/core";
import type { CommandShell, ShellSandbox, ShellSandboxPlatform, ShellSandboxRequest, ShellSandboxResult, ShellSandboxSettings, ShellSandboxSupport } from "@cooper/core";
import { startNetworkProxy, type NetworkProxy } from "./network-proxy.js";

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

/**
 * Persistent home for sandboxed commands, scoped to one workspace.
 *
 * A per-command scratch home loses every cache and download when the command
 * exits, leaving the workspace as the only writable place that survives. That
 * pushes agents to litter the project with caches. This directory lives under
 * Cooper's own state instead: it persists across commands and sessions, stays
 * out of the project, and is kept separate for each workspace.
 *
 * It is the only Cooper state subtree that may enter the sandbox. The bind is
 * this exact directory, never `projects/<key>` or `cooperHome()`: config,
 * sessions, MCP config, and network grants stay outside the mount namespace.
 * User-supplied `readOnly` / `readWrite` paths still cannot touch the state
 * directory; this carve-out is host-constructed.
 */
export function linuxSandboxHome(root: string, home: string = cooperHome()): string {
  return path.join(home, "projects", workspaceKey(path.resolve(root)), "sandbox", "home");
}

type HostGpu = { devices: string[]; libraryPaths: string[] };

async function existingPath(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Device nodes and driver directories a GPU command needs. WSL2 exposes the
 * host GPU as `/dev/dxg`; native Linux exposes `/dev/nvidia*` or `/dev/dri/*`.
 * The paths are only used when the user explicitly enables GPU access.
 */
async function hostGpuPaths(): Promise<HostGpu> {
  const devices: string[] = [];
  const libraryPaths: string[] = [];
  if (await existingPath("/dev/dxg")) devices.push("/dev/dxg");
  if (await existingPath("/usr/lib/wsl/lib")) libraryPaths.push("/usr/lib/wsl/lib");
  if (devices.length === 0) {
    try {
      for (const name of await fs.readdir("/dev")) {
        if (/^nvidia\d+$/.test(name) ||
          ["nvidiactl", "nvidia-uvm", "nvidia-uvm-tools", "nvidia-modeset"].includes(name)) {
          devices.push(path.join("/dev", name));
        }
      }
    } catch {
      // No /dev listing: fall through to /dev/dri.
    }
    try {
      for (const name of await fs.readdir("/dev/dri")) {
        devices.push(path.join("/dev/dri", name));
      }
    } catch {
      // No DRI devices.
    }
  }
  for (const candidate of ["/usr/lib/x86_64-linux-gnu", "/usr/lib64", "/usr/local/cuda/lib64"]) {
    if (await existingPath(candidate)) libraryPaths.push(candidate);
  }
  return { devices, libraryPaths };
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
  const sandboxHome = linuxSandboxHome(workspace);
  if (inside(workspace, sandboxHome)) {
    throw new Error("The sandbox home must stay outside the workspace.");
  }
  const scratch = await fs.mkdtemp(path.join(temp, "cooper-shell-"));
  let proxy: NetworkProxy | undefined;
  let proxyDir: string | undefined;
  try {
    await fs.mkdir(sandboxHome, { recursive: true, mode: 0o700 });
    const toolPaths = new Set(["/usr/local/bin", "/usr/bin", "/bin"]);
    const readOnly = new Set<string>();
    // Exactly three writable mounts: the workspace, the per-command temp, and
    // the dedicated sandbox home. `sandboxHome` is the sole Cooper state
    // carve-out; bind only that leaf so sibling sessions/config never appear.
    const readWrite = new Set<string>([workspace, scratch, sandboxHome]);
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
    // User-supplied mounts may never overlap Cooper's state. The internal
    // `sandboxHome` carve-out is added above and deliberately bypasses this
    // check; it is constructed by the host, not accepted from configuration.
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

    const gpu = settings?.gpu ? await hostGpuPaths() : { devices: [], libraryPaths: [] };
    const devices = [...new Set([...(request.devices ?? []), ...gpu.devices])];
    const gpuLibraries: string[] = [];
    for (const library of gpu.libraryPaths) {
      const resolved = await addReadOnly(library);
      if (resolved) {
        gpuLibraries.push(resolved);
        if (resolved === "/usr/lib/wsl/lib") toolPaths.add(resolved);
      }
    }

    // Git needs to read and write .git/index, objects and refs, but hooks and
    // config are code/config surfaces. The workspace bind makes .git writable;
    // these two read-only binds override it without blocking normal git use.
    for (const relative of [".git/hooks", ".git/config"]) {
      const candidate = path.join(workspace, relative);
      if (!await existingPath(candidate)) continue;
      try {
        readOnly.add(await fs.realpath(candidate));
      } catch {
        // A dangling or unreadable git path is not a reason to fail the run.
      }
    }

    const rustupHome = path.join(home, ".rustup");
    const hasRustup = await fs.stat(rustupHome)
      .then((stat) => stat.isDirectory())
      .catch(() => false);
    const baseEnv: Record<string, string> = {
      PATH: [...toolPaths].join(path.delimiter),
      HOME: sandboxHome,
      // Temp files stay per-command: they are scratch, not cache, and should
      // not accumulate in the persistent home.
      TMPDIR: scratch,
      XDG_CACHE_HOME: path.join(sandboxHome, ".cache"),
      XDG_CONFIG_HOME: path.join(sandboxHome, ".config"),
      XDG_DATA_HOME: path.join(sandboxHome, ".local", "share"),
      LANG: "C.UTF-8",
      ...(gpuLibraries.length > 0 ? { LD_LIBRARY_PATH: gpuLibraries.join(path.delimiter) } : {}),
      // rustup's shim reads the real toolchain directory even when HOME is
      // redirected to the per-command scratch directory. The directory stays
      // read-only; persistent overrides still require explicit configuration.
      ...(hasRustup ? { RUSTUP_HOME: rustupHome } : {}),
    };
    const env = Object.entries({ ...baseEnv, ...(settings?.env ?? {}) });
    if (request.networkApprove) {
      proxyDir = await fs.mkdtemp(path.join(temp, "cooper-net-"));
      const approve = request.networkApprove;
      proxy = await startNetworkProxy({
        socketPath: path.join(proxyDir, "proxy.sock"),
        allowAll: request.network === true,
        ask: async (host, port) =>
          (await approve({ host, port, command: request.networkCommand ?? request.args.join(" ") })) !== "deny",
        parentProxy: process.env.HTTPS_PROXY ?? process.env.https_proxy
          ?? process.env.HTTP_PROXY ?? process.env.http_proxy,
      });
    }
    const payload = JSON.stringify({
      protocol: 1,
      argv: [shell, ...request.args],
      cwd,
      env,
      timeoutMs: request.timeoutMs,
      readOnly: [...readOnly],
      readWrite: [...readWrite],
      denied: [".cooper", ".env"].map((name) => path.join(workspace, name)),
      network: proxy === undefined && request.network === true,
      ...(proxy === undefined ? {} : {
        networkProxy: { socketPath: proxy.socketPath, helperPath: helper },
      }),
      devices,
    });
    const result = await runHelper(helper, payload, request.timeoutMs, signal, { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" });
    const blocked = proxy?.denied ?? [];
    if (blocked.length === 0 || result.kind === "cancelled") return result;
    const prefix = result.stderr.length > 0 && !result.stderr.endsWith("\n") ? "\n" : "";
    return {
      ...result,
      stderr: `${result.stderr}${prefix}Cooper blocked network access to: ${blocked.join(", ")}\n`,
    };
  } finally {
    await proxy?.close().catch(() => undefined);
    if (proxyDir !== undefined) {
      await fs.rm(proxyDir, { recursive: true, force: true }).catch(() => undefined);
    }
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
