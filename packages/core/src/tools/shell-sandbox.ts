import type { CommandShell } from "./shell.js";

export type ShellSandboxPlatform = "linux";

export type ShellSandboxSettings = {
  readOnly?: readonly string[];
  readWrite?: readonly string[];
  env?: Readonly<Record<string, string>>;
};

export type ShellSandboxRequest = {
  root: string;
  cwd: string;
  kind: CommandShell["kind"];
  executable: string;
  args: readonly string[];
  timeoutMs: number;
  network?: boolean;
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
