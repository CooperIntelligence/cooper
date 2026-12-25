import { describe, expect, it } from "vitest";
import {
  PACKAGE_NAME,
  isOfficialRegistry,
  normalizeDistTags,
  parsePackJson,
  releaseBuildEnv,
  releaseInfoFromVersion,
  verifyAuditTags,
  verifyPackReport,
  verifyRegistryAudit,
} from "../../../scripts/release-lib.mjs";

describe("release script pure rules", () => {
  it("derives the npm dist-tag strictly from the version line and refuses stable versions", () => {
    expect(releaseInfoFromVersion("0.2.0-alpha.5")).toEqual({
      version: "0.2.0-alpha.5",
      line: "alpha",
      npmTag: "alpha",
      gitTag: "v0.2.0-alpha.5",
    });
    expect(releaseInfoFromVersion("0.2.0-rc.1")).toEqual({
      version: "0.2.0-rc.1",
      line: "rc",
      npmTag: "latest",
      gitTag: "v0.2.0-rc.1",
    });
    expect(() => releaseInfoFromVersion("0.2.0")).toThrow(/Stable version/);
    for (const invalid of ["v0.2.0-rc.1", "0.2.0-rc", "0.2.0-alpha.1+build", "1.2", "", null]) {
      expect(() => releaseInfoFromVersion(invalid)).toThrow(/Invalid release version/);
    }
  });

  it("pins COOPER_BUILD_VERSION to the release version without mutating the base environment", () => {
    const base = { PATH: "/usr/bin", AUTHORIZED: "true", COOPER_BUILD_VERSION: "0.2.0-alpha.4" };
    const env = releaseBuildEnv("0.2.0-rc.1", base);
    expect(env.COOPER_BUILD_VERSION).toBe("0.2.0-rc.1");
    expect(env.PATH).toBe("/usr/bin");
    expect(env.AUTHORIZED).toBe("true");
    expect(base.COOPER_BUILD_VERSION).toBe("0.2.0-alpha.4");
    expect(env).not.toBe(base);

    expect(releaseBuildEnv("0.2.0-rc.1", { COOPER_BUILD_VERSION: "" }).COOPER_BUILD_VERSION).toBe("0.2.0-rc.1");
    expect(releaseBuildEnv("0.2.0-rc.1", {}).COOPER_BUILD_VERSION).toBe("0.2.0-rc.1");
    for (const invalid of ["", undefined, null, 1]) {
      expect(() => releaseBuildEnv(invalid, base)).toThrow(/non-empty release version/);
    }
  });

  it("recognizes only official npm registry origins as valid publish targets", () => {
    expect(isOfficialRegistry("https://registry.npmjs.org")).toBe(true);
    expect(isOfficialRegistry("https://registry.npmjs.org/")).toBe(true);
    expect(isOfficialRegistry("https://registry.npmjs.org")).toBe(true);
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
    const expected = { latest: "0.1.0-rc.1", alpha: "0.2.0-alpha.4" };
    expect(normalizeDistTags([expected])).toEqual(expected);
    expect(normalizeDistTags(expected)).toEqual(expected);
    expect(normalizeDistTags({ "dist-tags": expected })).toEqual(expected);
    expect(() => normalizeDistTags(null)).toThrow(/dist-tags/);
  });

  it("parses npm pack JSON from legacy arrays and npm 12 package-keyed objects after prepack logs", () => {
    const report = { name: PACKAGE_NAME, version: "0.2.0-rc.1", files: [] };
    const keyed = `bundle: apps/cli/dist/cooper.mjs (6.2 MiB)\n{\n  "${PACKAGE_NAME}": ${JSON.stringify(report)}\n}\n`;
    expect(parsePackJson(keyed)).toEqual([report]);
    const legacy = `bundle: ...\n${JSON.stringify([report])}\n`;
    expect(parsePackJson(legacy)).toEqual([report]);
    expect(() => parsePackJson("no json here")).toThrow(/Could not parse npm pack/);
  });

  it("accepts only the exact 4-file tarball for the right package and version", () => {
    const files = ["package.json", "dist/cooper.mjs", "README.md", "LICENSE"].map((path) => ({ path }));
    expect(verifyPackReport([{ name: PACKAGE_NAME, version: "0.2.0-rc.1", files }], "0.2.0-rc.1")).toHaveLength(4);

    const withEnv = [...files, { path: ".env" }];
    expect(() => verifyPackReport([{ name: PACKAGE_NAME, version: "0.2.0-rc.1", files: withEnv }], "0.2.0-rc.1")).toThrow(/files mismatch/);
    const withSource = [...files, { path: "src/index.tsx" }];
    expect(() => verifyPackReport([{ name: PACKAGE_NAME, version: "0.2.0-rc.1", files: withSource }], "0.2.0-rc.1")).toThrow(/files mismatch/);
    expect(() => verifyPackReport([{ name: PACKAGE_NAME, version: "0.2.0-rc.1", files }], "0.2.0-rc.2")).toThrow(/version/);
  });

  it("validates R7 pointer suffixes and R4 line separation after an rc publish", () => {
    const info = releaseInfoFromVersion("0.2.0-rc.1");
    const before = { latest: "0.1.0-rc.1", alpha: "0.2.0-alpha.4" };
    const good = {
      info,
      versions: ["0.1.0-rc.1", "0.2.0-alpha.4", "0.2.0-rc.1"],
      distTags: { latest: "0.2.0-rc.1", alpha: "0.2.0-alpha.4" },
      before,
    };
    expect(verifyRegistryAudit(good).latest).toBe("0.2.0-rc.1");

    expect(() => verifyRegistryAudit({
      ...good,
      versions: [...good.versions, "0.2.0-alpha.5"],
      distTags: { ...good.distTags, alpha: "0.2.0-alpha.5" },
    })).toThrow(/alpha pointer/);
    expect(() => verifyRegistryAudit({ ...good, distTags: { ...good.distTags, latest: "0.2.0-alpha.4" } })).toThrow(/-rc\. version/);
    expect(() => verifyRegistryAudit({ ...good, versions: ["0.1.0-rc.1"] })).toThrow(/does not include/);
  });

  it("validates that an alpha publish moves only alpha and both pointers stay on published versions", () => {
    const info = releaseInfoFromVersion("0.2.0-alpha.5");
    const before = { latest: "0.1.0-rc.1", alpha: "0.2.0-alpha.4" };
    const good = {
      info,
      versions: ["0.1.0-rc.1", "0.2.0-alpha.4", "0.2.0-alpha.5"],
      distTags: { latest: "0.1.0-rc.1", alpha: "0.2.0-alpha.5" },
      before,
    };
    expect(verifyRegistryAudit(good).alpha).toBe("0.2.0-alpha.5");
    expect(() => verifyRegistryAudit({
      ...good,
      versions: [...good.versions, "0.2.0-rc.1"],
      distTags: { ...good.distTags, latest: "0.2.0-rc.1" },
    })).toThrow(/latest pointer/);
    expect(() => verifyRegistryAudit({ ...good, distTags: { ...good.distTags, alpha: "0.2.0-rc.1" } })).toThrow(/-alpha\. version/);
  });

  it("allows standalone audit of an older published version without pinning the dist-tag tip", () => {
    const info = releaseInfoFromVersion("0.1.0-rc.1");
    const params = {
      info,
      versions: ["0.1.0-rc.1", "0.2.0-rc.1", "0.2.0-alpha.4"],
      distTags: { latest: "0.2.0-rc.1", alpha: "0.2.0-alpha.4" },
    };
    expect(() => verifyRegistryAudit(params)).toThrow(/R7 violation/);
    expect(verifyRegistryAudit({ ...params, requireTargetPointer: false }).version).toBe("0.1.0-rc.1");
    expect(() => verifyRegistryAudit({
      ...params,
      requireTargetPointer: false,
      info: releaseInfoFromVersion("0.1.0-rc.2"),
    })).toThrow(/does not include/);
    expect(() => verifyRegistryAudit({
      ...params,
      requireTargetPointer: false,
      distTags: { ...params.distTags, alpha: "0.2.0-rc.1" },
    })).toThrow(/-alpha\. version/);
  });

  it("reconciles remote annotated tags with optional local tags and catches missing or mismatched tags", () => {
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
    expect(() => verifyAuditTags({ gitTag, localCommit: "bbb222", lsRemoteOutput: "" })).toThrow(/missing on origin.*git push origin refs\/tags\/v0\.2\.0-rc\.1/);
    expect(() => verifyAuditTags({ gitTag, localCommit: null, lsRemoteOutput: `bbb222\trefs/tags/${gitTag}\n` })).toThrow(/annotated/);
    expect(() => verifyAuditTags({ gitTag, localCommit: "ccc333", lsRemoteOutput: lsRemote })).toThrow(/mismatch/);
  });
});
