import path from "node:path";
import { contain, type CanonicalRoots, type Containment } from "./contain.js";
import type { ShellAnalysis } from "./shell.js";

export type ActionKind = "fs.read" | "fs.write" | "exec" | "net" | "mcp" | "skill.read" | "mcp.read";

export type FileAction = {
  kind: "fs.read" | "fs.write";
  /** Workspace-relative, forward slashes. Empty when containment is not inside. */
  path: string;
  containment: Containment;
};

export type ExecAction = {
  kind: "exec";
  command: string;
  cwd: string;
  analyzable: boolean;
  segments: readonly string[];
};

export type NetAction = { kind: "net"; url: string; host: string };
export type McpAction = { kind: "mcp"; server: string; tool: string };
export type SkillAction = { kind: "skill.read"; ref?: string; file?: string };
export type McpReadAction = { kind: "mcp.read"; server: string; uri?: string };

export type Action = FileAction | ExecAction | NetAction | McpAction | SkillAction | McpReadAction;

export type ToolAction =
  | { kind: "fs.read" | "fs.write"; path: string }
  | { kind: "exec"; command: string; cwd?: string; analysis?: ShellAnalysis }
  | { kind: "net"; url: string }
  | { kind: "mcp"; server: string; tool: string }
  | SkillAction
  | McpReadAction;

export function isReadOnlyAction(kind: ActionKind): boolean {
  return kind === "fs.read" || kind === "skill.read" || kind === "mcp.read";
}

export function fileAction(
  kind: "fs.read" | "fs.write",
  containment: Containment,
): FileAction {
  const relativePath = containment.verdict === "inside"
    ? path.relative(containment.root, containment.canonical).replaceAll("\\", "/")
    : "";
  return { kind, path: relativePath, containment };
}

export function execAction(
  command: string,
  cwd: string,
  analysis: ShellAnalysis | { analyzable: boolean; segments: readonly string[] },
): ExecAction {
  return {
    kind: "exec",
    command,
    cwd,
    analyzable: analysis.analyzable,
    segments: "segments" in analysis ? [...analysis.segments] : [],
  };
}

export function netAction(url: string): NetAction {
  return { kind: "net", url, host: new URL(url).hostname.toLowerCase() };
}

export function mcpAction(server: string, tool: string): McpAction {
  return { kind: "mcp", server, tool };
}

export async function resolveAction(input: ToolAction, roots: CanonicalRoots): Promise<Action> {
  switch (input.kind) {
    case "fs.read":
    case "fs.write":
      return fileAction(input.kind, await contain(roots, input.path));
    case "exec":
      return execAction(input.command, input.cwd ?? roots.workspace,
        input.analysis ?? { analyzable: false, segments: [] });
    case "net":
      return netAction(input.url);
    case "mcp":
      return mcpAction(input.server, input.tool);
    case "skill.read":
    case "mcp.read":
      return input;
  }
}
