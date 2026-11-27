import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contain, makeRoots, type CanonicalRoots } from "../src/permission/contain.js";

const win32 = process.platform === "win32";
const linkType = win32 ? "junction" : "dir";

let base = "";
let root = "";
let extraRoot = "";
let roots: CanonicalRoots;

beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "cooper-contain-"));
  root = path.join(base, "ws");
  extraRoot = path.join(base, "extra");
  const outside = path.join(base, "outside");
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.mkdir(extraRoot, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(root, "src", "app.ts"), "x");
  await fs.writeFile(path.join(extraRoot, "cache.txt"), "x");
  await fs.writeFile(path.join(outside, "secret.txt"), "x");
  await fs.symlink(outside, path.join(root, "link-out"), linkType);
  await fs.symlink(path.join(root, "src"), path.join(root, "link-in"), linkType);
  roots = await makeRoots({ workspace: root, extra: [extraRoot] });
});

afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true }).catch(() => undefined);
});

describe("contain", () => {
  it("accepts a file inside the workspace", async () => {
    const result = await contain(roots, path.join("src", "app.ts"));
    expect(result).toEqual({
      verdict: "inside",
      canonical: path.join(roots.workspace, "src", "app.ts"),
      root: roots.workspace,
    });
  });

  it("normalizes dot segments that stay inside", async () => {
    const result = await contain(roots, path.join("src", "..", "src", "app.ts"));
    expect(result.verdict).toBe("inside");
  });

  it("rejects a lexical escape", async () => {
    const result = await contain(roots, path.join("..", "..", "Windows", "System32", "hosts"));
    expect(result.verdict).toBe("outside");
  });

  it("rejects an absolute path outside every root", async () => {
    const result = await contain(roots, path.join(base, "outside", "secret.txt"));
    expect(result.verdict).toBe("outside");
  });

  it("rejects a link that points outside", async () => {
    const result = await contain(roots, path.join("link-out", "secret.txt"));
    expect(result.verdict).toBe("outside");
    if (result.verdict === "outside") expect(result.canonical).toContain("secret.txt");
  });

  it("accepts a link that points inside", async () => {
    const result = await contain(roots, path.join("link-in", "app.ts"));
    expect(result).toEqual({
      verdict: "inside",
      canonical: path.join(roots.workspace, "src", "app.ts"),
      root: roots.workspace,
    });
  });

  it("accepts a new file whose parent exists", async () => {
    const result = await contain(roots, path.join("src", "new.ts"));
    expect(result).toEqual({
      verdict: "inside",
      canonical: path.join(roots.workspace, "src", "new.ts"),
      root: roots.workspace,
    });
  });

  it("accepts a new file with missing parents", async () => {
    const result = await contain(roots, path.join("a", "b", "c.ts"));
    expect(result.verdict).toBe("inside");
  });

  it("resolves the workspace root itself", async () => {
    const result = await contain(roots, "");
    expect(result).toEqual({
      verdict: "inside",
      canonical: roots.workspace,
      root: roots.workspace,
    });
  });

  it("accepts a file under an extra root", async () => {
    const result = await contain(roots, path.join(extraRoot, "cache.txt"));
    expect(result).toEqual({
      verdict: "inside",
      canonical: path.join(extraRoot, "cache.txt"),
      root: extraRoot,
    });
  });
});

describe("unresolvable shapes", () => {
  it.skipIf(!win32)("rejects an alternate data stream", async () => {
    expect((await contain(roots, path.join("src", "app.ts:evil"))).verdict).toBe("unknown");
  });

  it.skipIf(!win32)("rejects a reserved device name", async () => {
    expect((await contain(roots, path.join("src", "CON.txt"))).verdict).toBe("unknown");
  });

  it.skipIf(!win32)("rejects a trailing dot", async () => {
    expect((await contain(roots, path.join("src", "app.ts."))).verdict).toBe("unknown");
  });

  it.skipIf(!win32)("rejects a drive-relative path", async () => {
    expect((await contain(roots, "C:temp")).verdict).toBe("unknown");
  });

  it.skipIf(!win32)("rejects a UNC path", async () => {
    expect((await contain(roots, "\\\\server\\share\\x")).verdict).toBe("outside");
  });

  it.skipIf(win32)("reports a dangling link as unknown", async () => {
    await fs.symlink(path.join(base, "missing"), path.join(root, "dangling"), "dir");
    expect((await contain(roots, "dangling")).verdict).toBe("unknown");
  });
});
