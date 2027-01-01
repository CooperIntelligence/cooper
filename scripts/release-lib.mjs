import { createHash } from "node:crypto";

export const PACKAGE_NAME = "@cooper-intelligence/cooper-code";
export const REPO_SLUG = "CooperIntelligence/cooper";
export const EXPECTED_PACK_FILES = ["LICENSE", "README.md", "dist/cooper.mjs", "package.json"];
export const OFFICIAL_REGISTRY_ORIGIN = "https://registry.npmjs.org";
export const LATEST_TAG = "latest";
export const NEXT_TAG = "next";
export const ALPHA_TAG = "alpha";

const PREVIEW_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-(alpha|rc)\.(0|[1-9]\d*)$/;
const BASE_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function parsePreview(version) {
  if (typeof version !== "string") return null;
  const match = PREVIEW_VERSION_RE.exec(version);
  if (!match) return null;
  return {
    version,
    base: [Number(match[1]), Number(match[2]), Number(match[3])],
    line: match[4],
    pre: Number(match[5]),
  };
}

function parseBaseTuple(value) {
  if (typeof value !== "string") throw new Error(`Invalid base version ${JSON.stringify(value)}.`);
  const match = BASE_VERSION_RE.exec(value) ?? PREVIEW_VERSION_RE.exec(value);
  if (!match) throw new Error(`Invalid base version ${JSON.stringify(value)}. Expected X.Y.Z.`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareTuples(a, b) {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function formatBase(tuple) {
  return tuple.join(".");
}

export function comparePreviewVersions(a, b) {
  const left = parsePreview(a);
  const right = parsePreview(b);
  if (!left || !right) {
    throw new Error(`comparePreviewVersions expects two X.Y.Z-alpha.N or X.Y.Z-rc.N versions, got ${JSON.stringify(a)} and ${JSON.stringify(b)}.`);
  }
  const baseCmp = compareTuples(left.base, right.base);
  if (baseCmp !== 0) return baseCmp;
  if (left.line !== right.line) return left.line === "alpha" ? -1 : 1;
  if (left.pre === right.pre) return 0;
  return left.pre < right.pre ? -1 : 1;
}

export function compareBaseVersions(a, b) {
  return compareTuples(parseBaseTuple(a), parseBaseTuple(b));
}

export function isOfficialRegistry(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    return new URL(value.trim()).origin === OFFICIAL_REGISTRY_ORIGIN;
  } catch {
    return false;
  }
}

export function releaseInfoFromVersion(version) {
  const parsed = parsePreview(version);
  if (!parsed) {
    if (typeof version === "string" && BASE_VERSION_RE.test(version)) {
      throw new Error(
        `Stable version ${version} (non-prerelease) is intentionally unsupported until a new release-policy Note re-reviews pointer rules; this script handles alpha/rc only.`,
      );
    }
    throw new Error(
      `Invalid release version ${JSON.stringify(version)}. Expected X.Y.Z-alpha.N or X.Y.Z-rc.N without v prefix.`,
    );
  }
  return {
    version,
    line: parsed.line,
    npmTag: parsed.line === "alpha" ? ALPHA_TAG : NEXT_TAG,
    gitTag: `v${version}`,
  };
}

function maxPublishedRcBase(versions) {
  let max = null;
  for (const entry of versions) {
    const parsed = parsePreview(entry);
    if (parsed && parsed.line === "rc" && (max === null || compareTuples(parsed.base, max) > 0)) {
      max = parsed.base;
    }
  }
  return max === null ? null : formatBase(max);
}

export function verifyAlphaTrainAdvance({ info, versions, previousAlpha = null }) {
  if (!info || info.line !== "alpha") {
    throw new Error("verifyAlphaTrainAdvance expects alpha release info.");
  }
  if (!Array.isArray(versions)) {
    throw new Error("Registry versions list is required to validate the alpha base rule.");
  }
  const candidateBase = info.version.slice(0, info.version.indexOf("-"));
  const rcBase = maxPublishedRcBase(versions);
  if (rcBase !== null && compareBaseVersions(candidateBase, rcBase) <= 0) {
    throw new Error(
      `Alpha base rule violation: alpha base ${candidateBase} must be strictly greater than every published rc base (current max rc base ${rcBase}). Bump to the next base (e.g. patch increment) instead of publishing more alpha on an rc base.`,
    );
  }
  if (previousAlpha !== null && previousAlpha !== undefined) {
    const parsedPrevious = parsePreview(previousAlpha);
    if (!parsedPrevious || parsedPrevious.line !== "alpha") {
      throw new Error(`Existing alpha dist-tag points to non-alpha version "${previousAlpha}".`);
    }
    if (comparePreviewVersions(info.version, previousAlpha) <= 0) {
      throw new Error(
        `Alpha version ${info.version} must be SemVer-higher than the current alpha pointer target ${previousAlpha}.`,
      );
    }
  }
  return true;
}

export function verifyPrepareVersion({ version, currentVersion, versions, distTags = {} }) {
  const info = releaseInfoFromVersion(version);
  if (comparePreviewVersions(version, currentVersion) <= 0) {
    throw new Error(`Target version ${version} must be SemVer-higher than current manifest version ${currentVersion}.`);
  }
  if (!Array.isArray(versions)) {
    throw new Error("Registry versions list is required for prepare.");
  }
  if (versions.includes(version)) {
    throw new Error(`R5 violation: ${PACKAGE_NAME}@${version} already exists on npm and cannot be reused.`);
  }
  if (info.line === "alpha") {
    verifyAlphaTrainAdvance({ info, versions, previousAlpha: distTags.alpha ?? null });
  }
  return info;
}

export function updatedVersionManifests(cliPackage, packageLock, version) {
  releaseInfoFromVersion(version);
  if (!cliPackage || typeof cliPackage !== "object" || !packageLock?.packages?.["apps/cli"]) {
    throw new Error("Expected an apps/cli package.json object and a lockfile with packages['apps/cli'].");
  }
  return {
    cliPackage: { ...cliPackage, version },
    packageLock: {
      ...packageLock,
      packages: {
        ...packageLock.packages,
        "apps/cli": { ...packageLock.packages["apps/cli"], version },
      },
    },
  };
}

export function releaseBuildEnv(version, baseEnv = process.env) {
  if (typeof version !== "string" || !version) {
    throw new Error("releaseBuildEnv requires a non-empty release version.");
  }
  return { ...baseEnv, COOPER_BUILD_VERSION: version };
}

export function sha512Integrity(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function tarballPublishDecision({ versionExists, registryIntegrity = null, localIntegrity }) {
  if (typeof localIntegrity !== "string" || !localIntegrity.startsWith("sha512-")) {
    throw new Error(`Local tarball integrity must be a sha512- SRI string, got ${JSON.stringify(localIntegrity)}.`);
  }
  if (!versionExists) return { action: "publish" };
  if (registryIntegrity !== localIntegrity) {
    throw new Error(
      `Version is already published on npm with different dist.integrity (registry ${registryIntegrity}, local ${localIntegrity}). Do NOT republish the same version with changed bytes; bump the version.`,
    );
  }
  return { action: "skip" };
}

export function parsePackJson(stdoutText) {
  const lines = stdoutText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trimStart();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) continue;
    try {
      const parsed = JSON.parse(lines.slice(i).join("\n"));
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === "object") {
        const entries = Object.values(parsed).filter(
          (entry) => entry && typeof entry === "object" && Array.isArray(entry.files),
        );
        if (entries.length > 0) return entries;
      }
    } catch {
      continue;
    }
  }
  throw new Error("Could not parse npm pack JSON report from command output.");
}

