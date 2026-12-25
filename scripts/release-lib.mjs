export const PACKAGE_NAME = "@cooper-intelligence/cooper-code";
export const EXPECTED_PACK_FILES = ["LICENSE", "README.md", "dist/cooper.mjs", "package.json"];
export const OFFICIAL_REGISTRY_ORIGIN = "https://registry.npmjs.org";

export function isOfficialRegistry(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    return new URL(value.trim()).origin === OFFICIAL_REGISTRY_ORIGIN;
  } catch {
    return false;
  }
}

const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|rc)\.(0|[1-9]\d*))?$/;

export function releaseInfoFromVersion(version) {
  if (typeof version !== "string" || !VERSION_RE.test(version)) {
    throw new Error(
      `Invalid release version ${JSON.stringify(version)}. Expected X.Y.Z-alpha.N, X.Y.Z-rc.N or X.Y.Z without v prefix.`,
    );
  }
  if (version.includes("-alpha.")) {
    return { version, line: "alpha", npmTag: "alpha", gitTag: `v${version}` };
  }
  if (version.includes("-rc.")) {
    return { version, line: "rc", npmTag: "latest", gitTag: `v${version}` };
  }
  throw new Error(
    `Stable version ${version} requires re-reviewing Tag Discipline pointer rules before the first stable release. This script currently handles alpha/rc only.`,
  );
}

export function parsePackJson(stdoutText) {
  const lines = stdoutText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trimStart();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) continue;
    let parsed;
    try {
      parsed = JSON.parse(lines.slice(i).join("\n"));
    } catch {
      continue;
    }
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object") {
      const entries = Object.values(parsed).filter(
        (entry) => entry && typeof entry === "object" && Array.isArray(entry.files),
      );
      if (entries.length > 0) return entries;
    }
  }
  throw new Error("Could not parse npm pack JSON report from command output.");
}

export function verifyPackReport(packReport, expectedVersion) {
  if (!Array.isArray(packReport) || packReport.length !== 1) {
    throw new Error("npm pack --dry-run must report exactly one tarball.");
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

export function releaseBuildEnv(version, baseEnv = process.env) {
  if (typeof version !== "string" || !version) {
    throw new Error("releaseBuildEnv requires a non-empty release version.");
  }
  return { ...baseEnv, COOPER_BUILD_VERSION: version };
}

export function normalizeDistTags(raw) {
  const obj = Array.isArray(raw) ? raw[0] : raw?.["dist-tags"] ?? raw;
  if (!obj || typeof obj !== "object") {
    throw new Error("Could not parse npm dist-tags response.");
  }
  return obj;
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
  if (!distTags || typeof distTags !== "object") {
    throw new Error("npm dist-tags response is missing.");
  }
  if (typeof distTags.latest !== "string" || !/-rc\.\d+$/.test(distTags.latest)) {
    throw new Error(`R7 violation: dist-tags.latest "${distTags.latest}" must point to an -rc. version during preview.`);
  }
  if (typeof distTags.alpha !== "string" || !/-alpha\.\d+$/.test(distTags.alpha)) {
    throw new Error(`R7 violation: dist-tags.alpha "${distTags.alpha}" must point to an -alpha. version.`);
  }
  if (!versions.includes(distTags.latest) || !versions.includes(distTags.alpha)) {
    throw new Error("R7 violation: dist-tag targets must belong to published versions.");
  }

  if (requireTargetPointer) {
    if (info.line === "rc" && distTags.latest !== info.version) {
      throw new Error(`R7 violation: after an rc publish, dist-tags.latest is "${distTags.latest}", expected ${info.version}.`);
    }
    if (info.line === "alpha" && distTags.alpha !== info.version) {
      throw new Error(`R7 violation: after an alpha publish, dist-tags.alpha is "${distTags.alpha}", expected ${info.version}.`);
    }
    if (before && info.line === "rc" && distTags.alpha !== before.alpha) {
      throw new Error(`R4 violation: rc publish moved the alpha pointer from "${before.alpha}" to "${distTags.alpha}".`);
    }
    if (before && info.line === "alpha" && distTags.latest !== before.latest) {
      throw new Error(`R4 violation: alpha publish moved the latest pointer from "${before.latest}" to "${distTags.latest}".`);
    }
  }

  return {
    version: info.version,
    latest: distTags.latest,
    alpha: distTags.alpha,
  };
}
