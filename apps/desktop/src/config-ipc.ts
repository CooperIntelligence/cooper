import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { userConfigFile } from "@cooper/host";
import type { ConfigOpenRequest } from "./ipc.js";
import type { TrustedHandle } from "./ipc-guard.js";

export type ConfigShell = {
  openPath(targetPath: string): Promise<string>;
  showItemInFolder(fullPath: string): void;
};

/**
 * Validates a closed-enum config open request. Rejects strings, unknown enums,
 * extra keys (such as renderer-supplied paths), and unsupported combinations.
 */
export function parseConfigOpenRequest(value: unknown): ConfigOpenRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid configuration target.");
  }
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes("target") || !keys.includes("action")) {
    throw new Error("Invalid configuration target.");
  }
  const { target, action } = value as Record<string, unknown>;
  const valid =
    (target === "config-file" && (action === "open" || action === "reveal")) ||
    (target === "config-dir" && action === "open");
  if (!valid) throw new Error("Invalid configuration target.");
  return { target, action } as ConfigOpenRequest;
}

async function openDirectory(shellApi: ConfigShell, directory: string): Promise<void> {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const failure = await shellApi.openPath(directory);
  if (failure) throw new Error("Could not open the Cooper configuration directory.");
}

/**
 * Resolves paths exclusively in the host process from userConfigFile()/dirname.
 * Never writes config.json: when the file does not exist yet, opening the file
 * target falls back to opening its parent directory so a default editor can
 * create it (or the user saves from the form).
 */
export async function openConfigTarget(
  value: unknown,
  shellApi: ConfigShell,
  home?: string,
): Promise<void> {
  const request = parseConfigOpenRequest(value);
  const file = userConfigFile(home);
  const directory = path.dirname(file);

  if (request.target === "config-dir") {
    await openDirectory(shellApi, directory);
    return;
  }
  if (request.action === "reveal") {
    if (existsSync(file)) {
      shellApi.showItemInFolder(file);
      return;
    }
    await openDirectory(shellApi, directory);
    return;
  }
  if (!existsSync(file)) {
    await openDirectory(shellApi, directory);
    return;
  }
  const failure = await shellApi.openPath(file);
  if (failure) throw new Error("Could not open config.json with the default editor.");
}

export function registerConfigOpenIpc(
  handle: TrustedHandle,
  shellApi: ConfigShell,
  home?: string,
): void {
  handle("cooper:config-open", (request) => openConfigTarget(request, shellApi, home));
}
