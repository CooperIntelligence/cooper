import type { ModeName } from "./permission/mode.js";
import type { ShellSandboxPlatform } from "./tools/shell-sandbox.js";

/**
 * Legacy carrier for the permission mode.
 *
 * The enforcement engine lives in `permission/`; this type keeps the mode name
 * plus the host facts (interactive, sandbox platform) that system-prompt and the
 * runtime notice still need. T7 replaces it with a plain `ModeName` option.
 */

export type ToolCapability = "read" | "write" | "execute" | "network";

export type PermissionPreset = ModeName;

export type PermissionDecision = "allow" | "prompt" | "deny" | "review-shell" | "check-edit";

export type ApprovalOutcome = "allow" | "allow-session" | "deny";

export type PermissionPolicyOptions = {
  preset: PermissionPreset;
  /** True only when the surface has a human who can answer an approval. */
  interactive: boolean;
  /** Ask and Auto require a sandbox on this platform. */
  sandboxPlatform?: ShellSandboxPlatform;
};

/**
 * A tool with no declared capabilities is treated as dangerous. New tools are
 * forced by the type system to declare at least one capability; this fallback
 * covers tools from external sources (future MCP servers) that omit metadata.
 */
export function needsApproval(
  capabilities: readonly ToolCapability[] | undefined,
): boolean {
  if (capabilities === undefined || capabilities.length === 0) return true;
  return capabilities.some((capability) => capability !== "read");
}

/** Outbound parameters need individual review in Ask mode. */
export function supportsProcessGrant(capabilities: readonly ToolCapability[] | undefined): boolean {
  return !capabilities?.includes("network");
}

export class PermissionPolicy {
  private currentPreset: PermissionPreset;
  readonly interactive: boolean;
  readonly sandboxPlatform: ShellSandboxPlatform | undefined;

  /** Tools the user allowed for the rest of this process (never persisted). */
  private readonly sessionAllowed = new Set<string>();

  constructor(options: PermissionPolicyOptions) {
    this.currentPreset = options.preset;
    this.interactive = options.interactive;
    this.sandboxPlatform = options.sandboxPlatform;
  }

  get preset(): PermissionPreset {
    return this.currentPreset;
  }

  /**
   * Switches the mode for the rest of this process. Callers must only do this
   * while the agent is idle; session grants are intentionally preserved.
   */
  setPreset(next: PermissionPreset): void {
    this.currentPreset = next;
  }

  decide(tool: {
    name: string;
    capabilities?: readonly ToolCapability[];
  }): PermissionDecision {
    // Read-only tools never need permission in any preset.
    if (!needsApproval(tool.capabilities)) return "allow";

    // Plan is read-only. Check it before session grants so switching presets
    // can never turn a previous "always allow" into a mutation.
    if (this.preset === "plan") return "deny";

    if (this.preset === "auto") {
      if (!this.sandboxPlatform) return "allow";
      if (tool.name === "shell") return "review-shell";
      if (tool.name === "write" || tool.name === "edit") return "check-edit";
      return this.interactive ? "prompt" : "deny";
    }

    if (!this.interactive) return "deny";
    if (supportsProcessGrant(tool.capabilities) && this.sessionAllowed.has(tool.name)) return "allow";

    return "prompt";
  }

  /** Remember an "always allow this tool" decision for this process only. */
  grantSession(toolName: string): void {
    this.sessionAllowed.add(toolName);
  }

  revokeSession(toolName: string): void {
    this.sessionAllowed.delete(toolName);
  }

  isSessionAllowed(toolName: string): boolean {
    return this.sessionAllowed.has(toolName);
  }
}
