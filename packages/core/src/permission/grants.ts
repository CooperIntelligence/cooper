import type { Action } from "./action.js";

/**
 * The resource a session grant covers: the exact action, never a pattern.
 * `git status --short` and `git status` are different grants.
 */
export function grantKey(action: Action): string {
  switch (action.kind) {
    case "fs.read":
    case "fs.write":
      return `${action.kind}:${action.path}`;
    case "exec":
      return `exec:${action.command}`;
    case "exec.background":
      return `exec.background:${action.command}`;
    case "job.read":
      return `job.read:${action.job ?? "*"}`;
    case "job.kill":
      return `job.kill:${action.job ?? "*"}`;
    case "net":
      return `net:${action.host}`;
    case "mcp":
      return `mcp:${action.server}__${action.tool}`;
    case "mcp.read":
      return `mcp.read:${action.server}`;
    case "skill.read":
      return `skill.read:${action.ref ?? "*"}`;
    case "git.read":
    case "git.write":
    case "git.net":
    case "git.hooks":
      return `${action.kind}:${action.operation}`;
  }
}

/**
 * Approvals for one conversation, held in memory only.
 *
 * Nothing here is written to the session file: a resumed session starts with
 * no grants, exactly like a new process. A grant can only turn `ask` into
 * `allow`; `deny`, the built-in floor and the preset ceiling still run first.
 */
export class SessionGrants {
  readonly #keys = new Set<string>();

  allows(action: Action): boolean {
    return this.#keys.has(grantKey(action));
  }

  grant(action: Action): void {
    this.#keys.add(grantKey(action));
  }

  /** Sorted keys for `/status`; empty means the next call asks again. */
  list(): readonly string[] {
    return [...this.#keys].sort();
  }

  clear(): void {
    this.#keys.clear();
  }
}
