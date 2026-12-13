import dns from "node:dns/promises";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";

/**
 * Ask the host whether one destination may be reached. The host maps this to
 * the permission engine and the current mode's resolver.
 */
export type NetworkAsk = (host: string, port: number) => Promise<boolean>;

export type NetworkProxyOptions = {
  /** Unix socket the sandbox bridge connects to. */
  socketPath: string;
  ask: NetworkAsk;
  /** Legacy workspace-wide grant: skip the question, keep the proxy boundary. */
  allowAll?: boolean;
  /** Upstream HTTP(S) proxy inherited from the host environment. */
  parentProxy?: string;
};

export type NetworkProxy = {
  readonly socketPath: string;
  /** Destinations the policy refused; surfaced in the command result. */
  readonly denied: readonly string[];
  close(): Promise<void>;
};

type Target = { host: string; port: number; secure?: boolean };
type Tunnel = { socket: net.Socket; head?: Buffer };

const MAX_PARENT_HEADER_BYTES = 16 * 1024;
const CONNECT_TIMEOUT_MS = 15_000;

export async function startNetworkProxy(options: NetworkProxyOptions): Promise<NetworkProxy> {
  const decisions = new Map<string, Promise<boolean>>();
  const denied = new Set<string>();
  const sockets = new Set<net.Socket>();
  const parent = parseParentProxy(options.parentProxy);
  const server = http.createServer();
  // One card at a time. Different destinations can ask concurrently (many
  // package managers fetch a registry and a CDN together); the surface holds
  // one pending approval, so a later ask must wait for the earlier answer.
  let askTail: Promise<void> = Promise.resolve();

  const decide = (target: Target): Promise<boolean> => {
    if (options.allowAll) return Promise.resolve(true);
    const key = authority(target);
    const existing = decisions.get(key);
    if (existing) return existing;
    let settle!: (allowed: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    decisions.set(key, pending);
    askTail = askTail.then(async () => {
      let allowed = false;
      try {
        allowed = await options.ask(target.host, target.port);
      } catch {
        allowed = false;
      }
      if (!allowed) denied.add(key);
      settle(allowed);
    });
    return pending;
  };

  const track = (socket: net.Socket): net.Socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    return socket;
  };

  server.on("connection", (socket) => {
    track(socket);
  });

  server.on("connect", (request, clientSocket, head) => {
    const socket = clientSocket as net.Socket;
    void (async () => {
      track(socket);
      const target = parseAuthority(request.url, 443);
      if (!target) {
        deny(socket, "invalid CONNECT target");
        return;
      }
      if (!options.allowAll && !parent && isPrivateHost(target.host)) {
        denied.add(authority(target));
        deny(socket, `Cooper blocks private destinations (${authority(target)}).`);
        return;
      }
      if (!(await decide(target))) {
        deny(socket, `Cooper blocked network access to ${authority(target)}.`);
        return;
      }
      let tunnel: Tunnel;
      try {
        tunnel = await openTunnel(target, options.allowAll === true, parent);
      } catch {
        failSocket(socket, 502, `Cooper could not reach ${authority(target)}.`);
        return;
      }
      track(tunnel.socket);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (tunnel.head?.length) socket.write(tunnel.head);
      if (head.length > 0) tunnel.socket.write(head);
      tunnel.socket.on("error", () => socket.destroy());
      socket.on("error", () => tunnel.socket.destroy());
      tunnel.socket.pipe(socket);
      socket.pipe(tunnel.socket);
    })().catch(() => socket.destroy());
  });

  server.on("request", (request, response) => {
    void (async () => {
      const target = requestTarget(request);
      if (!target) {
        fail(response, 400, "Cooper received a malformed proxy request.");
        return;
      }
      if (!options.allowAll && !parent && isPrivateHost(target.host)) {
        denied.add(authority(target));
        fail(response, 403, `Cooper blocks private destinations (${authority(target)}).`);
        return;
      }
      if (!(await decide(target))) {
        fail(response, 403, `Cooper blocked network access to ${authority(target)}.`);
        return;
      }
      try {
        await forward(request, response, target, options.allowAll === true, parent);
      } catch {
        fail(response, 502, `Cooper could not reach ${authority(target)}.`);
      }
    })().catch(() => response.destroy());
  });

  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    else socket.destroy();
  });

  await fs.mkdir(path.dirname(options.socketPath), { recursive: true });
  await fs.rm(options.socketPath, { force: true });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(options.socketPath, () => {
      server.off("error", onError);
      resolve();
    });
  });
  await fs.chmod(options.socketPath, 0o600);

  return {
    socketPath: options.socketPath,
    get denied(): readonly string[] {
      return [...denied];
    },
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(options.socketPath, { force: true });
    },
  };
}

