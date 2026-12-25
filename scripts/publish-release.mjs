#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OFFICIAL_REGISTRY_ORIGIN,
  PACKAGE_NAME,
  isOfficialRegistry,
  normalizeDistTags,
  parsePackJson,
  releaseBuildEnv,
  releaseInfoFromVersion,
  verifyAuditTags,
  verifyPackReport,
  verifyRegistryAudit,
} from "./release-lib.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliDir = path.join(repoRoot, "apps", "cli");

function npmCliJs() {
  if (process.env.npm_execpath && /npm-cli\.js$/.test(process.env.npm_execpath) && existsSync(process.env.npm_execpath)) {
    return process.env.npm_execpath;
  }
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return path.resolve(candidate);
  }
  throw new Error("Could not locate npm-cli.js. Run via `npm run release`.");
}

function npmArgs(args) {
  return { command: process.execPath, args: [npmCliJs(), ...args] };
}

function runCapture(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    encoding: "utf8",
    shell: false,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  };
}

function runInherit(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    stdio: "inherit",
    shell: false,
  });
  if (result.error) throw result.error;
  if ((result.status ?? 1) !== 0) {
    throw new Error(`Command failed (${result.status}): ${command} ${args.join(" ")}`);
  }
}

function npmCapture(args, options = {}) {
  const { command, args: fullArgs } = npmArgs(args);
  return runCapture(command, fullArgs, options);
}

function npmInherit(args, options = {}) {
  const { command, args: fullArgs } = npmArgs(args);
  runInherit(command, fullArgs, options);
}

function git(args) {
  const result = runCapture("git", args);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()}`);
  }
  return result.stdout.trim();
}

function gitCleanOrThrow(context) {
  const status = runCapture("git", ["status", "--porcelain=v1"]);
  if (status.status !== 0) throw new Error(`git status failed: ${status.stderr}`);
  if (status.stdout.trim() !== "") {
    throw new Error(`Worktree must be clean (${context}). Offending entries:\n${status.stdout.trim()}`);
  }
}

function npmJson(args, options = {}) {
  const result = npmCapture([...args, "--json"], options);
  if (result.status !== 0) {
    throw new Error(`npm ${args.join(" ")} failed (${result.status}): ${result.output.trim().slice(0, 600)}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`Could not parse JSON from npm ${args.join(" ")}.`);
  }
}

function fetchVersionsAndTags() {
  const rawVersions = npmJson(["view", PACKAGE_NAME, "versions"]);
  const list = Array.isArray(rawVersions) && typeof rawVersions[0] === "object" ? rawVersions[0]?.versions : rawVersions;
  const versions = Array.isArray(list) ? list : [list];
  const distTags = normalizeDistTags(npmJson(["view", PACKAGE_NAME, "dist-tags"]));
  return { versions, distTags };
}

function isMaintainer(user) {
  const raw = npmJson(["view", PACKAGE_NAME, "maintainers"]);
  const list = Array.isArray(raw) ? raw : [raw];
  const names = list.flatMap((entry) => {
    if (typeof entry === "string") return [entry.split(" ")[0].replace(/^"|"$/g, "")];
    if (entry && typeof entry.name === "string") return [entry.name];
    return [];
  });
  return names.includes(user);
}

function readInfo() {
  const pkg = JSON.parse(readFileSync(path.join(cliDir, "package.json"), "utf8"));
  return releaseInfoFromVersion(pkg.version);
}

