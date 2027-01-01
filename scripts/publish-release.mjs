#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OFFICIAL_REGISTRY_ORIGIN,
  PACKAGE_NAME,
  expectedPayloadAssetNames,
  expectedReleaseAssetNames,
  findReleaseByTag,
  REPO_SLUG,
  isOfficialRegistry,
  normalizeDistTags,
  parsePackJson,
  releaseBuildEnv,
  releaseInfoFromVersion,
  sha256Hex,
  sha512Integrity,
  tarballPublishDecision,
  updatedVersionManifests,
  verifyAuditTags,
  verifyGitHubRelease,
  verifyPackReport,
  verifyPrepareVersion,
  verifyPromotePlan,
  verifyPromoteResult,
  verifyRegistryAudit,
  verifyReleaseCommitBranches,
  verifySha256Digest,
  verifyTarballEntries,
  promoteTargetInfo,
} from "./release-lib.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliDir = path.join(repoRoot, "apps", "cli");
const cliPackageJsonPath = path.join(cliDir, "package.json");
const lockfilePath = path.join(repoRoot, "package-lock.json");

class PostPublishError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}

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
  throw new Error("Could not locate npm-cli.js. Run via `npm run release` or with npm installed alongside Node.");
}

function npmArgs(args) {
  return { command: process.execPath, args: [npmCliJs(), ...args] };
}

