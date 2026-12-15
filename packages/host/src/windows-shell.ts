import { statSync } from "node:fs";
import path from "node:path";
import type { CommandShell } from "@cooper/core";

export function windowsAgentShell(appDirectory: string): CommandShell | undefined {
  if (process.platform !== "win32") return undefined;
  const executable = path.resolve(appDirectory, "powershell", "pwsh.exe");
  try {
    if (statSync(executable).isFile()) return { kind: "pwsh", executable };
  } catch {
    // Source and npm builds can use the host shell without a bundled runtime.
  }
  return undefined;
}
