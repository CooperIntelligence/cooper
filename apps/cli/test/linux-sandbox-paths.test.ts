import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { linuxSandboxHome, linuxSandboxUserToolPaths, localShellSandbox } from "@cooper/host";

describe("linux sandbox home", () => {
  const state = path.resolve("state");
  const workspace = path.resolve("work", "app");

  it("is fixed per workspace and lives outside it", () => {
    const home = linuxSandboxHome(workspace, state);

    expect(linuxSandboxHome(workspace, state)).toBe(home);
    expect(home.startsWith(path.join(state, "projects") + path.sep)).toBe(true);
    expect(path.relative(workspace, home).startsWith("..")).toBe(true);
  });

  it("is not shared between workspaces", () => {
    expect(linuxSandboxHome(path.resolve("work", "a"), state))
      .not.toBe(linuxSandboxHome(path.resolve("work", "b"), state));
  });
});

describe("linux sandbox user tool paths", () => {
  const home = path.resolve("home", "dev");
  const hostPath = [
    path.join(home, ".local", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(home, ".rustup", "toolchains", "stable", "bin"),
    path.join(home, ".ssh"),
    home,
    path.resolve("usr", "bin"),
  ].join(path.delimiter);

  it("keeps known user toolchain roots and filters the rest of the profile", () => {
    const result = linuxSandboxUserToolPaths(home, hostPath);

    expect(result.roots).toContain(path.join(home, ".local", "bin"));
    expect(result.roots).toContain(path.join(home, ".rustup"));
    expect(result.binRoots).toContain(path.join(home, ".cargo", "bin"));
    expect(result.pathEntries).toEqual([
      path.join(home, ".local", "bin"),
      path.join(home, ".cargo", "bin"),
      path.join(home, ".rustup", "toolchains", "stable", "bin"),
    ]);
    expect(result.pathEntries).not.toContain(path.join(home, ".ssh"));
    expect(result.pathEntries).not.toContain(home);
  });

  it("deduplicates repeated PATH entries", () => {
    const entry = path.join(home, ".local", "bin");
    const result = linuxSandboxUserToolPaths(home, [entry, entry].join(path.delimiter));

    expect(result.pathEntries).toEqual([entry]);
  });

  it.skipIf(process.platform !== "linux")("explains when the helper is inside the writable workspace", async () => {
    const appDirectory = await mkdtemp(path.join(os.tmpdir(), "cooper-sandbox-runtime-"));
    const helper = path.join(appDirectory, "cooper-shell-sandbox");
    try {
      await writeFile(helper, "#!/bin/sh\nexit 0\n");
      await chmod(helper, 0o755);
      const sandbox = localShellSandbox(appDirectory);
      expect(sandbox).toBeDefined();
      await expect(sandbox!({
        root: appDirectory,
        cwd: appDirectory,
        kind: "bash",
        executable: "/bin/bash",
        args: ["--noprofile", "--norc", "-c", "true"],
        timeoutMs: 1_000,
      })).rejects.toThrow(/helper is inside the writable workspace.*COOPER_LINUX_RUNTIME_DIR/s);
    } finally {
      await rm(appDirectory, { recursive: true, force: true });
    }
  });
});
