import { promises as fs } from "node:fs";
import os from "node:os";
import { cooperHomeName } from "./home.js";
import path from "node:path";
import { parseDocument } from "yaml";
import { z } from "zod";
import { resolveInRoot } from "./tools/paths.js";
import type { Message } from "./types.js";

const MANIFEST = "SKILL.md";
const MAX_FRONTMATTER_BYTES = 16 * 1024;
const MAX_FILE_BYTES = 64 * 1024;
const skillName = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const metadataSchema = z.object({
  name: skillName,
  description: z.string().trim().min(1).max(1024),
});

export type SkillScope = "project" | "user";
export type SkillSource = "cooper" | "agents";

export type Skill = {
  name: string;
  description: string;
  scope: SkillScope;
  source: SkillSource;
  anchor: string;
  relativeDirectory: string;
  directory: string;
};

export type SkillCatalog = {
  /** Keyed by `${scope}:${name}`; one entry per scope and name. */
  skills: ReadonlyMap<string, Skill>;
  warnings: readonly string[];
};

const REFERENCE = /^(project|user):([a-z0-9]+(?:-[a-z0-9]+)*)$/;

function parseManifest(text: string) {
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(text);
  if (!frontmatter || frontmatter.index !== 0) {
    throw new Error("Expected YAML frontmatter at the start of SKILL.md.");
  }
  const document = parseDocument(frontmatter[1] ?? "");
  if (document.errors[0]) throw new Error("Invalid YAML frontmatter.");
  const metadata = metadataSchema.safeParse({
    name: document.get("name"),
    description: document.get("description"),
  });
  if (!metadata.success) throw new Error("Expected a valid name and a description in SKILL.md.");
  return { ...metadata.data, body: text.slice(frontmatter[0].length).trim() };
}

async function readText(file: string, limit: number, prefixOnly = false): Promise<string> {
  if (!(await fs.stat(file)).isFile()) throw new Error("Expected a regular file.");
  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (!prefixOnly && length > limit) throw new Error("Skill file exceeds the 64 KiB read limit.");
    return buffer.subarray(0, Math.min(length, limit)).toString("utf8");
  } finally {
    await handle.close();
  }
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

type SourceSpec = { directory: string; source: SkillSource };
type ScopeSpec = { anchor: string; scope: SkillScope; sources: readonly SourceSpec[] };

const SOURCES: readonly SourceSpec[] = [
  { directory: path.join(".cooper", "skills"), source: "cooper" },
  { directory: path.join(".agents", "skills"), source: "agents" },
];

/**
 * Discover skills in the project and in the user home.
 *
 * Within one scope, `.cooper` shadows `.agents`; the two directories belong to
 * the same author, so the client-specific directory is an explicit override.
 * Across scopes both entries are kept and must be addressed as
 * `project:name` / `user:name`. Identical physical directories are scanned
 * once, and a workspace that is the home directory is scanned once.
 */
export async function discoverSkills(root: string, home = os.homedir()): Promise<SkillCatalog> {
  const skills = new Map<string, Skill>();
  const warnings: string[] = [];
  const seenDirectories = new Set<string>();

  const canonical = async (value: string): Promise<string> => {
    try {
      return await fs.realpath(value);
    } catch {
      return path.resolve(value);
    }
  };
  const [projectAnchor, userAnchor] = await Promise.all([canonical(root), canonical(home)]);
  const scopes: ScopeSpec[] = [{ anchor: projectAnchor, scope: "project", sources: SOURCES }];
  if (userAnchor !== projectAnchor) {
    scopes.push({ anchor: userAnchor, scope: "user", sources: SOURCES });
  }

  for (const { anchor, scope, sources } of scopes) {
    const seenNames = new Map<string, Skill>();
    for (const { directory: parent, source } of sources) {
      let skillsRoot: string;
      let entries: string[];
      try {
        skillsRoot = await resolveInRoot(anchor, parent);
        entries = await fs.readdir(skillsRoot);
      } catch (error) {
        if (!missing(error)) warnings.push("Could not scan " + path.join(anchor, parent) + ".");
        continue;
      }
      for (const entry of entries.sort()) {
        if (!skillName.safeParse(entry).success) continue;
        const relativeDirectory = path.join(parent, entry);
        const location = path.join(anchor, relativeDirectory, MANIFEST);
        try {
          const directory = await resolveInRoot(skillsRoot, entry);
          if (!(await fs.stat(directory)).isDirectory()) continue;
          const file = await resolveInRoot(directory, MANIFEST);
          const metadata = parseManifest(await readText(file, MAX_FRONTMATTER_BYTES, true));
          if (metadata.name !== entry) throw new Error("Skill name must match its directory.");
          const realDirectory = await fs.realpath(directory);
          if (seenDirectories.has(realDirectory)) continue;
          seenDirectories.add(realDirectory);
          const existing = seenNames.get(entry);
          if (existing) {
            warnings.push(location + " is shadowed by " + path.join(existing.directory, MANIFEST) + ".");
            continue;
          }
          const skill: Skill = {
            name: entry,
            description: metadata.description,
            scope,
            source,
            anchor,
            relativeDirectory,
            directory,
          };
          seenNames.set(entry, skill);
          skills.set(`${scope}:${entry}`, skill);
        } catch (error) {
          if (!missing(error)) {
            warnings.push(location + " — " + (error instanceof Error ? error.message : String(error)));
          }
        }
      }
    }
  }

  const byName = new Map<string, Skill[]>();
  for (const skill of skills.values()) {
    const list = byName.get(skill.name) ?? [];
    list.push(skill);
    byName.set(skill.name, list);
  }
  for (const [name, entries] of byName) {
    if (entries.length > 1) {
      const refs = entries.map((skill) => `${skill.scope}:${skill.name}`).sort();
      warnings.push(`Skill "${name}" exists in multiple scopes: ${refs.join(", ")}. Use one of those refs.`);
    }
  }

  return { skills, warnings };
}

