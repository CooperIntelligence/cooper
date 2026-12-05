import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Packages an already-built Linux SEA and its sandbox helper. This script does
 * not run npm, cargo, or esbuild: the release pipeline builds those artifacts
 * first and the candidate image only installs this tarball.
 */

if (process.platform !== "linux") {
  throw new Error("The Linux runtime tarball must be packaged on Linux.");
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(
  await readFile(path.join(root, "apps", "cli", "package.json"), "utf8"),
);
const version = process.env.COOPER_BUILD_VERSION ?? packageJson.version;
const arch = process.arch;
const name = `cooper-${version}-linux-${arch}`;
const stage = path.join(root, "dist", "linux-runtime", name);
const tarball = path.join(root, "dist", `${name}.tar.gz`);
const sea = path.join(root, "dist", "cooper");
const helper = path.join(root, "apps", "cli", "dist", "sandbox", `linux-${arch}`, "cooper-shell-sandbox");
const license = path.join(root, "LICENSE");

for (const required of [sea, helper, license]) {
  if (!existsSync(required)) {
    throw new Error(`Missing build artifact: ${path.relative(root, required)}`);
  }
}

await rm(stage, { recursive: true, force: true });
await rm(tarball, { force: true });
await mkdir(path.join(stage, "bin", "sandbox", `linux-${arch}`), { recursive: true });
await mkdir(path.join(stage, "share", "doc"), { recursive: true });

await copyFile(sea, path.join(stage, "bin", "cooper"));
await chmod(path.join(stage, "bin", "cooper"), 0o755);
await copyFile(helper, path.join(stage, "bin", "sandbox", `linux-${arch}`, "cooper-shell-sandbox"));
await chmod(path.join(stage, "bin", "sandbox", `linux-${arch}`, "cooper-shell-sandbox"), 0o755);
await copyFile(license, path.join(stage, "share", "doc", "LICENSE"));
await writeFile(
  path.join(stage, "manifest.json"),
  `${JSON.stringify({
    schemaVersion: 1,
    name: "cooper",
    version,
    platform: "linux",
    arch,
    commit: process.env.GITHUB_SHA ?? process.env.COOPER_BUILD_COMMIT ?? "unknown",
    builtAt: new Date().toISOString(),
  }, null, 2)}\n`,
);

const result = spawnSync(
  "tar",
  ["-czf", tarball, "-C", path.dirname(stage), name],
  { stdio: "inherit" },
);
if (result.status !== 0) {
  throw new Error(`tar failed with exit code ${result.status ?? "unknown"}`);
}

console.log(`linux-runtime: ${path.relative(root, tarball)}`);
