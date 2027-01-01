import { describe, expect, it } from "vitest";
import {
  PACKAGE_NAME,
  compareBaseVersions,
  comparePreviewVersions,
  expectedPayloadAssetNames,
  findReleaseByTag,
  expectedReleaseAssetNames,
  isOfficialRegistry,
  normalizeDistTags,
  parsePackJson,
  parseSha256Sums,
  promoteCredentialGuardError,
  promoteTargetInfo,
  releaseBuildEnv,
  releaseInfoFromVersion,
  sha256Hex,
  sha512Integrity,
  tarballPublishDecision,
  updatedVersionManifests,
  verifyAlphaTrainAdvance,
  verifyAuditTags,
  verifyGitHubRelease,
  verifyPackReport,
  verifyPrepareVersion,
  verifyPromotePlan,
  verifyPromoteResult,
  verifyRegistryAudit,
  verifyReleaseAssetSet,
  verifyReleaseCommitBranches,
  verifySha256Digest,
  verifyTarballEntries,
} from "../../../scripts/release-lib.mjs";

function makeReleaseFixture(version = "0.2.0-rc.1") {
  const names = expectedPayloadAssetNames(version);
  const files = names.map((name, index) => {
    const body = Buffer.from(`payload ${index}: ${name}`);
    const hex = sha256Hex(body);
    return { name, body, hex };
  });
  const sumsText = `${files.map((file) => `${file.hex}  ${file.name}`).join("\n")}\n`;
  const assets = [
    ...files.map((file) => ({ name: file.name, digest: `sha256:${file.hex}` })),
    { name: "SHA256SUMS", digest: `sha256:${sha256Hex(Buffer.from(sumsText))}` },
  ];
  return {
    files,
    sumsText,
    assets,
    release: { tag_name: `v${version}`, draft: false, prerelease: true, assets },
  };
}

