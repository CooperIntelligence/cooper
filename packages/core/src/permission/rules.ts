import { platform } from "node:process";
import type { ActionKind } from "./action.js";

export type Effect = "allow" | "ask" | "deny";
export type RuleSource = "builtin" | "user" | "local" | "project" | "prompt";

export type Rule = {
  action: ActionKind;
  resource: string;
  effect: Effect;
  source: RuleSource;
};

function matchGlob(pattern: string, value: string, ignoreCase: boolean, star: string): boolean {
  const expression = pattern.replace(/\*\*\/|\*\*|\*|\?|[\\^$.+()[\]{}|]/g, (token) => {
    switch (token) {
      case "**/": return "(?:[^/]+/)*";
      case "**": return "[\\s\\S]*";
      case "*": return star;
      case "?": return "[^/]";
      default: return `\\${token}`;
    }
  });
  return new RegExp(`^${expression}$`, ignoreCase ? "i" : "").test(value);
}

export function globMatch(pattern: string, value: string, ignoreCase = false): boolean {
  return matchGlob(pattern, value, ignoreCase, "[^/]*");
}

export function matchResource(kind: ActionKind, pattern: string, value: string): boolean {
  if (kind === "fs.read" || kind === "fs.write") {
    const resource = pattern.includes("/") ? value : value.slice(value.lastIndexOf("/") + 1);
    return globMatch(pattern, resource, platform === "win32");
  }
  if (kind === "exec" || kind === "exec.background") {
    // A command segment can contain slashes in its arguments.
    const star = "[\\s\\S]*";
    return matchGlob(pattern, value, false, star) ||
      (pattern.endsWith(" *") && matchGlob(pattern.slice(0, -2), value, false, star));
  }
  return globMatch(pattern, value);
}
