import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createRunCommandTool, gitTool, resolveCommandShell } from "../packages/core/src/index.js";
import { linuxWorkspaceNetwork, localShellSandbox } from "../packages/host/src/index.js";

assert.equal(process.platform, "linux", "This check requires the Linux kernel");
const runtime = process.argv[2];
assert.ok(runtime, "Pass the directory containing the Linux sandbox helper.");
const sandbox = localShellSandbox(runtime);
assert.ok(sandbox, "The Linux sandbox helper must be executable.");

const directory = await mkdtemp(path.join(os.tmpdir(), "cooper-linux-test-"));
const root = path.join(directory, "workspace");
const outsideDirectory = await mkdtemp(path.join(os.tmpdir(), "cooper-linux-outside-"));
const outside = path.join(outsideDirectory, "sentinel");
const shellTool = createRunCommandTool(resolveCommandShell({ kind: "bash" }));
const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const exists = async (file) => access(file).then(() => true, () => false);
let helper;
for (const candidate of [
  path.join(runtime, "cooper-shell-sandbox"),
  path.join(runtime, "sandbox", `linux-${process.arch}`, "cooper-shell-sandbox"),
]) {
  if (await exists(candidate)) {
    helper = candidate;
    break;
  }
}
assert.ok(helper, "The Linux sandbox helper must be next to the runtime or under sandbox/<arch>.");
const support = JSON.parse(execFileSync(helper, ["--probe"], { encoding: "utf8" }));
assert.equal(typeof support.isSupported, "boolean");
assert.ok(Array.isArray(support.availableMethods));
if (support.availableMethods.includes("bubblewrap")) {
  assert.ok(support.bubblewrapNetwork, "Bubblewrap support must report its network capability.");
  assert.ok(["supported", "unsupported"].includes(support.bubblewrapNetwork.proxyEnforcement));
}

async function execute(command, options = {}) {
  return shellTool.execute(
    { command, description: "Test Linux sandbox policy", timeout_ms: options.timeout ?? 30000 },
    {
      root, requireShellSandbox: true, shellSandbox: sandbox, shellNetwork: options.network,
      signal: options.signal, shellSandboxSettings: options.settings,
    },
  );
}

async function allow(command, options) {
  const result = await execute(command, options);
  assert.equal(result.isError, false, result.content);
  return result.content;
}

