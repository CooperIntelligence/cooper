import type { CommandShell } from "./shell.js";

export type ShellSandboxPlatform = "linux";

export type ShellSandboxSettings = {
  readOnly?: readonly string[];
  readWrite?: readonly string[];
  env?: Readonly<Record<string, string>>;
  /** Pass host GPU device nodes (and driver libraries) into the sandbox. */
  gpu?: boolean;
};

/**
 * One outbound destination a sandboxed command wants to reach.
 *
 * The host sees the real CONNECT target, so the approval names a host and
 * port rather than a predicted command shape.
 */
export type NetworkAccessRequest = {
  host: string;
  port: number;
  /** The command that asked for the connection, shown in the approval. */
  command: string;
};

export type NetworkAccessDecision = "allow" | "allow-session" | "deny";

export type ShellSandboxRequest = {
  root: string;
  cwd: string;
  kind: CommandShell["kind"];
  executable: string;
  args: readonly string[];
  timeoutMs: number;
  /** Legacy all-or-nothing grant; used only when no approver is supplied. */
  network?: boolean;
  /**
   * Per-destination egress approver. When present, the sandbox has no direct
   * network namespace and routes every connection through a host proxy that
   * calls this function before dialing.
   */
  networkApprove?: (request: NetworkAccessRequest) => Promise<NetworkAccessDecision> | NetworkAccessDecision;
  /** Human-readable command used in network approvals. */
  networkCommand?: string;
  /** Device nodes to bind into the sandbox, for GPU tasks. */
  devices?: readonly string[];
  settings?: ShellSandboxSettings;
};

export type ShellSandboxResult =
  | { kind: "exited"; code: number; stdout: string; stderr: string }
  | { kind: "timed-out"; stdout: string; stderr: string }
  | { kind: "cancelled" };

export type ShellSandboxSupport = {
  isSupported: boolean;
  reason?: string | null;
  availableMethods: string[];
  bubblewrapNetwork?: {
    proxyEnforcement: "supported" | "unsupported";
    warnings: string[];
  };
};

export type ShellSandbox = ((
  request: ShellSandboxRequest,
  signal?: AbortSignal,
) => Promise<ShellSandboxResult>) & {
  /** Host capability probe used by `/status`; execution remains lazy. */
  probe?: () => Promise<ShellSandboxSupport>;
};