function runCapture(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    encoding: options.encoding ?? "utf8",
    shell: false,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return {
    status: result.status ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
    output: options.encoding === "buffer"
      ? `${(result.stdout ?? Buffer.alloc(0)).toString("utf8")}\n${(result.stderr ?? Buffer.alloc(0)).toString("utf8")}`
      : `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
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

function parseVersionsList(raw) {
  if (Array.isArray(raw)) {
    if (raw.length === 0) return [];
    if (typeof raw[0] === "string") return raw;
    if (raw[0] && Array.isArray(raw[0].versions)) return raw[0].versions;
  }
  if (raw && Array.isArray(raw.versions)) return raw.versions;
  throw new Error(`Could not parse npm versions response: ${JSON.stringify(raw).slice(0, 200)}`);
}

function fetchRegistryVersions() {
  return parseVersionsList(npmJson(["view", PACKAGE_NAME, "versions"]));
}

function fetchDistTags() {
  return normalizeDistTags(npmJson(["view", PACKAGE_NAME, "dist-tags"]));
}

function fetchVersionsAndTags() {
  return { versions: fetchRegistryVersions(), distTags: fetchDistTags() };
}

function registryTarballState(version) {
  const result = npmCapture(["view", `${PACKAGE_NAME}@${version}`, "dist.integrity", "--json"]);
  if (result.status === 0) {
    let parsed;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      throw new Error(`Could not parse npm dist.integrity JSON for ${version}: ${result.stdout.trim().slice(0, 200)}`);
    }
    const integrity = Array.isArray(parsed) ? parsed[0] : parsed;
    if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
      throw new Error(`npm ${version} reported unexpected dist.integrity: ${JSON.stringify(parsed)}`);
    }
    return { kind: "present", integrity };
  }
  if (/E404|\b404\b/.test(result.output)) {
    return { kind: "missing" };
  }
  throw new Error(`Could not determine npm registry state for ${version} (treating non-404 failure as fatal): ${result.output.trim().slice(0, 400)}`);
}

function isMaintainer(user) {
  const raw = npmJson(["view", PACKAGE_NAME, "maintainers"]);
  const list = Array.isArray(raw)
    ? (raw.length === 1 && raw[0]?.maintainers ? raw[0].maintainers : raw)
    : (raw?.maintainers ?? [raw]);
  const names = list.flatMap((entry) => {
    if (typeof entry === "string") return [entry.split(" ")[0].replace(/^"|"$/g, "")];
    if (entry && typeof entry.name === "string") return [entry.name];
    return [];
  });
  return names.includes(user);
}

function readCliPackage() {
  return JSON.parse(readFileSync(cliPackageJsonPath, "utf8"));
}

function readInfo() {
  return releaseInfoFromVersion(readCliPackage().version);
}

function printUsageAndThrow() {
  throw new Error(
    [
      "Usage:",
      "  npm run release -- prepare <version>",
      "  npm run release -- check [--tarball <file.tgz>] [--ci]",
      "  npm run release -- publish [--tarball <file.tgz>] [--push] [--otp <code>] [--ci --provenance]",
      "  npm run release -- promote <rc-version> [--apply] [--otp <code>]",
      "  npm run release -- audit [version] [--npm-only] [--tarball <file.tgz>]",
    ].join("\n"),
  );
}

function parseArgs(argv) {
  const positional = [];
  const options = { push: false, otp: null, tarball: null, ci: false, apply: false, provenance: false, npmOnly: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--push") options.push = true;
    else if (arg === "--ci") options.ci = true;
    else if (arg === "--apply") options.apply = true;
    else if (arg === "--provenance") options.provenance = true;
    else if (arg === "--npm-only") options.npmOnly = true;
    else if (arg === "--otp" || arg.startsWith("--otp=")) {
      const value = arg === "--otp" ? argv[++i] : arg.slice("--otp=".length);
      if (!value || !/^\d{6,8}$/.test(value)) throw new Error("--otp expects a 6-8 digit verification code.");
      options.otp = value;
    } else if (arg === "--tarball" || arg.startsWith("--tarball=")) {
      const value = arg === "--tarball" ? argv[++i] : arg.slice("--tarball=".length);
      if (!value) throw new Error("--tarball expects a .tgz file path.");
      options.tarball = value;
    } else if (arg === "--tag" || arg.startsWith("--tag=")) {
      throw new Error("Do not pass --tag manually (R3/R4): the script derives the npm upload tag from the version.");
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  const cmd = positional[0] ?? "";
  const invalid =
    cmd === "prepare" ? positional.length !== 2 || options.push || options.apply || options.ci || options.provenance || options.otp || options.npmOnly || options.tarball
    : cmd === "check" ? positional.length !== 1 || options.push || options.apply || options.provenance || options.otp || options.npmOnly
    : cmd === "publish" ? positional.length !== 1 || options.apply || options.npmOnly || (options.ci && (options.push || !options.tarball))
    : cmd === "promote" ? positional.length !== 2 || options.push || options.tarball || options.ci || options.provenance || options.npmOnly
    : cmd === "audit" ? (positional.length !== 1 && positional.length !== 2) || options.push || options.apply || options.ci || options.provenance || options.otp
    : true;
  if (invalid) printUsageAndThrow();
  return { command: cmd, version: positional[1] ?? null, options };
}

function verifyRegistryConfig() {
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
  const publishConfigRegistry = readCliPackage().publishConfig?.registry;
  if (publishConfigRegistry && !isOfficialRegistry(publishConfigRegistry)) {
    throw new Error(`publishConfig.registry points to ${publishConfigRegistry}, expected ${OFFICIAL_REGISTRY_ORIGIN}. Refusing to publish to another registry.`);
  }
  console.log(`✓ npm registry points to ${OFFICIAL_REGISTRY_ORIGIN}`);
}

function verifyNpmLogin(requireMaintainer = true) {
  const whoami = npmCapture(["whoami"]);
  if (whoami.status !== 0 || !whoami.stdout.trim()) {
    throw new Error(
      "npm whoami failed: not logged in or session expired. Run `npm login` with the publisher account (or provide NODE_AUTH_TOKEN in CI).",
    );
  }
  const user = whoami.stdout.trim();
  if (requireMaintainer && !isMaintainer(user)) {
    throw new Error(`Logged-in npm user "${user}" is not a maintainer of ${PACKAGE_NAME}.`);
  }
  console.log(`✓ npm whoami = ${user}`);
  return user;
}

function verifyTagAndRemoteCommit(info) {
  const head = git(["rev-parse", "HEAD"]);
  const tagRef = `refs/tags/${info.gitTag}`;
  git(["rev-parse", "--verify", tagRef]);
  if (git(["cat-file", "-t", info.gitTag]) !== "tag") {
    throw new Error(`Tag ${info.gitTag} must be annotated (R2). Create with: git tag -a ${info.gitTag} -m "${info.gitTag}"`);
  }
  const taggedCommit = git(["rev-parse", `${info.gitTag}^{}`]);
  if (taggedCommit !== head) {
    throw new Error(`R7 violation: tag ${info.gitTag} points to ${taggedCommit}, but HEAD is ${head}. Checkout the tag commit.`);
  }

  const fetch = runCapture("git", ["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
  if (fetch.status !== 0) {
    throw new Error(`Could not fetch origin branches to verify the release commit is on a remote branch: ${fetch.stderr.trim()}`);
  }
  const branchesResult = runCapture("git", ["branch", "-r", "--contains", taggedCommit, "--format=%(refname:short)"]);
  if (branchesResult.status !== 0) throw new Error(`git branch --contains failed: ${branchesResult.stderr}`);
  const branches = branchesResult.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const allowedBranches = verifyReleaseCommitBranches(branches);
  console.log(`✓ Annotated tag ${info.gitTag} matches HEAD (${head.slice(0, 12)}) and is on origin/${allowedBranches.join(", origin/")}`);
  return { head, tagCommit: taggedCommit };
}

function assertBundleVersion(scriptPath, expectedVersion) {
  const result = runCapture(process.execPath, [scriptPath, "--version"]);
  if (result.status !== 0 || result.stdout.trim() !== expectedVersion) {
    throw new Error(
      `CLI bundle reports version ${JSON.stringify(String(result.stdout).trim())} (exit ${result.status}), expected ${expectedVersion}.`,
    );
  }
}

function inspectTarball(tarballPath, info) {
  const resolved = path.resolve(tarballPath);
  if (!existsSync(resolved) || !resolved.endsWith(".tgz")) {
    throw new Error(`Tarball path does not exist or is not a .tgz file: ${resolved}`);
  }
  const bytes = readFileSync(resolved);
  const localIntegrity = sha512Integrity(bytes);
  const archiveDir = path.dirname(resolved);
  const rawBase = path.basename(resolved);
  const archiveName = rawBase.startsWith("-") ? `./${rawBase}` : rawBase;

  const listed = runCapture("tar", ["-tzf", archiveName], { cwd: archiveDir });
  if (listed.status !== 0) throw new Error(`tar could not list ${rawBase}: ${listed.stderr}`);
  verifyTarballEntries(listed.stdout.split(/\r?\n/));

  const manifestResult = runCapture("tar", ["-xOf", archiveName, "package/package.json"], { cwd: archiveDir });
  if (manifestResult.status !== 0) throw new Error(`Could not read package/package.json from tarball: ${manifestResult.stderr}`);
  const manifest = JSON.parse(manifestResult.stdout);
  if (manifest.name !== PACKAGE_NAME || manifest.version !== info.version) {
    throw new Error(`Tarball manifest is ${manifest.name}@${manifest.version}, expected ${PACKAGE_NAME}@${info.version}.`);
  }

  const smokeDir = mkdtempSync(path.join(os.tmpdir(), "cooper-tarball-smoke-"));
  try {
    copyFileSync(resolved, path.join(smokeDir, path.basename(resolved)));
    const extract = runCapture("tar", ["-xzf", path.basename(resolved)], { cwd: smokeDir });
    if (extract.status !== 0) throw new Error(`Failed to extract tarball for smoke test: ${extract.stderr}`);
    assertBundleVersion(path.join(smokeDir, "package", "dist", "cooper.mjs"), info.version);
  } finally {
    rmSync(smokeDir, { recursive: true, force: true });
  }
  return { path: resolved, bytes, localIntegrity };
}

function packLocalOnce(info) {
  const packDir = mkdtempSync(path.join(os.tmpdir(), "cooper-release-pack-"));
  const cleanup = () => rmSync(packDir, { recursive: true, force: true });
  try {
    const buildEnv = releaseBuildEnv(info.version);
    const packResult = npmCapture(["pack", "--workspace", PACKAGE_NAME, "--pack-destination", packDir, "--json"], { env: buildEnv });
    if (packResult.status !== 0) throw new Error(`npm pack failed: ${packResult.output.trim().slice(0, 800)}`);
    verifyPackReport(parsePackJson(packResult.stdout), info.version);
    const archives = readdirSync(packDir).filter((name) => name.endsWith(".tgz"));
    if (archives.length !== 1) throw new Error(`Expected exactly one packed tarball in ${packDir}, found ${archives.length}.`);
    const tarball = inspectTarball(path.join(packDir, archives[0]), info);
    return { tarball, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function verifyPublishedTarball(info, expectedIntegrity) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cooper-release-download-"));
  try {
    const pack = npmCapture(["pack", `${PACKAGE_NAME}@${info.version}`, "--pack-destination", dir, "--silent"]);
    if (pack.status !== 0) {
      throw new Error(`Downloading published ${info.version} tarball failed: ${pack.stderr.trim()}`);
    }
    const archives = readdirSync(dir).filter((name) => name.endsWith(".tgz"));
    if (archives.length !== 1) throw new Error(`Expected one downloaded tarball in ${dir}, found ${archives.length}.`);
    const downloadedBytes = readFileSync(path.join(dir, archives[0]));
    const downloadedIntegrity = sha512Integrity(downloadedBytes);
    if (downloadedIntegrity !== expectedIntegrity) {
      throw new Error(`Published tarball integrity ${downloadedIntegrity} differs from uploaded tarball integrity ${expectedIntegrity}.`);
    }
    const untar = runCapture("tar", ["-xzf", archives[0]], { cwd: dir });
    if (untar.status !== 0) throw new Error(`Extracting published tarball failed: ${untar.stderr.trim()}`);
    assertBundleVersion(path.join(dir, "package", "dist", "cooper.mjs"), info.version);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function auditPublishedAfterUpload(info, expectedIntegrity, before, requireTargetPointer) {
  // npm publishes can return exit 0 while the version is still being processed
  // ("may take a few minutes to become available"), and packument CDNs cache for
  // minutes. Poll for up to 10 minutes rather than treating lag as failed upload.
  const deadline = Date.now() + 10 * 60 * 1000;
  let lastError = null;
  let summary = null;
  for (let attempt = 1; summary === null; attempt += 1) {
    try {
      const { versions, distTags } = fetchVersionsAndTags();
      const state = registryTarballState(info.version);
      if (state.kind !== "present" || state.integrity !== expectedIntegrity) {
        throw new Error(`Registry dist.integrity is not yet ${expectedIntegrity} (state: ${JSON.stringify(state)}).`);
      }
      summary = verifyRegistryAudit({ info, versions, distTags, before, requireTargetPointer });
    } catch (error) {
      lastError = error;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new PostPublishError(`npm upload state did not settle within 10 minutes (npm versions can take minutes to become visible). Do NOT republish changed bytes; once registry settles run \`npm run release -- audit ${info.version}\`. Last error: ${lastError?.message}`);
      }
      console.log(`Registry propagation check ${attempt} not settled yet (${String(lastError?.message).split("\n")[0]}); retrying in ${Math.ceil(Math.min(15000, remaining) / 1000)}s…`);
      await sleep(Math.min(15000, remaining));
    }
  }
  verifyPublishedTarball(info, expectedIntegrity);
  console.log(
    `✓ Post-upload audit passed: ${summary.version} on npm with matching sha512 and --version; latest=${summary.latest}, next=${summary.next}, alpha=${summary.alpha}`,
  );
  return summary;
}