try {
  await mkdir(root);
  await writeFile(outside, "outside");
  await writeFile(path.join(root, ".env"), "test-marker");
  await symlink(outside, path.join(root, "external-link"));
  const alias = path.join(directory, "workspace-alias");
  await symlink(root, alias);
  assert.equal(linuxWorkspaceNetwork(root), false);
  assert.equal(linuxWorkspaceNetwork(root, [directory]), false);
  assert.equal(linuxWorkspaceNetwork(root, [root]), true);
  assert.equal(linuxWorkspaceNetwork(alias, [root]), true);
  assert.equal(linuxWorkspaceNetwork(root, [alias]), false);

  const homeProbeName = `cache-probe-${process.pid}`;
  const homeProbe = await execute(`echo "$HOME"; touch "$HOME/${homeProbeName}"`);
  assert.equal(homeProbe.isError, false, homeProbe.content);
  assert.match(homeProbe.content, /cooper-shell-/);
  assert.equal(await exists(path.join(os.homedir(), homeProbeName)), false);
  await allow("set -e; mkdir -p build/server; printf '%s\\n' \"it's working\" > build/server/check; touch \"$TMPDIR/cache-probe\"");
  assert.match(await allow("node --version"), /v\d+\.\d+/);
  if (await exists(path.join(os.homedir(), ".local", "bin", "uv"))) {
    assert.match(await allow("command -v uv"), /\.local[\\/]bin[\\/]uv/);
  }
  if (await exists(path.join(os.homedir(), ".cargo", "bin", "cargo"))) {
    assert.match(await allow("cargo --version"), /cargo \d+\.\d+/);
  }
  assert.equal(await readFile(path.join(root, "build/server/check"), "utf8"), "it's working\n");
  const denied = await execute("printf changed > " + quote(outside));
  assert.equal(denied.isError, true, denied.content);
  assert.equal((await execute("printf changed > external-link")).isError, true);
  assert.equal(await readFile(outside, "utf8"), "outside");
  const secret = await execute("cat .env");
  assert.ok(!secret.content.includes("test-marker"), secret.content);

  await unlink(path.join(root, ".env")).catch(() => undefined);
  await allow("git init -q");
  await allow("printf 'tracked\\n' > tracked.txt && git add -A && git -c user.name=Cooper -c user.email=cooper@example.com commit -qm init && git status --short");
  assert.match(await allow("git log --oneline"), /init/);
  const hookWrite = await execute("printf changed > .git/hooks/evil");
  assert.equal(hookWrite.isError, true, hookWrite.content);
  const configWrite = await execute("printf changed >> .git/config");
  assert.equal(configWrite.isError, true, configWrite.content);
  console.log("Git checkout works; hooks and config stay read-only.");

  execFileSync("git", ["config", "user.name", "Cooper"], { cwd: root });
  execFileSync("git", ["config", "user.email", "cooper@example.com"], { cwd: root });
  const gitContext = { root, requireShellSandbox: true, shellSandbox: sandbox };
  const gitStatus = await gitTool.execute({ operation: "status" }, gitContext);
  assert.equal(gitStatus.isError, false, gitStatus.content);
  await mkdir(path.join(root, ".githooks"), { recursive: true });
  await writeFile(path.join(root, ".githooks", "pre-commit"),
    "#!/bin/sh\necho GIT_TOOL_HOOK_RAN\n", { mode: 0o755 });
  const hooked = await gitTool.execute({ operation: "hook_install" }, gitContext);
  assert.equal(hooked.isError, undefined, hooked.content);
  await writeFile(path.join(root, "git-tool.txt"), "tool\n");
  const staged = await gitTool.execute({ operation: "add", paths: ["git-tool.txt"] }, gitContext);
  assert.equal(staged.isError, false, staged.content);
  const committed = await gitTool.execute({ operation: "commit", message: "via git tool" }, gitContext);
  assert.equal(committed.isError, false, committed.content);
  assert.match(committed.content, /GIT_TOOL_HOOK_RAN/);
  console.log("Git tool works through the sandbox; installed hook ran.");

  if (process.argv.includes("--gpu")) {
    const gpu = await execute("nvidia-smi -L", { settings: { gpu: true } });
    assert.equal(gpu.isError, false, gpu.content);
    assert.match(gpu.content, /GPU|NVIDIA/i);
    console.log("GPU device passthrough verified.");
  }

  const configuredCache = path.join(directory, "sandbox-cache");
  await allow("test -d \"$COOPER_SANDBOX_CACHE\" && touch \"$COOPER_SANDBOX_CACHE/marker\"", {
    settings: { readWrite: [configuredCache], env: { COOPER_SANDBOX_CACHE: configuredCache } },
  });
  assert.ok(await exists(path.join(configuredCache, "marker")));
  console.log("Offline workspace, private temp, protected file and outside writes verified.");

  const controller = new AbortController();
  const running = execute("(sleep 3; touch leaked) & touch started; wait", { signal: controller.signal });
  try {
    for (let attempt = 0; attempt < 100 && !await exists(path.join(root, "started")); attempt++) {
      await wait(20);
    }
    assert.ok(await exists(path.join(root, "started")), "The background process was not started.");
  } finally {
    controller.abort();
    assert.match((await running).content, /cancelled/i);
  }
  await wait(3200);
  assert.equal(await exists(path.join(root, "leaked")), false);
  console.log("Cancellation reaped background descendants.");

  const networkProbe = "node -e " + quote("fetch('https://registry.npmjs.org/is-number',{signal:AbortSignal.timeout(5000)}).then(r=>{if(!r.ok)process.exitCode=1},()=>process.exitCode=1)");
  assert.equal((await execute(networkProbe)).isError, true, "Default namespace reached the public internet");
  console.log("Default shell network blocked.");
  if (process.argv.includes("--online")) {
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "cooper-linux-test", private: true, dependencies: { "is-number": "7.0.0" },
    }));
    assert.equal((await execute("printf changed > " + quote(outside), { network: true })).isError, true);
    await allow("npm install --ignore-scripts --no-fund --no-audit --fetch-retries=0 --fetch-timeout=12000", { network: true });
    assert.ok(await exists(path.join(root, "node_modules/is-number/package.json")));
    assert.equal(await readFile(outside, "utf8"), "outside");
    console.log("Outbound grant installed a real npm dependency with the filesystem boundary intact.");
  }
  if (process.argv.includes("--next")) {
    await Promise.all([unlink(path.join(root, "external-link")), unlink(path.join(root, ".env"))]);
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "cooper-linux-next-test", private: true, scripts: { build: "next build" },
      dependencies: { next: "15.5.29", react: "19.1.0", "react-dom": "19.1.0" },
    }));
    await mkdir(path.join(root, "app/contact"), { recursive: true });
    await writeFile(path.join(root, "app/layout.jsx"), "export default function Layout({ children }) { return <html><body>{children}</body></html>; }\n");
    await writeFile(path.join(root, "app/contact/page.jsx"), "export default function Page() { return <h1>Contact</h1>; }\n");
    await writeFile(path.join(root, "next.config.mjs"), "export default { experimental: { cpus: 2 } };\n");
    // Prepare the fixture outside confinement. The separate --online case
    // verifies package downloads inside the sandbox.
    execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--fetch-retries=2"], {
      cwd: root,
      stdio: "inherit",
      timeout: 150000,
    });
    await allow("NEXT_TELEMETRY_DISABLED=1 npm run build", { timeout: 120000 });
    assert.ok(await exists(path.join(root, ".next/server/app/contact/page.js")));
    await allow("NEXT_TELEMETRY_DISABLED=1 npm run build", { timeout: 120000 });
    console.log("Next.js 15.5.29 built twice in the offline sandbox.");
  }
} finally {
  await Promise.all([directory, outsideDirectory].map((entry) => rm(entry, { recursive: true, force: true })));
}