function parseArgs(argv) {
  const positional = [];
  const options = { push: false, otp: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--push") {
      options.push = true;
    } else if (arg === "--otp" || arg.startsWith("--otp=")) {
      const value = arg === "--otp" ? argv[++i] : arg.slice("--otp=".length);
      if (!value || !/^\d{6,8}$/.test(value)) throw new Error("--otp expects a 6-8 digit verification code.");
      options.otp = value;
    } else if (arg === "--tag" || arg.startsWith("--tag=")) {
      throw new Error("Do not pass --tag manually (R3/R4): the script derives the npm dist-tag from the version.");
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  const validPositional =
    positional[0] === "audit"
      ? positional.length === 1 || positional.length === 2
      : (positional[0] === "check" || positional[0] === "publish") && positional.length === 1;
  if (!validPositional) {
    throw new Error("Usage: npm run release -- check | publish [--push] [--otp <code>] | audit [version]");
  }
  if (options.push && positional[0] !== "publish") {
    throw new Error("--push is only valid with the publish command.");
  }
  if (options.otp && positional[0] !== "publish") {
    throw new Error("--otp is only valid with the publish command.");
  }
  return { command: positional[0], version: positional[1] ?? null, options };
}

async function runPreflight() {
  gitCleanOrThrow("before preflight");
  const info = readInfo();
  console.log(`Release target: ${info.version} (line=${info.line}, npm dist-tag=${info.npmTag}, git tag=${info.gitTag})`);

  const head = git(["rev-parse", "HEAD"]);
  git(["rev-parse", "--verify", `refs/tags/${info.gitTag}`]);
  const objectType = git(["cat-file", "-t", info.gitTag]);
  if (objectType !== "tag") {
    throw new Error(`Tag ${info.gitTag} must be annotated (R2), got ${objectType}. Create with: git tag -a ${info.gitTag} -m "${info.gitTag}"`);
  }
  const taggedCommit = git(["rev-parse", `${info.gitTag}^{}`]);
  if (taggedCommit !== head) {
    throw new Error(`R7 violation: tag ${info.gitTag} points to ${taggedCommit}, but HEAD is ${head}.`);
  }
  console.log(`✓ Annotated tag ${info.gitTag} matches HEAD (${head.slice(0, 12)})`);

  // Resolve npm config from the package directory, matching spawnPublish's cwd;
  // npm config get rejects workspace directories without --workspaces=false (ENOWORKSPACES).
  for (const key of ["registry", "@cooper-intelligence:registry"]) {
    const configResult = npmCapture(["config", "get", key, "--workspaces=false"], { cwd: cliDir });
    if (configResult.status !== 0) {
      throw new Error(`npm config get ${key} failed (${configResult.status}): ${configResult.output.trim().slice(0, 300)}`);
    }
    const value = configResult.stdout.trim();
    if (value && value !== "undefined" && !isOfficialRegistry(value)) {
      throw new Error(`${key} points to ${value}, expected ${OFFICIAL_REGISTRY_ORIGIN}. Refusing to publish to another registry.`);
    }
  }
  const publishConfigRegistry = JSON.parse(readFileSync(path.join(cliDir, "package.json"), "utf8")).publishConfig?.registry;
  if (publishConfigRegistry && !isOfficialRegistry(publishConfigRegistry)) {
    throw new Error(`publishConfig.registry points to ${publishConfigRegistry}, expected ${OFFICIAL_REGISTRY_ORIGIN}. Refusing to publish to another registry.`);
  }
  console.log("✓ npm registry (config and publishConfig.registry) points to registry.npmjs.org");

  const whoami = npmCapture(["whoami"]);
  if (whoami.status !== 0 || !whoami.stdout.trim()) {
    throw new Error(
      "npm whoami failed: not logged in or session expired. `npm login` session tokens last only 2 hours; run `npm login` with the publisher account right before releasing.",
    );
  }
  const user = whoami.stdout.trim();
  if (!isMaintainer(user)) {
    throw new Error(`Logged-in npm user "${user}" is not a maintainer of ${PACKAGE_NAME}.`);
  }
  console.log(`✓ npm whoami = ${user} (maintainer)`);

  const viewVersion = npmCapture(["view", `${PACKAGE_NAME}@${info.version}`, "version"]);
  if (viewVersion.status === 0) {
    throw new Error(`R5 violation: ${PACKAGE_NAME}@${info.version} already exists on npm. Version numbers are never reused.`);
  }
  if (!/E404|\b404\b/.test(viewVersion.output)) {
    throw new Error(`Could not confirm ${info.version} is unpublished on npm: ${viewVersion.output.trim().slice(0, 400)}`);
  }
  console.log(`✓ ${info.version} does not exist on npm yet`);

  console.log("Running npm run typecheck …");
  npmInherit(["run", "typecheck"]);
  console.log("Running full npm test …");
  npmInherit(["test"]);

  const buildEnv = releaseBuildEnv(info.version);
  const packResult = npmCapture(["pack", "--workspace", PACKAGE_NAME, "--dry-run", "--json"], { env: buildEnv });
  if (packResult.status !== 0) throw new Error(`npm pack dry-run failed: ${packResult.stderr}`);
  verifyPackReport(parsePackJson(packResult.stdout), info.version);
  assertBundleVersion(path.join(cliDir, "dist", "cooper.mjs"), info.version);
  console.log(`✓ npm pack dry-run contains exactly the 4 expected files and bundle reports version ${info.version}`);

  gitCleanOrThrow("after typecheck, tests and pack");
  console.log("✓ Worktree still clean after local gates");
  return info;
}

function assertBundleVersion(scriptPath, expectedVersion) {
  const result = runCapture(process.execPath, [scriptPath, "--version"]);
  if (result.status !== 0 || result.stdout.trim() !== expectedVersion) {
    throw new Error(
      `CLI bundle reports version ${JSON.stringify(result.stdout.trim())} (exit ${result.status}), expected ${expectedVersion}.`,
    );
  }
}

function verifyPublishedTarballVersion(info) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cooper-release-smoke-"));
  try {
    const pack = npmCapture(["pack", `${PACKAGE_NAME}@${info.version}`, "--pack-destination", dir, "--silent"]);
    if (pack.status !== 0) {
      throw new Error(`Downloading published ${info.version} tarball failed: ${pack.stderr.trim()}`);
    }
    const archives = readdirSync(dir).filter((name) => name.endsWith(".tgz"));
    if (archives.length !== 1) {
      throw new Error(`Expected exactly one downloaded tarball in ${dir}, found ${archives.length}.`);
    }
    // Relative filename: GNU tar treats a Windows drive colon (C:...) as a remote host.
    const untar = runCapture("tar", ["-xzf", archives[0]], { cwd: dir });
    if (untar.status !== 0) {
      throw new Error(`Extracting published tarball failed: ${untar.stderr.trim()}`);
    }
    assertBundleVersion(path.join(dir, "package", "dist", "cooper.mjs"), info.version);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function spawnPublish(info, otp) {
  const extra = otp ? ["--otp", otp] : [];
  const { command, args } = npmArgs(["publish", "--tag", info.npmTag, "--access", "public", ...extra]);
  // npm's interactive 2FA handler requires both stdin and stdout to be TTYs.
  const child = spawn(command, args, {
    cwd: cliDir,
    env: { ...releaseBuildEnv(info.version), AUTHORIZED: "true" },
    stdio: "inherit",
    shell: false,
  });
  const status = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
  return { status };
}

function versionOnRegistry(version) {
  const result = npmCapture(["view", `${PACKAGE_NAME}@${version}`, "version"]);
  return result.status === 0;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function auditPublished(info, before) {
  let lastError = null;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    try {
      const { versions, distTags } = fetchVersionsAndTags();
      const summary = verifyRegistryAudit({ info, versions, distTags, before, requireTargetPointer: true });
      verifyPublishedTarballVersion(info);
      console.log(`✓ Post-publish audit passed: latest=${summary.latest}, alpha=${summary.alpha}, versions include ${summary.version}; published tarball --version = ${summary.version}`);
      return summary;
    } catch (error) {
      lastError = error;
      if (attempt < 6) await sleep(5000);
    }
  }
  throw lastError ?? new Error("Post-publish audit failed.");
}

async function main() {
  const { command, version, options } = parseArgs(process.argv.slice(2));

  if (command === "check") {
    await runPreflight();
    console.log("Preflight passed. Nothing was published or pushed.");
    return;
  }

  if (command === "audit") {
    const info = releaseInfoFromVersion(version ?? readInfo().version);
    const { versions, distTags } = fetchVersionsAndTags();
    const summary = verifyRegistryAudit({ info, versions, distTags, requireTargetPointer: false });
    const localResult = runCapture("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${info.gitTag}^{}`]);
    const localCommit = localResult.status === 0 && localResult.stdout.trim() ? localResult.stdout.trim() : null;
    const remoteResult = runCapture("git", ["ls-remote", "origin", `refs/tags/${info.gitTag}`, `refs/tags/${info.gitTag}^{}`]);
    if (remoteResult.status !== 0) {
      throw new Error(`Could not query origin tags for ${info.gitTag}: ${(remoteResult.stderr || remoteResult.stdout).trim()}`);
    }
    const tag = verifyAuditTags({ gitTag: info.gitTag, localCommit, lsRemoteOutput: remoteResult.stdout });
    const localNote = tag.localTagPresent
      ? "local tag matches"
      : `local tag absent; optional fetch: git fetch origin tag ${info.gitTag}`;
    console.log(
      `Audit OK for ${info.version}: version on npm; latest=${summary.latest}, alpha=${summary.alpha}; origin ${info.gitTag} → ${tag.tagCommit} (${localNote})`,
    );
    return;
  }

  const info = await runPreflight();
  const before = normalizeDistTags(npmJson(["view", PACKAGE_NAME, "dist-tags"]));
  console.log(`Before dist-tags: ${JSON.stringify(before)}`);
  console.log(`Publishing ${PACKAGE_NAME}@${info.version} with --tag ${info.npmTag} …`);
  const published = await spawnPublish(info, options.otp);

  if (published.status !== 0) {
    if (versionOnRegistry(info.version)) {
      console.error(
        `CRITICAL: npm already has ${info.version} even though npm exited non-zero. Do NOT re-run publish (R5). Run \`npm run release -- audit\` to reconcile.`,
      );
      process.exit(2);
    }
    console.error(
      "If npm reported EOTP, make sure you ran this in an interactive terminal (or pass --otp <6-digit-code>) and that your npm login session is under 2 hours old.",
    );
    throw new Error(`npm publish failed with exit code ${published.status}.`);
  }

  console.log("npm publish returned success. Running post-publish registry audit (retrying briefly for registry propagation) …");
  try {
    await auditPublished(info, before);
  } catch (error) {
    console.error(`npm publish succeeded, but audit did not pass yet. Do NOT re-run publish. Error: ${error.message}`);
    console.error(`Once registry settles, run: npm run release -- audit`);
    process.exit(2);
  }

  if (options.push) {
    try {
      runInherit("git", ["fetch", "origin", "main"]);
      const tagCommit = git(["rev-parse", `${info.gitTag}^{}`]);
      const onMain = runCapture("git", ["merge-base", "--is-ancestor", tagCommit, "origin/main"]);
      if (onMain.status !== 0) {
        throw new Error(
          `Tag commit ${tagCommit} is not reachable from origin/main. Merge or push the release commit to main first (R6).`,
        );
      }
      runInherit("git", ["push", "origin", `refs/tags/${info.gitTag}`]);
      console.log(`Pushed tag ${info.gitTag} to origin (commit verified on origin/main).`);
    } catch (error) {
      console.error(
        `npm publish succeeded and audit passed, but tag push did not complete. Do NOT re-run publish (R5). Error: ${error instanceof Error ? error.message : String(error)}`,
      );
      console.error(`Once the release commit is on origin/main, push the tag manually: git push origin refs/tags/${info.gitTag}`);
      process.exit(2);
    }
  } else {
    console.log(`Next (R6 push after publish): confirm the release commit is on origin/main, then run git push origin refs/tags/${info.gitTag}`);
  }
  console.log(
    [
      "",
      "Remaining manual steps:",
      `1. Ensure the bump commit is on GitHub main (${info.gitTag} must not be the only ref containing it).`,
      `2. Create GitHub Release ${info.gitTag} with the Pre-release checkbox enabled and upload the 5 CLI assets:`,
      `   CooperSetup-${info.version}-windows-x64.exe, cooper-${info.version}-linux-x64.tar.gz,`,
      `   cooper-launcher-${info.version}-linux-x64, install.sh, SHA256SUMS (do NOT upload CooperDesktopSetup).`,
      "3. Smoke: npm install -g @cooper-intelligence/cooper-code (should install the new rc) and cooper --version.",
    ].join("\n"),
  );
}

main().catch((error) => {
  console.error(`Release script error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