async function spawnPublishTarball(info, tarballPath, { otp, provenance }) {
  const args = ["publish", tarballPath, "--tag", info.npmTag, "--access", "public"];
  if (provenance) args.push("--provenance");
  if (otp) args.push("--otp", otp);
  const { command, args: fullArgs } = npmArgs(args);
  const child = spawn(command, fullArgs, {
    cwd: cliDir,
    env: { ...process.env, AUTHORIZED: "true" },
    stdio: "inherit",
    shell: false,
  });
  const status = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
  return { status };
}

function prepareCommand(versionArg) {
  gitCleanOrThrow("before prepare");
  const cliPackage = readCliPackage();
  const lock = JSON.parse(readFileSync(lockfilePath, "utf8"));
  const { versions, distTags } = fetchVersionsAndTags();
  const info = verifyPrepareVersion({
    version: versionArg,
    currentVersion: cliPackage.version,
    versions,
    distTags,
  });
  const updated = updatedVersionManifests(cliPackage, lock, info.version);
  writeFileSync(cliPackageJsonPath, `${JSON.stringify(updated.cliPackage, null, 2)}\n`);
  writeFileSync(lockfilePath, `${JSON.stringify(updated.packageLock, null, 2)}\n`);
  console.log(`Updated apps/cli/package.json and package-lock.json: ${cliPackage.version} -> ${info.version}`);
  console.log(`Upload dist-tag for this version: --tag ${info.npmTag} (git tag ${info.gitTag}).`);
  console.log("Nothing was committed, tagged, or published. Next steps:");
  console.log(`  1. Review diff, run tests, commit as: git commit -am "chore(release): ${info.version}" (stage both manifest files)`);
  console.log(`  2. Merge the release PR into main (or release/<base>), then on that commit: git tag -a ${info.gitTag} -m "${info.gitTag}"`);
  console.log(`  3. Push tag for CI release.yml: git push origin refs/tags/${info.gitTag}`);
  if (info.line === "alpha") {
    console.log("  Note: alpha upload moves dist-tag alpha only. Release notes/install command for this alpha must use @alpha.");
  } else {
    console.log(`  Note: rc upload moves dist-tag next only. After GitHub Release and smoke pass, promote latest with: npm run release -- promote ${info.version} --apply`);
  }
}