export function verifyPackReport(packReport, expectedVersion) {
  if (!Array.isArray(packReport) || packReport.length !== 1) {
    throw new Error("npm pack must report exactly one tarball.");
  }
  const entry = packReport[0];
  if (entry.name !== PACKAGE_NAME) {
    throw new Error(`npm pack reported package ${entry.name}, expected ${PACKAGE_NAME}.`);
  }
  if (entry.version !== expectedVersion) {
    throw new Error(`npm pack reported version ${entry.version}, expected ${expectedVersion}.`);
  }
  const files = (entry.files ?? []).map((file) => String(file.path).replace(/\\/g, "/")).sort();
  const expected = [...EXPECTED_PACK_FILES].sort();
  if (JSON.stringify(files) !== JSON.stringify(expected)) {
    throw new Error(`npm pack files mismatch. Got [${files.join(", ")}], expected [${expected.join(", ")}].`);
  }
  return files;
}

export function verifyTarballEntries(entries) {
  const normalized = (entries ?? [])
    .map((entry) => String(entry).trim())
    .filter((entry) => entry && !entry.endsWith("/"))
    .map((entry) => entry.replace(/^\.\//, ""))
    .sort();
  const expected = EXPECTED_PACK_FILES.map((name) => `package/${name}`).sort();
  if (JSON.stringify(normalized) !== JSON.stringify(expected)) {
    throw new Error(`Tarball entries mismatch. Got [${normalized.join(", ")}], expected [${expected.join(", ")}].`);
  }
  return normalized;
}

export function normalizeDistTags(raw) {
  const obj = Array.isArray(raw) ? raw[0] : raw?.["dist-tags"] ?? raw;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error("Could not parse npm dist-tags response.");
  }
  return obj;
}

function verifyDistTagShape(distTags, versions) {
  if (!distTags || typeof distTags !== "object") {
    throw new Error("npm dist-tags response is missing.");
  }
  if (!versions.includes(distTags.latest) || parsePreview(distTags.latest)?.line !== "rc") {
    throw new Error(`R7 violation: dist-tags.latest "${distTags.latest}" must point to a published -rc. version during preview.`);
  }
  if (!versions.includes(distTags.alpha) || parsePreview(distTags.alpha)?.line !== "alpha") {
    throw new Error(`R7 violation: dist-tags.alpha "${distTags.alpha}" must point to a published -alpha. version.`);
  }
  if (distTags.next !== undefined && distTags.next !== null) {
    if (!versions.includes(distTags.next) || parsePreview(distTags.next)?.line !== "rc") {
      throw new Error(`R7 violation: dist-tags.next "${distTags.next}" must point to a published -rc. version when present.`);
    }
  }
}

function tagOrNull(tags, key) {
  return tags && tags[key] !== undefined ? tags[key] : null;
}

export function verifyRegistryAudit({
  info,
  versions,
  distTags,
  before = null,
  requireTargetPointer = true,
}) {
  if (!Array.isArray(versions) || !versions.includes(info.version)) {
    throw new Error(`npm versions does not include ${info.version} yet.`);
  }
  verifyDistTagShape(distTags, versions);

  if (requireTargetPointer) {
    if (info.line === "alpha") {
      if (distTags.alpha !== info.version) {
        throw new Error(`R4 violation: after an alpha publish, dist-tag alpha is "${distTags.alpha}", expected ${info.version}.`);
      }
      verifyAlphaTrainAdvance({ info, versions, previousAlpha: before?.alpha ?? null });
      if (before) {
        if (tagOrNull(distTags, LATEST_TAG) !== tagOrNull(before, LATEST_TAG)) {
          throw new Error(`R4 violation: alpha publish moved the latest pointer from "${before.latest}" to "${distTags.latest}".`);
        }
        if (tagOrNull(distTags, NEXT_TAG) !== tagOrNull(before, NEXT_TAG)) {
          throw new Error(`R4 violation: alpha publish moved the next pointer from "${before.next ?? null}" to "${distTags.next ?? null}".`);
        }
      }
    } else {
      if (distTags.next !== info.version) {
        throw new Error(`R4 violation: after an rc upload, dist-tag next is "${distTags.next}", expected ${info.version}.`);
      }
      if (before) {
        if (tagOrNull(distTags, LATEST_TAG) !== tagOrNull(before, LATEST_TAG)) {
          throw new Error(`R4 violation: rc upload moved the latest pointer from "${before.latest}" to "${distTags.latest}".`);
        }
        if (tagOrNull(distTags, ALPHA_TAG) !== tagOrNull(before, ALPHA_TAG)) {
          throw new Error(`R4 violation: rc upload moved the alpha pointer from "${before.alpha}" to "${distTags.alpha}".`);
        }
      }
    }
  }

  return {
    version: info.version,
    latest: distTags.latest,
    alpha: distTags.alpha,
    next: distTags.next ?? null,
  };
}

export function promoteTargetInfo(version) {
  const info = releaseInfoFromVersion(version);
  if (info.line !== "rc") {
    throw new Error(`promote only moves latest to an -rc. version during preview, got ${version}.`);
  }
  return info;
}

export function promoteCredentialGuardError({ githubActions, nodeAuthToken }) {
  if (githubActions !== "true") return null;
  if (typeof nodeAuthToken === "string" && nodeAuthToken.trim() !== "") return null;
  return (
    "promote --apply in GitHub Actions requires NODE_AUTH_TOKEN: GitHub environment `npm-stage` is missing secret `NPM_STAGE_TOKEN` (npm `dist-tag` does not support OIDC trusted publishing). " +
    "Create `npm-stage` under Settings -> Environments and add a granular token secret with dist-tag permission, or run locally after `npm login`: npm run release -- promote <version> --apply (add --otp <code> when 2FA is enabled)."
  );
}

export function verifyPromotePlan({ version, versions, distTags }) {
  promoteTargetInfo(version);
  if (!Array.isArray(versions) || !versions.includes(version)) {
    throw new Error(`promote target ${version} is not in published npm versions.`);
  }
  verifyDistTagShape(distTags, versions);
  const from = distTags[LATEST_TAG] ?? null;
  let action = "noop";
  if (from !== version) {
    if (from === null || comparePreviewVersions(version, from) > 0) action = from === null ? "set" : "forward";
    else action = "rollback";
  }
  return { tag: LATEST_TAG, from, to: version, action };
}

export function verifyPromoteResult({ plan, versions, before, after }) {
  verifyDistTagShape(after, versions);
  if (after[LATEST_TAG] !== plan.to) {
    throw new Error(`After promote, dist-tag latest is "${after[LATEST_TAG]}", expected "${plan.to}".`);
  }
  if (tagOrNull(after, ALPHA_TAG) !== tagOrNull(before, ALPHA_TAG)) {
    throw new Error(`promote moved the alpha pointer from "${before.alpha}" to "${after.alpha}".`);
  }
  if (tagOrNull(after, NEXT_TAG) !== tagOrNull(before, NEXT_TAG)) {
    throw new Error(`promote moved the next pointer from "${before.next ?? null}" to "${after.next ?? null}".`);
  }
  return true;
}

export function verifyReleaseCommitBranches(branches) {
  if (!Array.isArray(branches)) {
    throw new Error("Expected a list of remote branches containing the release commit.");
  }
  const allowed = branches
    .map((branch) => String(branch).trim().replace(/^\*\s*/, "").replace(/^origin\//, ""))
    .filter((branch) => branch === "main" || /^release\/\S+$/.test(branch));
  if (allowed.length === 0) {
    throw new Error(
      `R6 violation: release commit is not on origin/main or any origin/release/* branch (containing remote branches: [${branches.join(", ")}]). Merge the release commit to one of those branches before publishing.`,
    );
  }
  return allowed;
}

export function expectedPayloadAssetNames(version) {
  releaseInfoFromVersion(version);
  return [
    `CooperDesktopSetup-${version}-windows-x64.exe`,
    `CooperSetup-${version}-windows-x64.exe`,
    `cooper-${version}-linux-x64.tar.gz`,
    `cooper-launcher-${version}-linux-x64`,
    "install.sh",
  ].sort();
}

export function expectedReleaseAssetNames(version) {
  return [...expectedPayloadAssetNames(version), "SHA256SUMS"].sort();
}

export function parseSha256Sums(text) {
  if (typeof text !== "string") throw new Error("SHA256SUMS content must be a string.");
  const sums = {};
  for (const rawLine of text.split(/\r?\n/)) {
    if (rawLine.trim() === "") continue;
    const match = /^([0-9a-fA-F]{64}) [ *](\S.*)$/.exec(rawLine);
    if (!match) throw new Error(`Malformed SHA256SUMS line: ${JSON.stringify(rawLine)}`);
    const name = match[2];
    if (name !== name.trim() || Object.prototype.hasOwnProperty.call(sums, name)) {
      throw new Error(`Duplicate or whitespace-padded filename in SHA256SUMS: ${JSON.stringify(name)}`);
    }
    Object.defineProperty(sums, name, {
      value: match[1].toLowerCase(),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return sums;
}

export function verifySha256Digest(bytes, expectedDigest, label = "artifact") {
  if (typeof expectedDigest !== "string" || !/^sha256:[0-9a-fA-F]{64}$/.test(expectedDigest)) {
    throw new Error(`${label} has no valid sha256 digest from GitHub: ${JSON.stringify(expectedDigest)}`);
  }
  const actual = sha256Hex(bytes);
  if (actual !== expectedDigest.slice("sha256:".length).toLowerCase()) {
    throw new Error(`${label} SHA-256 mismatch: GitHub digest ${expectedDigest}, computed ${actual}.`);
  }
  return actual;
}

export function verifyReleaseAssetSet({ assets, sumsText, version, requireDigests = true }) {
  if (!Array.isArray(assets)) throw new Error("GitHub Release assets list is missing.");
  const actualNames = assets.map((asset) => String(asset?.name));
  if (new Set(actualNames).size !== actualNames.length) {
    throw new Error(`GitHub Release has duplicate asset names: [${actualNames.join(", ")}].`);
  }
  const expectedAll = expectedReleaseAssetNames(version);
  const sortedActual = [...actualNames].sort();
  if (JSON.stringify(sortedActual) !== JSON.stringify(expectedAll)) {
    const unexpected = sortedActual.filter((name) => !expectedAll.includes(name));
    const missing = expectedAll.filter((name) => !sortedActual.includes(name));
    throw new Error(
      `Release assets mismatch for ${version}. Missing: [${missing.join(", ") || "none"}]; unexpected: [${unexpected.join(", ") || "none"}].`,
    );
  }

  const sums = parseSha256Sums(sumsText);
  const expectedPayload = expectedPayloadAssetNames(version);
  const sumNames = Object.keys(sums).sort();
  if (JSON.stringify(sumNames) !== JSON.stringify(expectedPayload)) {
    throw new Error(`SHA256SUMS entries mismatch. Got [${sumNames.join(", ")}], expected [${expectedPayload.join(", ")}].`);
  }

  for (const name of expectedPayload) {
    const asset = assets.find((entry) => entry.name === name);
    if (!requireDigests && asset.digest == null) continue;
    if (typeof asset.digest !== "string" || !/^sha256:[0-9a-fA-F]{64}$/i.test(asset.digest)) {
      throw new Error(`Asset ${name} is missing a valid GitHub sha256 digest.`);
    }
    if (asset.digest.slice("sha256:".length).toLowerCase() !== sums[name]) {
      throw new Error(`SHA-256 mismatch for asset ${name}: SHA256SUMS has ${sums[name]}, GitHub reports ${asset.digest}.`);
    }
  }
  return expectedPayload;
}

export function findReleaseByTag(releases, tag) {
  if (!Array.isArray(releases)) {
    throw new Error("GitHub releases list response is not an array.");
  }
  if (typeof tag !== "string" || !tag) {
    throw new Error("findReleaseByTag requires a non-empty tag name.");
  }
  const matches = releases.filter((release) => release && release.tag_name === tag);
  if (matches.length > 1) {
    throw new Error(`Multiple GitHub Releases matched tag ${tag} in the list response.`);
  }
  return matches[0] ?? null;
}

export function verifyGitHubRelease({ release, version, sumsText }) {
  if (!release || typeof release !== "object") {
    throw new Error(`GitHub Release for v${version} is missing.`);
  }
  if (release.tag_name !== `v${version}`) {
    throw new Error(`GitHub Release tag_name is "${release.tag_name}", expected "v${version}".`);
  }
  if (release.draft !== false) {
    throw new Error(`GitHub Release v${version} is still a draft; publish it only after assets and npm are ready.`);
  }
  if (release.prerelease !== true) {
    throw new Error(`GitHub Release v${version} must have prerelease=true during preview.`);
  }
  return verifyReleaseAssetSet({ assets: release.assets, sumsText, version });
}

export function verifyAuditTags({ gitTag, localCommit = null, lsRemoteOutput = "" }) {
  let tagObject = null;
  let peeledCommit = null;
  for (const line of lsRemoteOutput.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [sha, ref] = line.trim().split(/\s+/);
    if (ref === `refs/tags/${gitTag}`) tagObject = sha;
    if (ref === `refs/tags/${gitTag}^{}`) peeledCommit = sha;
  }
  if (!tagObject) {
    throw new Error(
      `Tag ${gitTag} is missing on origin even though the version is on npm. Push it with: git push origin refs/tags/${gitTag} (create it on the released commit first if this machine does not have it yet).`,
    );
  }
  if (!peeledCommit) {
    throw new Error(`Tag ${gitTag} on origin must be annotated (R2), but no peeled ^{} ref was returned.`);
  }
  if (localCommit && localCommit !== peeledCommit) {
    throw new Error(`Tag ${gitTag} mismatch: local tag points to ${localCommit}, origin tag points to ${peeledCommit}.`);
  }
  return { tagCommit: peeledCommit, localTagPresent: Boolean(localCommit) };
}