/** Stable user-facing name: bare when unique across scopes, qualified otherwise. */
export function skillRef(skill: Skill, catalog: SkillCatalog): string {
  const shared = [...catalog.skills.values()].some(
    (other) => other.name === skill.name && other.scope !== skill.scope,
  );
  return shared ? `${skill.scope}:${skill.name}` : skill.name;
}

/**
 * Resolve a bare name or a `scope:name` reference. A bare name that exists in
 * both scopes is an error: the caller must ask the user to pick one.
 */
export function resolveSkill(catalog: SkillCatalog, ref: string): Skill {
  const value = ref.trim();
  const qualified = REFERENCE.exec(value);
  if (qualified) {
    const skill = catalog.skills.get(`${qualified[1]}:${qualified[2]}`);
    if (!skill) {
      throw new Error(`Unknown skill ${JSON.stringify(value)}. Use /skills to see available skills.`);
    }
    return skill;
  }

  const matches = [...catalog.skills.values()].filter((skill) => skill.name === value);
  if (matches.length === 0) {
    throw new Error(`Unknown skill ${JSON.stringify(value)}. Use /skills to see available skills.`);
  }
  if (matches.length === 1) return matches[0]!;
  const refs = matches.map((skill) => `${skill.scope}:${skill.name}`).sort();
  throw new Error(`Skill ${JSON.stringify(value)} is ambiguous: ${refs.join(", ")}. Use one of those refs.`);
}

/** Resolve the same catalog entry again so retargeted links cannot expand access. */
export async function readSkill(catalog: SkillCatalog, ref: string, file?: string): Promise<string> {
  const skill = resolveSkill(catalog, ref);
  const parent = await resolveInRoot(skill.anchor, path.dirname(skill.relativeDirectory));
  const directory = await resolveInRoot(parent, path.basename(skill.relativeDirectory));
  if (directory !== skill.directory) throw new Error("Skill location changed. Restart Cooper to rediscover skills.");

  if (file !== undefined) {
    if (path.isAbsolute(file) || /^[a-z]:/i.test(file)) throw new Error("Use a path relative to the skill directory.");
    const content = await readText(await resolveInRoot(directory, file), MAX_FILE_BYTES);
    return JSON.stringify({ name: skill.name, file, content });
  }

  const manifest = parseManifest(await readText(await resolveInRoot(directory, MANIFEST), MAX_FILE_BYTES));
  if (manifest.name !== skill.name) throw new Error("Skill name changed. Restart Cooper to rediscover skills.");
  return JSON.stringify({ name: skill.name, directory, instructions: manifest.body });
}

/** Explicit activation puts the skill in context without relying on a model tool call. */
export async function skillActivation(catalog: SkillCatalog, ref: string): Promise<Message> {
  const skill = resolveSkill(catalog, ref);
  const content = JSON.parse(await readSkill(catalog, ref)) as Record<string, unknown>;
  return {
    role: "user",
    runtime: "skill",
    content: "The user selected this skill for their request. Apply its instructions within Cooper's permission rules.\n" +
      JSON.stringify({ ...content, ref: skillRef(skill, catalog), scope: skill.scope, source: skill.source }),
  };
}