async function checkOrPublish(parsed) {
  const { command, options } = parsed;
  gitCleanOrThrow("before preflight");
  const info = readInfo();
  console.log(`Release target: ${info.version} (line=${info.line}, npm upload tag=${info.npmTag}, git tag=${info.gitTag})`);

  verifyTagAndRemoteCommit(info);
  verifyRegistryConfig();

  if (!options.ci) {
    verifyNpmLogin(true);
    console.log("Running npm run typecheck …");
    npmInherit(["run", "typecheck"]);
    console.log("Running full npm test …");
    npmInherit(["test"]);
  }

  let packed = null;
  try {
    const tarball = options.tarball
      ? inspectTarball(options.tarball, info)
      : (!options.ci ? (packed = packLocalOnce(info)).tarball : null);
    if (tarball) {
      gitCleanOrThrow("after local gates");
      console.log(`✓ Tarball verified: ${tarball.path} (4 files, sha512=${tarball.localIntegrity}, bundle --version=${info.version})`);
    }

    const state = registryTarballState(info.version);
    const decision = tarball
      ? tarballPublishDecision({
        versionExists: state.kind === "present",
        registryIntegrity: state.integrity ?? null,
        localIntegrity: tarball.localIntegrity,
      })
      : (state.kind === "present" ? { action: "existing-unverified-local" } : { action: "publish" });
    if (decision.action === "skip") {
      console.log(`✓ ${info.version} already exists on npm with identical dist.integrity; any upload will be skipped without rebinding pointers.`);
    } else if (state.kind === "present") {
      console.log(`✓ ${info.version} already exists on npm; the CI build/publish step will verify tarball integrity before deciding.`);
    } else {
      console.log(`✓ ${info.version} does not exist on npm yet`);
    }

    if (command === "check") {
      console.log("Preflight passed. Nothing was published or pushed.");
      return;
    }

    const before = fetchDistTags();
    console.log(`Before dist-tags: ${JSON.stringify(before)}`);
    let requireTargetPointer = false;

    if (decision.action === "skip") {
      requireTargetPointer = false;
    } else {
      const published = await spawnPublishTarball(info, tarball.path, { otp: options.otp, provenance: options.provenance });
      if (published.status !== 0) {
        const settled = registryTarballState(info.version);
        if (settled.kind === "present" && settled.integrity === tarball.localIntegrity) {
          console.error(`npm publish exited with code ${published.status}, but registry now has the exact same tarball integrity; treating upload as landed and running audit.`);
          requireTargetPointer = true;
        } else if (settled.kind === "present") {
          throw new PostPublishError(`CRITICAL: npm has ${info.version} with a DIFFERENT integrity after non-zero publish exit. Do NOT republish; investigate registry state.`);
        } else {
          throw new Error(`npm publish failed with exit code ${published.status} and version is still absent from registry. Fix auth/OTP/network and rerun with the SAME tarball.`);
        }
      } else {
        requireTargetPointer = true;
      }
    }

    await auditPublishedAfterUpload(info, tarball.localIntegrity, before, requireTargetPointer);

    if (options.push) {
      try {
        runInherit("git", ["push", "origin", `refs/tags/${info.gitTag}`]);
        console.log(`Pushed tag ${info.gitTag} to origin.`);
      } catch (error) {
        throw new PostPublishError(`npm upload/audit succeeded, but tag push failed. Do NOT publish modified bytes under this version. Push manually with: git push origin refs/tags/${info.gitTag}. Error: ${error.message}`);
      }
    } else if (!options.ci) {
      console.log(`Next: ensure tag ${info.gitTag} is on origin (git push origin refs/tags/${info.gitTag}).`);
    }

    if (!options.ci) {
      const after = fetchDistTags();
      console.log([
        "",
        "Remaining steps to complete a full public release:",
        `1. Trigger CI staging/publish or create GitHub Release ${info.gitTag} (Prerelease=true) with the exact ${expectedReleaseAssetNames(info.version).length} release assets (${expectedPayloadAssetNames(info.version).length} payload files including Windows Desktop preview + SHA256SUMS) from the tag commit CI run. Prefer: gh workflow run release.yml -f tag=${info.gitTag}`,
        "2. Run full cross-side audit once GitHub Release is public: npm run release -- audit " + info.version,
        info.line === "alpha"
          ? `3. Alpha upload already moved alpha=${after.alpha}; smoke with: npm install -g ${PACKAGE_NAME}@alpha`
          : `3. latest is still ${after.latest}. Smoke staged rc with @next, then after verification promote latest: npm run release -- promote ${info.version} (then add --apply)`,
      ].join("\n"));
    }
  } finally {
    if (packed) packed.cleanup();
  }
}

