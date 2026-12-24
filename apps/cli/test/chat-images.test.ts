import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { imageAttachmentDataUrl, storeImageAttachment } from "@cooper/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProvider, loadConfig } from "@cooper/host";

function sse(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function chunk(delta: unknown, finishReason: string | null = null): Record<string, unknown> {
  return {
    id: "chatcmpl-img",
    object: "chat.completion.chunk",
    created: 0,
    model: "vision-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function png(width: number, height: number): Buffer {
  const chunkPng = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return Buffer.concat([length, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunkPng("IHDR", ihdr),
    chunkPng("IDAT", Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01])),
    chunkPng("IEND", Buffer.alloc(0)),
  ]);
}

describe("createProvider Chat image wiring", () => {
  const servers: Server[] = [];
  const dirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
  });

  async function fixture(imageInput?: boolean) {
    const bodies: { messages: Record<string, unknown>[] }[] = [];
    const server = createServer(async (request, response) => {
      let raw = "";
      for await (const part of request.setEncoding("utf8")) raw += part;
      bodies.push(JSON.parse(raw));
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(sse(chunk({ content: "saw the image" })));
      response.write(sse(chunk({}, "stop")));
      response.write("data: [DONE]\n\n");
      response.end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP port");

    const homeRoot = await fs.mkdtemp(path.join(os.tmpdir(), "cooper-chat-home-"));
    dirs.push(homeRoot);
    vi.spyOn(os, "homedir").mockReturnValue(homeRoot);
    const configHome = path.join(homeRoot, ".cooper");
    await fs.mkdir(configHome, { recursive: true });
    await fs.writeFile(path.join(configHome, "config.json"), JSON.stringify({
      protocol: "openai-chat",
      model: "vision-model",
      apiKey: "test-key",
      baseURL: `http://127.0.0.1:${address.port}/v1`,
      ...(imageInput === undefined ? {} : { imageInput }),
    }));
    return { bodies, config: loadConfig({ home: configHome }) };
  }

  it("sends tool images via a follow-up user message when route declares imageInput: true", async () => {
    const { bodies, config } = await fixture(true);
    expect(config.modelSelection?.imageInput).toBe(true);
    const ref = storeImageAttachment(png(40, 20));
    const messages = [
      { role: "user" as const, content: "look" },
      {
        role: "assistant" as const,
        content: "",
        toolCalls: [{ id: "call_1", name: "view_image", arguments: '{"path":"shot.png"}' }],
      },
      {
        role: "tool" as const,
        toolCallId: "call_1",
        content: "Viewed shot.png.",
        images: [{ type: "image" as const, ref, name: "shot.png" }],
      },
    ];

    const provider = createProvider(config);
    for await (const _event of provider.stream({ model: config.model, messages, tools: [] })) {
      // Drain the response; assertions inspect the captured HTTP request body.
    }

    expect(bodies).toHaveLength(1);
    const wire = bodies[0]!.messages;
    expect(wire.map((entry) => entry.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(wire[2]).toEqual({ role: "tool", tool_call_id: "call_1", content: "Viewed shot.png." });
    const followUp = wire[3]!;
    expect(Array.isArray(followUp.content)).toBe(true);
    const parts = followUp.content as { type: string; text?: string; image_url?: { url: string } }[];
    expect(parts[0]?.text).toContain("call_1");
    expect(parts[0]?.text).toContain("shot.png");
    expect(parts[1]?.image_url?.url).toBe(imageAttachmentDataUrl(ref));
  });

  it("keeps the placeholder when route imageInput is omitted", async () => {
    const { bodies, config } = await fixture();
    const ref = storeImageAttachment(png(20, 10));
    const messages = [
      { role: "user" as const, content: "look" },
      {
        role: "assistant" as const,
        content: "",
        toolCalls: [{ id: "call_1", name: "view_image", arguments: "{}" }],
      },
      {
        role: "tool" as const,
        toolCallId: "call_1",
        content: "Viewed.",
        images: [{ type: "image" as const, ref, name: "shot.png" }],
      },
    ];

    const provider = createProvider(config);
    for await (const _event of provider.stream({ model: config.model, messages, tools: [] })) {
      // Drain the response.
    }

    const wire = bodies[0]!.messages;
    expect(wire.map((entry) => entry.role)).toEqual(["user", "assistant", "tool"]);
    expect(wire[2]?.content).toContain("not sent");
  });
});
