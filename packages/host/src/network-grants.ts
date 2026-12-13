import fs from "node:fs";
import path from "node:path";
import { cooperHome, type NetAction } from "@cooper/core";

type GrantFile = {
  version: 1;
  workspaces: Record<string, string[]>;
};

/**
 * User-level, workspace-scoped network rules.
 *
 * The file lives beside Cooper's configuration, not in the workspace: a
 * repository must never be able to widen its own egress. Each entry is an
 * exact host the user approved from the network card. Grants are memory-first;
 * a failed write keeps the current process working and only loses persistence.
 */
export class ProjectNetworkGrants {
  readonly #file: string;
  readonly #workspace: string;
  readonly #hosts: Set<string>;
  readonly #data: GrantFile;

  constructor(workspace: string, home: string = cooperHome()) {
    this.#file = path.join(home, "network-grants.json");
    this.#workspace = canonicalWorkspace(workspace);
    this.#data = this.#read();
    this.#hosts = new Set(this.#data.workspaces[this.#workspace] ?? []);
  }

  allows(action: NetAction): boolean {
    return this.#hosts.has(action.host);
  }

  grant(action: NetAction): void {
    if (this.#hosts.has(action.host)) return;
    this.#hosts.add(action.host);
    this.#write();
  }

  list(): readonly string[] {
    return [...this.#hosts].sort();
  }

  revoke(host: string): void {
    if (!this.#hosts.delete(host)) return;
    this.#write();
  }

  #read(): GrantFile {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.#file, "utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return empty();
      const workspaces = (parsed as { workspaces?: unknown }).workspaces;
      if (typeof workspaces !== "object" || workspaces === null || Array.isArray(workspaces)) return empty();
      const clean: Record<string, string[]> = {};
      for (const [workspace, hosts] of Object.entries(workspaces)) {
        if (!Array.isArray(hosts)) continue;
        const entries = hosts.filter((host): host is string => typeof host === "string" && host.length > 0);
        if (entries.length > 0) clean[workspace] = [...new Set(entries)].sort();
      }
      return { version: 1, workspaces: clean };
    } catch {
      return empty();
    }
  }

  #write(): void {
    try {
      const hosts = [...this.list()];
      if (hosts.length === 0) delete this.#data.workspaces[this.#workspace];
      else this.#data.workspaces[this.#workspace] = hosts;
      fs.mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
      const temp = `${this.#file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify(this.#data, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temp, this.#file);
    } catch {
      // The in-memory grant still covers this process; persistence is best effort.
    }
  }
}

function empty(): GrantFile {
  return { version: 1, workspaces: {} };
}

function canonicalWorkspace(workspace: string): string {
  try {
    return fs.realpathSync.native(workspace);
  } catch {
    return path.resolve(workspace);
  }
}