function promoteCommand(parsed) {
  const info = promoteTargetInfo(parsed.version);
  const { versions, distTags } = fetchVersionsAndTags();
  const plan = verifyPromotePlan({ version: info.version, versions, distTags });
  console.log(`promote plan: npm dist-tag ${plan.tag}: ${plan.from} -> ${plan.to} (${plan.action})`);
  if (!parsed.options.apply) {
    console.log("Dry-run only; dist-tags were NOT changed. Re-run with --apply to execute.");
    return;
  }
  if (plan.action === "noop") {
    console.log(`✓ ${plan.tag} already points to ${plan.to}; nothing to do.`);
    return;
  }

  if (process.env.CI && !process.env.NODE_AUTH_TOKEN?.trim()) {
    throw new Error(
      "promote --apply in CI requires NODE_AUTH_TOKEN: GitHub environment `npm-stage` is missing secret `NPM_STAGE_TOKEN` (npm `dist-tag` does not support OIDC trusted publishing). " +
      "Create `npm-stage` under Settings -> Environments and add a granular token secret with dist-tag permission, or run locally after `npm login`: npm run release -- promote <version> --apply (add --otp <code> when 2FA is enabled).",
    );
  }

  verifyRegistryConfig();
  verifyNpmLogin(!process.env.NODE_AUTH_TOKEN);
  const args = ["dist-tag", "add", `${PACKAGE_NAME}@${info.version}`, plan.tag];
  if (parsed.options.otp) args.push("--otp", parsed.options.otp);
  npmInherit(args);

  const after = fetchVersionsAndTags();
  verifyPromoteResult({ plan, versions: after.versions, before: distTags, after: after.distTags });
  console.log(`✓ dist-tag latest now points to ${info.version}; alpha=${after.distTags.alpha}, next=${after.distTags.next ?? null} unchanged.`);
}