describe("release script pure rules", () => {
  it("maps alpha uploads to alpha and rc uploads to next while refusing non-prerelease versions", () => {
    expect(releaseInfoFromVersion("0.2.1-alpha.1")).toEqual({
      version: "0.2.1-alpha.1",
      line: "alpha",
      npmTag: "alpha",
      gitTag: "v0.2.1-alpha.1",
    });
    expect(releaseInfoFromVersion("0.2.0-rc.1")).toEqual({
      version: "0.2.0-rc.1",
      line: "rc",
      npmTag: "next",
      gitTag: "v0.2.0-rc.1",
    });
    expect(() => releaseInfoFromVersion("0.2.0")).toThrow(/Stable version/);
    expect(() => releaseInfoFromVersion("1.0.0")).toThrow(/Stable version/);
    for (const invalid of ["v0.2.0-rc.1", "0.2.0-rc", "0.2.0-alpha.1+build", "1.2", "", null]) {
      expect(() => releaseInfoFromVersion(invalid)).toThrow(/Invalid release version/);
    }
  });

  it("compares preview versions and bases by SemVer numeric fields rather than git string order", () => {
    expect(comparePreviewVersions("0.2.0-alpha.2", "0.2.0-alpha.10")).toBe(-1);
    expect(comparePreviewVersions("0.2.0-alpha.5", "0.2.0-rc.1")).toBe(-1);
    expect(comparePreviewVersions("0.2.0-rc.1", "0.2.0-rc.1")).toBe(0);
    expect(comparePreviewVersions("0.2.1-alpha.1", "0.2.0-rc.1")).toBe(1);
    expect(compareBaseVersions("0.2.1", "0.2.0")).toBe(1);
    expect(compareBaseVersions("0.10.0-alpha.1", "0.2.9")).toBe(1);
  });

  it("enforces the alpha base rule against all published rc bases and SemVer monotonic alpha movement", () => {
    const versions = ["0.0.0-stage", "0.2.0-alpha.4", "0.2.0-rc.1"];
    const nextAlpha = releaseInfoFromVersion("0.2.1-alpha.1");
    expect(verifyAlphaTrainAdvance({ info: nextAlpha, versions, previousAlpha: "0.2.0-alpha.4" })).toBe(true);

    const sameBaseAlpha = releaseInfoFromVersion("0.2.0-alpha.5");
    expect(() => verifyAlphaTrainAdvance({ info: sameBaseAlpha, versions, previousAlpha: "0.2.0-alpha.4" })).toThrow(/alpha base rule violation/i);
    expect(() => verifyAlphaTrainAdvance({ info: nextAlpha, versions, previousAlpha: "0.2.1-alpha.2" })).toThrow(/higher than the current alpha/);
  });

  it("pins COOPER_BUILD_VERSION to the release version without mutating the base environment", () => {
    const base = { PATH: "/usr/bin", AUTHORIZED: "true", COOPER_BUILD_VERSION: "0.2.0-alpha.4" };
    const env = releaseBuildEnv("0.2.0-rc.1", base);
    expect(env.COOPER_BUILD_VERSION).toBe("0.2.0-rc.1");
    expect(env.PATH).toBe("/usr/bin");
    expect(base.COOPER_BUILD_VERSION).toBe("0.2.0-alpha.4");
    expect(env).not.toBe(base);
    for (const invalid of ["", undefined, null, 1]) {
      expect(() => releaseBuildEnv(invalid, base)).toThrow(/non-empty release version/);
    }
  });

  it("recognizes only official npm registry origins as valid publish targets", () => {
    expect(isOfficialRegistry("https://registry.npmjs.org")).toBe(true);
    expect(isOfficialRegistry("https://registry.npmjs.org/")).toBe(true);
    for (const bad of [
      "https://registry.npmmirror.com",
      "https://registry.npmjs.org.evil.example.com",
      "http://registry.npmjs.org",
      "not a url",
      "",
      undefined,
    ]) {
      expect(isOfficialRegistry(bad)).toBe(false);
    }
  });

  it("normalizes npm 12 array-shaped dist-tags JSON output and bare objects", () => {
    const expected = { latest: "0.2.0-rc.1", next: "0.2.0-rc.2", alpha: "0.2.1-alpha.1" };
    expect(normalizeDistTags([expected])).toEqual(expected);
    expect(normalizeDistTags(expected)).toEqual(expected);
    expect(normalizeDistTags({ "dist-tags": expected })).toEqual(expected);
    expect(() => normalizeDistTags(null)).toThrow(/dist-tags/);
  });

  it("parses npm pack JSON from legacy arrays and npm 12 package-keyed objects after prepack logs", () => {
    const report = { name: PACKAGE_NAME, version: "0.2.0-rc.1", files: [] };
    const keyed = `bundle: apps/cli/dist/cooper.mjs (6.2 MiB)\n{\n  "${PACKAGE_NAME}": ${JSON.stringify(report)}\n}\n`;
    expect(parsePackJson(keyed)).toEqual([report]);
    expect(parsePackJson(`bundle: ...\n${JSON.stringify([report])}\n`)).toEqual([report]);
    expect(() => parsePackJson("no json here")).toThrow(/Could not parse npm pack/);
  });

  it("accepts only the exact 4-file tarball or archive entries for the right package and version", () => {
    const files = ["package.json", "dist/cooper.mjs", "README.md", "LICENSE"].map((path) => ({ path }));
    expect(verifyPackReport([{ name: PACKAGE_NAME, version: "0.2.0-rc.1", files }], "0.2.0-rc.1")).toHaveLength(4);
    expect(() => verifyPackReport([{ name: PACKAGE_NAME, version: "0.2.0-rc.1", files: [...files, { path: ".env" }] }], "0.2.0-rc.1")).toThrow(/files mismatch/);
    expect(() => verifyPackReport([{ name: PACKAGE_NAME, version: "0.2.0-rc.1", files }], "0.2.0-rc.2")).toThrow(/version/);

    const entries = ["package/", "./package/package.json", "package/dist/cooper.mjs", "package/README.md", "package/LICENSE"];
    expect(verifyTarballEntries(entries)).toHaveLength(4);
    expect(() => verifyTarballEntries([...entries, "package/.env"])).toThrow(/Tarball entries mismatch/);
  });

  it("computes sha512 SRI integrity and applies missing-publish / same-skip / different-fail tri-state rules", () => {
    const local = sha512Integrity(Buffer.from("tarball-a"));
    expect(local.startsWith("sha512-")).toBe(true);
    expect(sha512Integrity(Buffer.from("tarball-a"))).toBe(local);
    expect(sha512Integrity(Buffer.from("tarball-b"))).not.toBe(local);

    expect(tarballPublishDecision({ versionExists: false, registryIntegrity: null, localIntegrity: local })).toEqual({ action: "publish" });
    expect(tarballPublishDecision({ versionExists: true, registryIntegrity: local, localIntegrity: local })).toEqual({ action: "skip" });
    expect(() => tarballPublishDecision({ versionExists: true, registryIntegrity: sha512Integrity(Buffer.from("other")), localIntegrity: local })).toThrow(/different dist\.integrity/);
    expect(() => tarballPublishDecision({ versionExists: true, registryIntegrity: null, localIntegrity: local })).toThrow(/different dist\.integrity/);
    expect(() => tarballPublishDecision({ versionExists: false, localIntegrity: "md5-bad" })).toThrow(/sha512-/);
  });

  it("validates that rc upload moves only next and leaves latest and alpha untouched", () => {
    const info = releaseInfoFromVersion("0.2.0-rc.2");
    const before = { latest: "0.2.0-rc.1", alpha: "0.2.0-alpha.4", next: "0.2.0-rc.1" };
    const good = {
      info,
      versions: ["0.1.0-rc.1", "0.2.0-alpha.4", "0.2.0-rc.1", "0.2.0-rc.2"],
      distTags: { latest: "0.2.0-rc.1", alpha: "0.2.0-alpha.4", next: "0.2.0-rc.2" },
      before,
    };
    expect(verifyRegistryAudit(good)).toEqual({
      version: "0.2.0-rc.2",
      latest: "0.2.0-rc.1",
      alpha: "0.2.0-alpha.4",
      next: "0.2.0-rc.2",
    });

    expect(() => verifyRegistryAudit({
      ...good,
      distTags: { ...good.distTags, latest: "0.2.0-rc.2" },
    })).toThrow(/latest pointer/);
    expect(() => verifyRegistryAudit({
      ...good,
      distTags: { ...good.distTags, alpha: "0.2.1-alpha.1" },
      versions: [...good.versions, "0.2.1-alpha.1"],
    })).toThrow(/alpha pointer/);
    expect(() => verifyRegistryAudit({ ...good, distTags: { ...good.distTags, next: "0.2.0-alpha.4" } })).toThrow(/next/);
    expect(() => verifyRegistryAudit({ ...good, distTags: { ...good.distTags, latest: "0.2.0-alpha.4" } })).toThrow(/-rc\. version/);
  });

  it("allows next to be absent before the first next upload and keeps alpha upload isolated from latest and next", () => {
    const info = releaseInfoFromVersion("0.2.1-alpha.1");
    const before = { latest: "0.2.0-rc.1", alpha: "0.2.0-alpha.4" };
    const good = {
      info,
      versions: ["0.0.0-stage", "0.2.0-rc.1", "0.2.0-alpha.4", "0.2.1-alpha.1"],
      distTags: { latest: "0.2.0-rc.1", alpha: "0.2.1-alpha.1" },
      before,
    };
    expect(verifyRegistryAudit(good).next).toBeNull();

    const badBaseInfo = releaseInfoFromVersion("0.2.0-alpha.5");
    expect(() => verifyRegistryAudit({
      ...good,
      info: badBaseInfo,
      versions: [...good.versions, "0.2.0-alpha.5"],
      distTags: { ...good.distTags, alpha: "0.2.0-alpha.5" },
      before: { ...before, alpha: "0.2.0-alpha.4" },
    })).toThrow(/alpha base/);

    expect(() => verifyRegistryAudit({
      ...good,
      distTags: { ...good.distTags, latest: "0.2.0-rc.2", next: "0.2.0-rc.2" },
      versions: [...good.versions, "0.2.0-rc.2"],
    })).toThrow(/latest pointer/);
  });

  it("validates standalone audit of historical versions without requiring the upload pointer to stay on them", () => {
    const info = releaseInfoFromVersion("0.2.0-rc.1");
    const params = {
      info,
      versions: ["0.2.0-rc.1", "0.2.0-rc.2", "0.2.1-alpha.1"],
      distTags: { latest: "0.2.0-rc.1", next: "0.2.0-rc.2", alpha: "0.2.1-alpha.1" },
      requireTargetPointer: false,
    };
    expect(verifyRegistryAudit(params).version).toBe("0.2.0-rc.1");
    expect(() => verifyRegistryAudit({ ...params, distTags: { ...params.distTags, alpha: "0.2.0-rc.2" } })).toThrow(/-alpha\. version/);
  });

  it("plans and verifies promote of latest only, including forward, rollback, noop, and rejecting alpha targets", () => {
    expect(() => promoteTargetInfo("0.2.1-alpha.1")).toThrow(/-rc\. version/);
    const versions = ["0.2.0-rc.1", "0.2.0-rc.2", "0.2.1-alpha.1"];
    const distTags = { latest: "0.2.0-rc.1", next: "0.2.0-rc.2", alpha: "0.2.1-alpha.1" };

    const forward = verifyPromotePlan({ version: "0.2.0-rc.2", versions, distTags });
    expect(forward).toEqual({ tag: "latest", from: "0.2.0-rc.1", to: "0.2.0-rc.2", action: "forward" });
    expect(verifyPromoteResult({
      plan: forward,
      versions,
      before: distTags,
      after: { ...distTags, latest: "0.2.0-rc.2" },
    })).toBe(true);

    const rollback = verifyPromotePlan({ version: "0.2.0-rc.1", versions, distTags: { ...distTags, latest: "0.2.0-rc.2" } });
    expect(rollback.action).toBe("rollback");
    expect(verifyPromotePlan({ version: "0.2.0-rc.1", versions, distTags }).action).toBe("noop");
    expect(() => verifyPromotePlan({ version: "0.2.0-rc.3", versions, distTags })).toThrow(/not in published/);
    expect(() => verifyPromotePlan({ version: "0.2.1-alpha.1", versions: [...versions, "0.2.1-alpha.1"], distTags })).toThrow(/-rc\. version/);

    const richVersions = ["0.2.0-rc.1", "0.2.0-rc.2", "0.2.0-alpha.4", "0.2.1-alpha.1"];
    expect(() => verifyPromoteResult({
      plan: forward,
      versions: richVersions,
      before: { latest: "0.2.0-rc.1", next: "0.2.0-rc.2", alpha: "0.2.0-alpha.4" },
      after: { latest: "0.2.0-rc.2", next: "0.2.0-rc.2", alpha: "0.2.1-alpha.1" },
    })).toThrow(/promote moved the alpha/);
    expect(() => verifyPromoteResult({
      plan: forward,
      versions: richVersions,
      before: { latest: "0.2.0-rc.1", next: "0.2.0-rc.2", alpha: "0.2.1-alpha.1" },
      after: { latest: "0.2.0-rc.2", next: "0.2.0-rc.1", alpha: "0.2.1-alpha.1" },
    })).toThrow(/promote moved the next/);
    expect(() => verifyPromoteResult({
      plan: forward,
      versions: richVersions,
      before: { ...distTags },
      after: { ...distTags },
    })).toThrow(/After promote, dist-tag latest/);
  });

  it("blocks promote --apply credentials in GitHub Actions only when NODE_AUTH_TOKEN is missing or blank", () => {
    const missing = promoteCredentialGuardError({ githubActions: "true", nodeAuthToken: undefined });
    expect(typeof missing).toBe("string");
    expect(missing).toContain("NPM_STAGE_TOKEN");
    expect(missing).toContain("npm login");
    expect(missing).toContain("npm-stage");
    expect(missing).toContain("--otp");
    expect(missing).toContain("dist-tag");

    for (const blankToken of ["", "   ", "\t\n", null, undefined]) {
      expect(promoteCredentialGuardError({ githubActions: "true", nodeAuthToken: blankToken })).toBe(missing);
    }
    expect(promoteCredentialGuardError({ githubActions: "true", nodeAuthToken: "npm_granular_token" })).toBeNull();
    expect(promoteCredentialGuardError({ githubActions: "true", nodeAuthToken: "  padded-token  " })).toBeNull();
  });

  it("never blocks local npm login promote outside GitHub Actions even when CI=false", () => {
    // Call site passes only process.env.GITHUB_ACTIONS and process.env.NODE_AUTH_TOKEN.
    for (const env of [
      { CI: "false" },
      { CI: "false", NODE_AUTH_TOKEN: "" },
      { CI: "1", GITHUB_ACTIONS: "false" },
      { CI: "true", GITHUB_ACTIONS: "false" },
      {},
    ]) {
      expect(promoteCredentialGuardError({
        githubActions: env.GITHUB_ACTIONS,
        nodeAuthToken: env.NODE_AUTH_TOKEN,
      })).toBeNull();
    }
    for (const githubActions of [undefined, null, "", "false", "FALSE", "True", "0", 1]) {
      expect(promoteCredentialGuardError({ githubActions, nodeAuthToken: undefined })).toBeNull();
    }
    expect(promoteCredentialGuardError.toString()).not.toContain("process.env");
  });

  it("validates prepare version progression and updates only the apps/cli lockfile entry", () => {
    const versions = ["0.0.0-stage", "0.2.0-alpha.4", "0.2.0-rc.1"];
    const distTags = { latest: "0.2.0-rc.1", alpha: "0.2.0-alpha.4" };
    expect(verifyPrepareVersion({ version: "0.2.1-alpha.1", currentVersion: "0.2.0-rc.1", versions, distTags }).npmTag).toBe("alpha");
    expect(verifyPrepareVersion({ version: "0.2.0-rc.2", currentVersion: "0.2.0-rc.1", versions, distTags }).npmTag).toBe("next");
    expect(() => verifyPrepareVersion({ version: "0.2.0-alpha.5", currentVersion: "0.2.0-rc.1", versions, distTags })).toThrow(/SemVer-higher|alpha base/i);
    expect(() => verifyPrepareVersion({ version: "0.2.1-alpha.1", currentVersion: "0.2.1-alpha.1", versions, distTags })).toThrow(/SemVer-higher/);
    expect(() => verifyPrepareVersion({ version: "0.2.0-rc.1", currentVersion: "0.2.0-alpha.4", versions, distTags })).toThrow(/already exists/);

    const cliPackage = { name: PACKAGE_NAME, version: "0.2.0-rc.1", private: undefined };
    const lock = { version: "0.1.0", packages: { "": { version: "0.1.0" }, "apps/cli": { version: "0.2.0-rc.1", name: PACKAGE_NAME } } };
    const updated = updatedVersionManifests(cliPackage, lock, "0.2.0-rc.2");
    expect(updated.cliPackage.version).toBe("0.2.0-rc.2");
    expect(updated.packageLock.packages["apps/cli"].version).toBe("0.2.0-rc.2");
    expect(updated.packageLock.packages[""].version).toBe("0.1.0");
    expect(cliPackage.version).toBe("0.2.0-rc.1");
    expect(lock.packages["apps/cli"].version).toBe("0.2.0-rc.1");
  });

  it("verifies release commit membership on origin/main or origin/release/* branches only", () => {
    expect(verifyReleaseCommitBranches(["origin/main"])).toEqual(["main"]);
    expect(verifyReleaseCommitBranches(["origin/release/0.2.0", "origin/feature/x"])).toEqual(["release/0.2.0"]);
    expect(verifyReleaseCommitBranches(["origin/HEAD", "origin/main"])).toEqual(["main"]);
    expect(() => verifyReleaseCommitBranches(["origin/fix/rc1-polish"])).toThrow(/origin\/main.*origin\/release/);
  });

  it("reconciles remote annotated tags with optional local tags", () => {
    const gitTag = "v0.2.0-rc.1";
    const lsRemote = `aaa111\trefs/tags/${gitTag}\r\nbbb222\trefs/tags/${gitTag}^{}\r\n`;
    expect(verifyAuditTags({ gitTag, localCommit: "bbb222", lsRemoteOutput: lsRemote })).toEqual({
      tagCommit: "bbb222",
      localTagPresent: true,
    });
    expect(verifyAuditTags({ gitTag, localCommit: null, lsRemoteOutput: lsRemote })).toEqual({
      tagCommit: "bbb222",
      localTagPresent: false,
    });
    expect(() => verifyAuditTags({ gitTag, localCommit: "bbb222", lsRemoteOutput: "" })).toThrow(/missing on origin/);
    expect(() => verifyAuditTags({ gitTag, localCommit: null, lsRemoteOutput: `bbb222\trefs/tags/${gitTag}\n` })).toThrow(/annotated/);
    expect(() => verifyAuditTags({ gitTag, localCommit: "ccc333", lsRemoteOutput: lsRemote })).toThrow(/mismatch/);
  });

  it("finds draft as well as published releases from the list endpoint by exact tag", () => {
    const draft = { id: 502797715, tag_name: "v0.2.1-alpha.1", draft: true, prerelease: true };
    const published = { id: 496385884, tag_name: "v0.2.0-rc.1", draft: false, prerelease: true };
    const other = { id: 1, tag_name: "v0.2.0-rc.1-extra", draft: true };
    expect(findReleaseByTag([other, draft, published], "v0.2.1-alpha.1")).toEqual(draft);
    expect(findReleaseByTag([other, draft, published], "v0.2.0-rc.1")).toEqual(published);
    expect(findReleaseByTag([other, draft, published], "v0.9.9")).toBeNull();
    expect(() => findReleaseByTag([draft, { ...draft, id: 999 }], draft.tag_name)).toThrow(/Multiple/);
    expect(() => findReleaseByTag(null, draft.tag_name)).toThrow(/not an array/);
    expect(() => findReleaseByTag([draft], "")).toThrow(/non-empty tag/);
  });

  it("declares the exact 5 payload and 6 release asset names including Windows Desktop preview in deterministic sorted order", () => {
    for (const version of ["0.2.1-alpha.1", "0.2.1-alpha.2", "0.2.1-rc.1", "1.2.3-rc.4"]) {
      const desktop = `CooperDesktopSetup-${version}-windows-x64.exe`;
      const payload = expectedPayloadAssetNames(version);
      expect(payload).toHaveLength(5);
      expect(payload).toEqual([
        desktop,
        `CooperSetup-${version}-windows-x64.exe`,
        `cooper-${version}-linux-x64.tar.gz`,
        `cooper-launcher-${version}-linux-x64`,
        "install.sh",
      ].sort());
      expect(payload).toEqual([...payload].sort());

      const release = expectedReleaseAssetNames(version);
      expect(release).toHaveLength(6);
      expect(release).toEqual([...payload, "SHA256SUMS"].sort());
      expect(release).toEqual([...release].sort());

      // Callers mutating the returned array must not affect later calls.
      payload.reverse();
      expect(expectedPayloadAssetNames(version)).toEqual([...payload].sort());
      expect(expectedReleaseAssetNames(version)).toHaveLength(6);
    }
    expect(expectedPayloadAssetNames("0.2.1-alpha.1")).toEqual(expectedPayloadAssetNames("0.2.1-alpha.1"));
    expect(() => expectedPayloadAssetNames("0.2.1")).toThrow(/Stable version/);
    expect(() => expectedReleaseAssetNames("v0.2.1-alpha.1")).toThrow(/Invalid release version/);
  });

  it("parses SHA256SUMS text/binary formats and cross-checks Release asset digests without downloading large files", () => {
    const fixture = makeReleaseFixture("0.2.0-rc.1");
    const desktopName = "CooperDesktopSetup-0.2.0-rc.1-windows-x64.exe";
    const desktopFile = fixture.files.find((file) => file.name === desktopName);
    expect(desktopFile).toBeDefined();
    expect(parseSha256Sums(fixture.sumsText)).toHaveProperty(desktopName, desktopFile.hex);
    expect(expectedReleaseAssetNames("0.2.0-rc.1")).toHaveLength(6);
    expect(verifyReleaseAssetSet({ assets: fixture.assets, sumsText: fixture.sumsText, version: "0.2.0-rc.1" })).toEqual(expectedPayloadAssetNames("0.2.0-rc.1"));
    expect(verifyGitHubRelease({ release: fixture.release, version: "0.2.0-rc.1", sumsText: fixture.sumsText })).toHaveLength(5);

    const firstFile = fixture.files[0];
    const binarySums = fixture.files.map((file) => `${file.hex.toUpperCase()} *${file.name}`).join("\n");
    expect(parseSha256Sums(binarySums)[firstFile.name]).toBe(firstFile.hex);
    expect(() => parseSha256Sums(`badline\n`)).toThrow(/Malformed SHA256SUMS/);
    expect(() => parseSha256Sums(`${firstFile.hex}  ${firstFile.name}\n${firstFile.hex}  ${firstFile.name}\n`)).toThrow(/Duplicate/);

    const sumsAsset = fixture.assets.find((asset) => asset.name === "SHA256SUMS");
    expect(verifySha256Digest(Buffer.from(fixture.sumsText), sumsAsset.digest, "SHA256SUMS")).toBeTruthy();
    expect(() => verifySha256Digest(Buffer.from("tampered"), sumsAsset.digest, "SHA256SUMS")).toThrow(/SHA-256 mismatch/);

    expect(() => verifyReleaseAssetSet({ assets: fixture.assets.slice(1), sumsText: fixture.sumsText, version: "0.2.0-rc.1" })).toThrow(/Missing:/);

    const tamperedAssets = fixture.assets.map((asset) => asset.name === firstFile.name ? { ...asset, digest: `sha256:${"0".repeat(64)}` } : asset);
    expect(() => verifyReleaseAssetSet({ assets: tamperedAssets, sumsText: fixture.sumsText, version: "0.2.0-rc.1" })).toThrow(/SHA-256 mismatch for asset/);

    expect(() => verifyGitHubRelease({ release: { ...fixture.release, draft: true }, version: "0.2.0-rc.1", sumsText: fixture.sumsText })).toThrow(/draft/);
    expect(() => verifyGitHubRelease({ release: { ...fixture.release, prerelease: false }, version: "0.2.0-rc.1", sumsText: fixture.sumsText })).toThrow(/prerelease/);
    expect(() => verifyGitHubRelease({ release: { ...fixture.release, tag_name: "v0.2.0-rc.2" }, version: "0.2.0-rc.1", sumsText: fixture.sumsText })).toThrow(/tag_name/);
  });

  it("requires the Desktop preview installer in both the asset set and SHA256SUMS and matches its digest", () => {
    const version = "0.2.1-alpha.2";
    const desktopName = `CooperDesktopSetup-${version}-windows-x64.exe`;
    const fixture = makeReleaseFixture(version);
    const escapedDesktop = desktopName.replace(/[.]/g, "\\.");

    // Desktop asset missing from GitHub Release metadata.
    const withoutDesktopAsset = fixture.assets.filter((asset) => asset.name !== desktopName);
    expect(() => verifyReleaseAssetSet({ assets: withoutDesktopAsset, sumsText: fixture.sumsText, version }))
      .toThrow(new RegExp(`Missing: \\[[^\\]]*${escapedDesktop}`));
    expect(() => verifyGitHubRelease({
      release: { ...fixture.release, assets: withoutDesktopAsset },
      version,
      sumsText: fixture.sumsText,
    })).toThrow(/Release assets mismatch/);

    // Desktop listed as a Release asset but omitted from SHA256SUMS (or SHA256SUMS self-listed).
    const sumsLines = fixture.sumsText.trim().split("\n");
    const withoutDesktopInSums = sumsLines.filter((line) => !line.endsWith(`  ${desktopName}`)).join("\n") + "\n";
    expect(() => verifyReleaseAssetSet({ assets: fixture.assets, sumsText: withoutDesktopInSums, version }))
      .toThrow(/SHA256SUMS entries mismatch/);
    expect(() => verifyReleaseAssetSet({
      assets: fixture.assets,
      sumsText: fixture.sumsText + `${"a".repeat(64)}  SHA256SUMS\n`,
      version,
    })).toThrow(/SHA256SUMS entries mismatch/);

    // Desktop asset bytes/digest disagree with SHA256SUMS.
    const desktopDigestMismatch = fixture.assets.map((asset) => asset.name === desktopName
      ? { ...asset, digest: `sha256:${"f".repeat(64)}` }
      : asset);
    expect(() => verifyReleaseAssetSet({ assets: desktopDigestMismatch, sumsText: fixture.sumsText, version }))
      .toThrow(new RegExp(`SHA-256 mismatch for asset ${escapedDesktop}`));

    const desktopMissingDigest = fixture.assets.map((asset) => asset.name === desktopName ? { name: asset.name } : asset);
    expect(() => verifyReleaseAssetSet({ assets: desktopMissingDigest, sumsText: fixture.sumsText, version }))
      .toThrow(/missing a valid GitHub sha256 digest/);
    expect(() => verifyReleaseAssetSet({ assets: desktopMissingDigest, sumsText: fixture.sumsText, version, requireDigests: false }))
      .not.toThrow();
    expect(() => verifyReleaseAssetSet({ assets: desktopDigestMismatch, sumsText: fixture.sumsText, version, requireDigests: false }))
      .toThrow(new RegExp(`SHA-256 mismatch for asset ${escapedDesktop}`));

    // Duplicate Desktop asset entries are rejected.
    const desktopAsset = fixture.assets.find((asset) => asset.name === desktopName);
    expect(() => verifyReleaseAssetSet({
      assets: [...fixture.assets, desktopAsset],
      sumsText: fixture.sumsText,
      version,
    })).toThrow(/duplicate asset names/);
  });

  it("rejects undeclared extra files even when SHA256SUMS or desktop naming is abused", () => {
    const version = "0.2.1-alpha.2";
    const fixture = makeReleaseFixture(version);
    const extras = [
      { name: "extra-notes.txt", body: "undeclared" },
      { name: "CooperDesktopSetup-0.2.1-alpha.2-macos-arm64.dmg", body: "mac desktop not in contract" },
      { name: "CooperDesktopSetup-0.2.0-rc.1-windows-x64.exe", body: "stale version desktop installer" },
    ];
    for (const extra of extras) {
      const hex = sha256Hex(Buffer.from(extra.body));
      const assets = [...fixture.assets, { name: extra.name, digest: `sha256:${hex}` }];
      expect(() => verifyReleaseAssetSet({ assets, sumsText: fixture.sumsText, version }))
        .toThrow(/Release assets mismatch/);
      expect(() => verifyReleaseAssetSet({
        assets,
        sumsText: `${fixture.sumsText}${hex}  ${extra.name}\n`,
        version,
      })).toThrow(/Release assets mismatch/);
    }
  });
});
