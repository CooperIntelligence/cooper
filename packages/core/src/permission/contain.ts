import { promises as fs } from "node:fs";
import path from "node:path";

export type Containment =
  | { verdict: "inside"; canonical: string; root: string }
  | { verdict: "outside"; canonical: string }
  | { verdict: "unknown"; reason: string };

export type CanonicalRoots = {
  workspace: string;
  extra: readonly string[];
};

export async function makeRoots(input: {
  workspace: string;
  extra?: readonly string[];
}): Promise<CanonicalRoots> {
  const [workspace, extra] = await Promise.all([
    fs.realpath(input.workspace),
    Promise.all((input.extra ?? []).map((root) => fs.realpath(root))),
  ]);
  return { workspace, extra };
}

function windowsPathError(input: string): string | undefined {
  if (/^[\\/]{2}[?.][\\/]/.test(input)) return "Windows device path";

  const hasDrive = /^[a-z]:/i.test(input);
  const rest = hasDrive ? input.slice(2) : input;
  if (hasDrive && !/^[\\/]/.test(rest)) return "Drive-relative path";
  if (rest.includes(":")) return "Alternate data stream";

  // Validate the original segments before path.resolve removes dot segments.
  for (const segment of rest.split(/[\\/]/)) {
    if (segment === "." || segment === "..") continue;
    if (/[. ]$/.test(segment)) return "Trailing dot or space";
    if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(segment)) {
      return "Reserved device name";
    }
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function isUnderRoot(root: string, canonical: string): boolean {
  const relative = path.relative(root, canonical);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export async function contain(roots: CanonicalRoots, input: string): Promise<Containment> {
  if (process.platform === "win32") {
    const reason = windowsPathError(input);
    if (reason !== undefined) return { verdict: "unknown", reason };
    if (/^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/.test(input)) {
      return { verdict: "outside", canonical: path.resolve(roots.workspace, input) };
    }
  }

  let candidate = path.resolve(roots.workspace, input);
  const missing: string[] = [];

  for (;;) {
    let resolved: string;
    try {
      resolved = await fs.realpath(candidate);
    } catch (error) {
      const parent = path.dirname(candidate);
      if (!isMissing(error) || candidate === parent) {
        return { verdict: "unknown", reason: "Cannot resolve path" };
      }

      // realpath also reports ENOENT for a dangling link.
      try {
        await fs.lstat(candidate);
        return { verdict: "unknown", reason: "Path exists but cannot be resolved" };
      } catch (statError) {
        if (!isMissing(statError)) {
          return { verdict: "unknown", reason: "Cannot inspect path" };
        }
      }

      missing.push(path.basename(candidate));
      candidate = parent;
      continue;
    }

    const canonical = path.join(resolved, ...missing.reverse());
    const root = [roots.workspace, ...roots.extra].find((entry) => isUnderRoot(entry, canonical));
    if (root !== undefined) return { verdict: "inside", canonical, root };
    return { verdict: "outside", canonical };
  }
}
