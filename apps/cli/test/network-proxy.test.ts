import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { netAction } from "@cooper/core";
import { ProjectNetworkGrants, startNetworkProxy } from "@cooper/host";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    await cleanup?.();
  }
});

async function tempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function exchange(socketPath: string, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: socketPath });
    const chunks: Buffer[] = [];
    socket.on("connect", () => socket.write(request));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
  });
}

describe.skipIf(process.platform === "win32")("network proxy", () => {
  it("tunnels an allowed CONNECT and forwards the response", async () => {
    const upstream = http.createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(`upstream:${request.url}`);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (address === null || typeof address === "string") throw new Error("No upstream port.");
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));

    const directory = await tempDir("cooper-proxy-");
    const socketPath = path.join(directory, "proxy.sock");
    const proxy = await startNetworkProxy({
      socketPath,
      allowAll: true,
      ask: async () => false,
    });
    cleanups.push(() => proxy.close());

    const response = await exchange(
      socketPath,
      `CONNECT 127.0.0.1:${address.port} HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\n\r\n`
        + `GET /hello HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
    );
    expect(response).toContain("HTTP/1.1 200 Connection Established");
    expect(response).toContain("upstream:/hello");
    expect(proxy.denied).toEqual([]);
  });

  it("refuses an undecided destination and records it", async () => {
    const directory = await tempDir("cooper-proxy-");
    const socketPath = path.join(directory, "proxy.sock");
    const asked: string[] = [];
    const proxy = await startNetworkProxy({
      socketPath,
      ask: async (host, port) => {
        asked.push(`${host}:${port}`);
        return false;
      },
    });
    cleanups.push(() => proxy.close());

    const response = await exchange(
      socketPath,
      "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n",
    );
    expect(response).toContain("403 Forbidden");
    expect(response).toContain("Cooper blocked network access to example.com:443");
    expect(asked).toEqual(["example.com:443"]);
    expect(proxy.denied).toEqual(["example.com:443"]);
  });

  it("writes a 0600 socket", async () => {
    const directory = await tempDir("cooper-proxy-");
    const socketPath = path.join(directory, "proxy.sock");
    const proxy = await startNetworkProxy({ socketPath, ask: async () => false });
    cleanups.push(() => proxy.close());
    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
  });
});

describe("ProjectNetworkGrants", () => {
  it("persists approved hosts per workspace and reloads them", async () => {
    const home = await tempDir("cooper-grants-home-");
    const workspace = await tempDir("cooper-grants-workspace-");
    const action = netAction("https://registry.npmjs.org/is-number");

    const grants = new ProjectNetworkGrants(workspace, home);
    expect(grants.allows(action)).toBe(false);
    grants.grant(action);
    expect(grants.allows(action)).toBe(true);

    const file = JSON.parse(await readFile(path.join(home, "network-grants.json"), "utf8")) as {
      version: number;
      workspaces: Record<string, string[]>;
    };
    expect(file.version).toBe(1);
    expect(file.workspaces[workspace]).toEqual(["registry.npmjs.org"]);

    const reloaded = new ProjectNetworkGrants(workspace, home);
    expect(reloaded.allows(action)).toBe(true);
    reloaded.revoke("registry.npmjs.org");
    expect(reloaded.allows(action)).toBe(false);
    expect(new ProjectNetworkGrants(workspace, home).allows(action)).toBe(false);
  });

  it("keeps workspaces separate", async () => {
    const home = await tempDir("cooper-grants-home-");
    const first = await tempDir("cooper-grants-a-");
    const second = await tempDir("cooper-grants-b-");
    const action = netAction("https://pypi.org/simple/");
    new ProjectNetworkGrants(first, home).grant(action);
    expect(new ProjectNetworkGrants(first, home).allows(action)).toBe(true);
    expect(new ProjectNetworkGrants(second, home).allows(action)).toBe(false);
  });

  it("preserves other workspaces when a grant is added", async () => {
    const home = await tempDir("cooper-grants-home-");
    const first = await tempDir("cooper-grants-a-");
    const second = await tempDir("cooper-grants-b-");
    new ProjectNetworkGrants(second, home).grant(netAction("https://pypi.org/simple/"));
    new ProjectNetworkGrants(first, home).grant(netAction("https://registry.npmjs.org/x"));

    const file = JSON.parse(await readFile(path.join(home, "network-grants.json"), "utf8")) as {
      workspaces: Record<string, string[]>;
    };
    expect(file.workspaces[second]).toEqual(["pypi.org"]);
    expect(file.workspaces[first]).toEqual(["registry.npmjs.org"]);
  });
});
