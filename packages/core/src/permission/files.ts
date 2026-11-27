import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { mergeRuleFiles, parseRuleFile, parseRuleList, RuleConfigError, type RuleFile } from "./config.js";
import type { Rule } from "./rules.js";

export type LoadedPermissionRules = { rules: Rule[]; warnings: string[] };
export type PermissionRuleSource = { file: string; value: unknown };

function parseWithPath(file: string, parse: () => RuleFile): RuleFile {
  try {
    const { rules, warnings } = parse();
    return { rules, warnings: warnings.map((warning) => `${file}: ${warning}`) };
  } catch (error) {
    if (error instanceof RuleConfigError) {
      throw new RuleConfigError(`${file}: ${error.message}`);
    }
    throw error;
  }
}

async function readRuleFile(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

export async function loadPermissionRules({ workspace, user }: {
  workspace: string;
  user?: PermissionRuleSource;
}): Promise<LoadedPermissionRules> {
  const layers: RuleFile[] = [];
  if (user) {
    layers.push(parseWithPath(resolve(user.file), () => parseRuleList(user.value, "user")));
  }

  const workspaceLayers = [
    { name: "permissions.local.json", source: "local" },
    { name: "permissions.json", source: "project" },
  ] as const;
  for (const { name, source } of workspaceLayers) {
    const file = resolve(workspace, ".cooper", name);
    const text = await readRuleFile(file);
    if (text !== undefined) {
      layers.push(parseWithPath(file, () => parseRuleFile(text, source)));
    }
  }

  return { rules: mergeRuleFiles(...layers), warnings: layers.flatMap(({ warnings }) => warnings) };
}