function requestTarget(request: http.IncomingMessage): Target | undefined {
  const raw = request.url ?? "/";
  let url: URL;
  try {
    if (/^https?:\/\//i.test(raw)) {
      url = new URL(raw);
    } else if (typeof request.headers.host === "string" && request.headers.host.length > 0) {
      url = new URL(`http://${request.headers.host}${raw.startsWith("/") ? raw : `/${raw}`}`);
    } else {
      return undefined;
    }
  } catch {
    return undefined;
  }
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host: url.hostname.toLowerCase(), port, secure: url.protocol === "https:" };
}

async function forward(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  target: Target,
  allowAll: boolean,
  parent: URL | undefined,
): Promise<void> {
  const headers = sanitizeHeaders(request.headers);
  headers.host = target.port === 80 ? target.host : `${target.host}:${target.port}`;
  const method = request.method ?? "GET";
  const rawPath = request.url ?? "/";
  const absolute = /^https?:\/\//i.test(rawPath);
  const originPath = absolute ? (() => {
    const url = new URL(rawPath);
    return `${url.pathname}${url.search}`;
  })() : rawPath;
  const parentPath = absolute ? rawPath : `http://${target.host}${originPath}`;

  const pinned = !parent && !allowAll && net.isIP(target.host) === 0
    ? await resolvePublicAddress(target)
    : undefined;
  const upstream = parent
    ? parentRequest(parent, method, parentPath, headers)
    : directRequest(target, method, originPath, headers, pinned);

  upstream.on("response", (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
    upstreamResponse.pipe(response);
  });
  upstream.on("error", () => {
    if (!response.headersSent) fail(response, 502, `Cooper could not reach ${authority(target)}.`);
    else response.destroy();
  });
  request.pipe(upstream);
}

function directRequest(
  target: Target,
  method: string,
  path: string,
  headers: http.OutgoingHttpHeaders,
  pinned: { address: string; family: number } | undefined,
): http.ClientRequest {
  const options: https.RequestOptions = {
    hostname: target.host,
    port: target.port,
    path,
    method,
    headers,
    ...(pinned === undefined ? {} : {
      lookup: (_hostname, lookupOptions, callback) => {
        const family = pinned.family === 6 ? 6 : 4;
        if (lookupOptions.all) callback(null, [{ address: pinned.address, family }]);
        else callback(null, pinned.address, family);
      },
    }),
  };
  return target.secure === true ? https.request(options) : http.request(options);
}

function parentRequest(
  parent: URL,
  method: string,
  path: string,
  headers: http.OutgoingHttpHeaders,
): http.ClientRequest {
  const transport = parent.protocol === "https:" ? https : http;
  const auth = parent.username
    ? `Basic ${Buffer.from(`${decodeURIComponent(parent.username)}:${decodeURIComponent(parent.password)}`).toString("base64")}`
    : undefined;
  return transport.request({
    hostname: parent.hostname,
    port: parent.port || (parent.protocol === "https:" ? 443 : 80),
    path,
    method,
    headers: {
      ...headers,
      ...(auth === undefined ? {} : { "proxy-authorization": auth }),
    },
  });
}

function sanitizeHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const clean: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (key === "proxy-connection" || key === "proxy-authorization" || key === "connection") continue;
    clean[key] = value;
  }
  return clean;
}

async function openTunnel(target: Target, allowAll: boolean, parent: URL | undefined): Promise<Tunnel> {
  if (parent) return connectViaParent(target, parent);
  if (allowAll) return { socket: await connectSocket(target.host, target.port) };
  const address = await resolvePublicAddress(target);
  return { socket: await connectSocket(address.address, target.port, address.family) };
}

async function connectViaParent(target: Target, parent: URL): Promise<Tunnel> {
  const port = parent.port ? Number(parent.port) : parent.protocol === "https:" ? 443 : 80;
  const socket = await connectSocket(parent.hostname, port, undefined, parent.protocol === "https:");
  const auth = parent.username
    ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(parent.username)}:${decodeURIComponent(parent.password)}`).toString("base64")}\r\n`
    : "";
  socket.write(
    `CONNECT ${authority(target)} HTTP/1.1\r\nHost: ${authority(target)}\r\n${auth}\r\n`,
  );
  return await readParentResponse(socket);
}

