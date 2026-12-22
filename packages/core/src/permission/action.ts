import path from "node:path";
import { contain, type CanonicalRoots, type Containment } from "./contain.js";
import type { ShellAnalysis } from "./shell.js";

export type ActionKind =
  | "fs.read"
  | "fs.write"
  | "exec"
  | "exec.background"
  | "job.read"
  | "job.kill"
  | "net"
  | "mcp"
  | "skill.read"
  | "mcp.read"
  | "git.read"
  | "git.write"
  | "git.net"
  | "git.hooks";

export type FileAction = {
  kind: "fs.read" | "fs.write";
  /** Workspace-relative, forward slashes. Empty when containment is not inside. */
  path: string;
  containment: Containment;
};

export type ExecAction = {
  kind: "exec" | "exec.background";
  command: string;
  cwd: string;
  analyzable: boolean;
  segments: readonly string[];
};

/** Access to a background job the current conversation owns; `job` is the id, `*` when listing. */
export type JobAction = { kind: "job.read" | "job.kill"; job?: string };

export type NetAction = { kind: "net"; url: string; host: string };
export type McpAction = { kind: "mcp"; server: string; tool: string };
export type SkillAction = { kind: "skill.read"; ref?: string; file?: string };
export type McpReadAction = { kind: "mcp.read"; server: string; uri?: string };
export type GitAction = {
  kind: "git.read" | "git.write" | "git.net" | "git.hooks";
  /** Stable operation name used by rules and grants (status, diff, commit, ...). */
  operation: string;
  cwd?: string;
};

export type Action =
  | FileAction
  | ExecAction
  | JobAction
  | NetAction
  | McpAction
  | SkillAction
  | McpReadAction
  | GitAction;

export type ToolAction =
  | { kind: "fs.read" | "fs.write"; path: string }
  | { kind: "exec" | "exec.background"; command: string; cwd?: string; analysis?: ShellAnalysis }
  | JobAction
  | { kind: "net"; url: string }
  | { kind: "mcp"; server: string; tool: string }
  | SkillAction
  | McpReadAction
  | GitAction;

export function isReadOnlyAction(kind: ActionKind): boolean {
  return kind === "fs.read" || kind === "skill.read" || kind === "mcp.read" ||
    kind === "git.read" || kind === "job.read";
}

/** Actions that must be answered by a human, never the Auto reviewer. */
export function requiresHumanApproval(action: Action): boolean {
  return action.kind === "git.hooks";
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
    case "exec.background":
      return {
        kind: input.kind,
        command: input.command,
        cwd: input.cwd ?? roots.workspace,
        analyzable: input.analysis?.analyzable ?? false,
        segments: input.analysis && "segments" in input.analysis
          ? [...input.analysis.segments]
          : [],
      };
    case "job.read":
    case "job.kill":
      return input;
    case "net":
      return netAction(input.url);
    case "mcp":
      return mcpAction(input.server, input.tool);
    case "skill.read":
    case "mcp.read":
    case "git.read":
    case "git.write":
    case "git.net":
    case "git.hooks":
      return input;
  }
}
