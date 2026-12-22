import type { Rule, RuleSource } from "./rules.js";

export class RuleConfigError extends Error {
  override name = "RuleConfigError";
}

export type RuleFile = { rules: Rule[]; warnings: string[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseRuleFile(text: string, source: RuleSource): RuleFile {
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    throw new RuleConfigError("$: Invalid JSON");
  }

  if (!isObject(config)) {
    throw new RuleConfigError("$: Expected an object");
  }
  for (const key of Object.keys(config)) {
    if (key !== "permissions") {
      throw new RuleConfigError(`$.${key}: Unknown key`);
    }
  }

  return parseRuleList(Object.hasOwn(config, "permissions") ? config.permissions : [], source);
}

export function parseRuleList(value: unknown, source: RuleSource): RuleFile {
  if (!Array.isArray(value)) {
    throw new RuleConfigError("$.permissions: Expected an array");
  }

  const rules: Rule[] = [];
  const warnings: string[] = [];
  for (const [index, entry] of value.entries()) {
    const path = `$.permissions[${index}]`;
    if (!isObject(entry)) {
      throw new RuleConfigError(`${path}: Expected an object`);
    }
    for (const key of Object.keys(entry)) {
      if (key !== "action" && key !== "resource" && key !== "effect") {
        throw new RuleConfigError(`${path}.${key}: Unknown key`);
      }
    }

    const { action, resource, effect } = entry;
    if (action !== "fs.read" && action !== "fs.write" && action !== "exec" &&
      action !== "exec.background" && action !== "job.read" && action !== "job.kill" &&
      action !== "net" && action !== "mcp" && action !== "skill.read" && action !== "mcp.read") {
      throw new RuleConfigError(`${path}.action: Expected a known action kind`);
    }
    if (typeof resource !== "string" || resource.length === 0) {
      throw new RuleConfigError(`${path}.resource: Expected a non-empty string`);
    }
    if (effect !== "allow" && effect !== "ask" && effect !== "deny") {
      throw new RuleConfigError(`${path}.effect: Expected allow, ask, or deny`);
    }

    if ((source === "local" || source === "project") && effect === "allow") {
      warnings.push(
        `${path}.effect: Ignored allow because ${source} rules may only ask or deny; ` +
          "put allow rules in the user-level configuration",
      );
      continue;
    }
    rules.push({ action, resource, effect, source });
  }

  return { rules, warnings };
}

export function mergeRuleFiles(...files: RuleFile[]): Rule[] {
  return files.flatMap(({ rules }) => rules);
}