function readParentResponse(socket: net.Socket): Promise<Tunnel> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("The upstream proxy timed out."));
    }, CONNECT_TIMEOUT_MS);
    const cleanup = (): void => {
      clearTimeout(timeout);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) {
        if (buffer.length > MAX_PARENT_HEADER_BYTES) {
          cleanup();
          reject(new Error("The upstream proxy sent an oversized response."));
        }
        return;
      }
      cleanup();
      const header = buffer.subarray(0, end).toString("latin1");
      const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(header)?.[1];
      if (status !== "200") {
        reject(new Error("The upstream proxy refused the tunnel."));
        return;
      }
      const rest = buffer.subarray(end + 4);
      resolve({ socket, ...(rest.length > 0 ? { head: rest } : {}) });
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error("The upstream proxy closed the connection."));
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

function connectSocket(
  host: string,
  port: number,
  family?: number,
  secure = false,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const options = { host, port, ...(family === undefined ? {} : { family }) };
    const socket = secure
      ? tls.connect({ ...options, servername: host, rejectUnauthorized: true })
      : net.connect(options);
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("Connection timed out."));
    }, CONNECT_TIMEOUT_MS);
    const ready = secure ? "secureConnect" : "connect";
    socket.once(ready, () => {
      clearTimeout(timeout);
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

async function resolvePublicAddress(target: Target): Promise<{ address: string; family: number }> {
  const family = net.isIP(target.host);
  if (family !== 0) {
    if (isPrivateAddress(target.host)) throw new Error("Private destination.");
    return { address: target.host, family };
  }
  if (isLocalhostName(target.host)) throw new Error("Local destination.");
  const addresses = await dns.lookup(target.host, { all: true, verbatim: true });
  if (addresses.length === 0) throw new Error("The destination did not resolve.");
  // Reject the whole name when any answer is private: a resolver that returns
  // one public and one private address must not become a rebinding route.
  if (addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new Error("The destination resolved to a private address.");
  }
  return addresses[0]!;
}

function isPrivateHost(host: string): boolean {
  const family = net.isIP(host);
  if (family !== 0) return isPrivateAddress(host);
  return isLocalhostName(host);
}

function isLocalhostName(host: string): boolean {
  return /^(?:.+\.)?localhost\.?$/i.test(host);
}

function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const parts = address.split(".").map(Number);
    const [a, b] = parts;
    if (a === undefined || b === undefined) return true;
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (net.isIPv6(address)) {
    const lower = address.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe8") ||
        lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped?.[1]) return isPrivateAddress(mapped[1]);
    return false;
  }
  return true;
}

function parseAuthority(value: string | undefined, fallbackPort: number): Target | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const trimmed = value.trim();
  const ipv6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
  if (ipv6) {
    const port = ipv6[2] === undefined ? fallbackPort : Number(ipv6[2]);
    if (!validPort(port)) return undefined;
    return { host: ipv6[1]!.toLowerCase(), port };
  }
  const match = /^([^:/\s]+)(?::(\d+))?$/.exec(trimmed);
  if (!match) return undefined;
  const port = match[2] === undefined ? fallbackPort : Number(match[2]);
  if (!validPort(port)) return undefined;
  return { host: match[1]!.toLowerCase(), port };
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function authority(target: Target): string {
  return target.host.includes(":") ? `[${target.host}]:${target.port}` : `${target.host}:${target.port}`;
}

function parseParentProxy(raw: string | undefined): URL | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.hostname === "") return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function deny(socket: net.Socket, message: string): void {
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const body = `${message}\n`;
  socket.end(
    "HTTP/1.1 403 Forbidden\r\n"
    + "Content-Type: text/plain; charset=utf-8\r\n"
    + `Content-Length: ${Buffer.byteLength(body)}\r\n`
    + "Connection: close\r\n"
    + "\r\n"
    + body,
  );
}

function fail(response: http.ServerResponse, status: number, message: string): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "connection": "close",
  });
  response.end(`${message}\n`);
}

function failSocket(socket: net.Socket, status: number, message: string): void {
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const body = `${message}\n`;
  socket.end(
    `HTTP/1.1 ${status} Bad Gateway\r\n`
    + "Content-Type: text/plain; charset=utf-8\r\n"
    + `Content-Length: ${Buffer.byteLength(body)}\r\n`
    + "Connection: close\r\n"
    + "\r\n"
    + body,
  );
}