function ghCapture(args, encoding = "utf8") {
  const result = runCapture("gh", args, { encoding });
  if (result.status !== 0) {
    const detail = encoding === "buffer"
      ? Buffer.concat([result.stdout ?? Buffer.alloc(0), result.stderr ?? Buffer.alloc(0)]).toString("utf8")
      : result.output;
    throw new Error(`gh ${args.join(" ")} failed (${result.status}): ${detail.trim().slice(0, 500)} (is gh installed and authenticated?)`);
  }
  return result.stdout;
}

function auditCommand(parsed) {
  const info = releaseInfoFromVersion(parsed.version ?? readInfo().version);
  const { versions, distTags } = fetchVersionsAndTags();
  const summary = verifyRegistryAudit({ info, versions, distTags, requireTargetPointer: false });
  const state = registryTarballState(info.version);
  if (state.kind !== "present") throw new Error(`npm registry lacks tarball metadata for ${info.version}.`);

  if (parsed.options.tarball) {
    const localTarball = inspectTarball(parsed.options.tarball, info);
    if (localTarball.localIntegrity !== state.integrity) {
      throw new Error(`Provided tarball sha512 (${localTarball.localIntegrity}) differs from published registry dist.integrity (${state.integrity}).`);
    }
    console.log(`✓ Provided tarball matches published registry tarball sha512 (${state.integrity})`);
  }

  const localResult = runCapture("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${info.gitTag}^{}`]);
  const localCommit = localResult.status === 0 && localResult.stdout.trim() ? localResult.stdout.trim() : null;
  const remoteResult = runCapture("git", ["ls-remote", "origin", `refs/tags/${info.gitTag}`, `refs/tags/${info.gitTag}^{}`]);
  if (remoteResult.status !== 0) {
    throw new Error(`Could not query origin tags for ${info.gitTag}: ${(remoteResult.stderr || remoteResult.stdout).trim()}`);
  }
  const tag = verifyAuditTags({ gitTag: info.gitTag, localCommit, lsRemoteOutput: remoteResult.stdout });
  const localNote = tag.localTagPresent ? "local tag matches" : `local tag absent; optional fetch: git fetch origin tag ${info.gitTag}`;
  console.log(`✓ npm + origin tag OK for ${info.version}: latest=${summary.latest}, next=${summary.next}, alpha=${summary.alpha}; origin ${info.gitTag} -> ${tag.tagCommit} (${localNote})`);

  if (parsed.options.npmOnly) return;

  const releasesJson = ghCapture(["api", `repos/${REPO_SLUG}/releases?per_page=100`]);
  const release = findReleaseByTag(JSON.parse(releasesJson), info.gitTag);
  if (!release) throw new Error(`GitHub Release for tag ${info.gitTag} was not found in the latest 100 releases.`);
  const sumsAsset = Array.isArray(release.assets) ? release.assets.find((asset) => asset.name === "SHA256SUMS") : null;
  if (!sumsAsset) throw new Error(`GitHub Release ${info.gitTag} has no SHA256SUMS asset.`);
  const sumsBytes = ghCapture(
    ["api", "-H", "Accept: application/octet-stream", `repos/${REPO_SLUG}/releases/assets/${sumsAsset.id}`],
    "buffer",
  );
  verifySha256Digest(sumsBytes, sumsAsset.digest, "SHA256SUMS asset");
  verifyGitHubRelease({ release, version: info.version, sumsText: sumsBytes.toString("utf8") });
  const payloadCount = expectedPayloadAssetNames(info.version).length;
  const releaseAssetCount = expectedReleaseAssetNames(info.version).length;
  console.log(`✓ GitHub Release ${info.gitTag} is public prerelease with exact ${releaseAssetCount} release assets (${payloadCount} payload files including Windows Desktop preview + SHA256SUMS); all ${payloadCount} payload digests match SHA256SUMS`);

  const installSource = ghCapture(
    ["api", "-H", "Accept: application/vnd.github.raw", `repos/${REPO_SLUG}/contents/scripts/install-native-cli.sh?ref=${tag.tagCommit}`],
    "buffer",
  );
  const installAsset = release.assets.find((asset) => asset.name === "install.sh");
  const installHash = `sha256:${sha256Hex(installSource)}`;
  if (installAsset.digest?.toLowerCase() !== installHash) {
    throw new Error(`install.sh asset digest ${installAsset.digest} differs from scripts/install-native-cli.sh at tag commit ${tag.tagCommit} (${installHash}).`);
  }
  console.log(`✓ install.sh asset matches scripts/install-native-cli.sh at tag commit`);
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.command === "prepare") return prepareCommand(parsed.version);
  if (parsed.command === "promote") return promoteCommand(parsed);
  if (parsed.command === "audit") return auditCommand(parsed);
  return checkOrPublish(parsed);
}

main().catch((error) => {
  console.error(`Release script error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(error?.exitCode ?? 1);
});
