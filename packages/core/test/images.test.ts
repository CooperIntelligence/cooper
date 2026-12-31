import { createHash } from "node:crypto";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  attachmentDir,
  imageAttachmentDataUrl,
  imagePlaceholder,
  normalizeImage,
  readImageAttachment,
  storeImageAttachment,
} from "../src/attachments.js";
import { runAgent } from "../src/agent.js";
import { estimateImageTokens, estimateMessageTokens, estimateTextTokens, estimateToolSpecTokens } from "../src/context/estimator.js";
import { pruneToolOutputs } from "../src/context/prune.js";
import { summarizeMessages } from "../src/context/summarize.js";
import { OpenAICompatibleProvider, toOpenAIMessages } from "../src/provider/openai-compatible.js";
import { OpenAIResponsesProvider, toInputItems } from "../src/provider/openai-responses.js";
import { AnthropicProvider, toAnthropicMessages } from "../src/provider/anthropic.js";
import type { Provider, ProviderEvent } from "../src/provider/types.js";
import { SessionWriter, loadSession } from "../src/session.js";
import { viewImageTool } from "../src/tools/image.js";
import type { ImageBlock, Message } from "../src/types.js";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// ---- minimal fixture builders -------------------------------------------------

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
}

function png(width: number, height: number, options: { text?: string } = {}): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const parts = [signature, pngChunk("IHDR", ihdr)];
  if (options.text !== undefined) {
    parts.push(pngChunk("tEXt", Buffer.from(`Comment\u0000${options.text}`, "latin1")));
  }
  parts.push(pngChunk("IDAT", Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01])));
  parts.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function jpeg(width: number, height: number, orientation?: number): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])];
  const app0 = Buffer.from([0x4a, 0x46, 0x49, 0x46, 0x00]);
  const app0Length = Buffer.alloc(2);
  app0Length.writeUInt16BE(app0.length + 2);
  parts.push(Buffer.from([0xff, 0xe0]), app0Length, app0);
  if (orientation !== undefined) {
    const tiff = Buffer.alloc(26);
    tiff.write("II", 0, "latin1");
    tiff.writeUInt16LE(42, 2);
    tiff.writeUInt32LE(8, 4);
    tiff.writeUInt16LE(1, 8);
    tiff.writeUInt16LE(0x0112, 10);
    tiff.writeUInt16LE(3, 12);
    tiff.writeUInt32LE(1, 14);
    tiff.writeUInt16LE(orientation, 18);
    const payload = Buffer.concat([Buffer.from("Exif\u0000\u0000", "latin1"), tiff]);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(payload.length + 2);
    parts.push(Buffer.from([0xff, 0xe1]), length, payload);
  }
  const sof = Buffer.alloc(8);
  sof[0] = 8;
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  sof[5] = 1;
  const sofLength = Buffer.alloc(2);
  sofLength.writeUInt16BE(sof.length + 2);
  parts.push(Buffer.from([0xff, 0xc0]), sofLength, sof);
  parts.push(Buffer.from([0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]));
  return Buffer.concat(parts);
}

function gif(width: number, height: number, comment?: string): Buffer {
  const header = Buffer.from("GIF89a", "latin1");
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  const parts = [header, lsd];
  if (comment !== undefined) {
    parts.push(Buffer.from([0x21, 0xfe, comment.length]), Buffer.from(comment, "latin1"), Buffer.from([0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

function webp(width: number, height: number, options: { exif?: boolean } = {}): Buffer {
  const chunks: Buffer[] = [];
  const pushChunk = (fourcc: string, payload: Buffer) => {
    const head = Buffer.alloc(8);
    head.write(fourcc, 0, "latin1");
    head.writeUInt32LE(payload.length, 4);
    chunks.push(head, payload);
    if ((payload.length & 1) !== 0) chunks.push(Buffer.from([0]));
  };
  const vp8x = Buffer.alloc(10);
  vp8x[0] = options.exif === true ? 0x08 : 0;
  vp8x.writeUIntLE(width - 1, 4, 3);
  vp8x.writeUIntLE(height - 1, 7, 3);
  pushChunk("VP8X", vp8x);
  if (options.exif === true) pushChunk("EXIF", Buffer.alloc(16));
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), ...chunks]);
  const header = Buffer.alloc(8);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function storedRef(bytes: Buffer, home: string): ImageBlock {
  return { type: "image", ref: storeImageAttachment(bytes, { home }), name: "shot.png" };
}

// ---- attachment store ---------------------------------------------------------

describe("image attachments", () => {
  it("reads format and dimensions from headers without decoding pixels", () => {
    expect(normalizeImage(png(1280, 720))).toMatchObject({ mediaType: "image/png", width: 1280, height: 720 });
    expect(normalizeImage(jpeg(640, 480))).toMatchObject({ mediaType: "image/jpeg", width: 640, height: 480 });
    expect(normalizeImage(gif(320, 200))).toMatchObject({ mediaType: "image/gif", width: 320, height: 200 });
    expect(normalizeImage(webp(800, 600))).toMatchObject({ mediaType: "image/webp", width: 800, height: 600 });
  });

  it("strips container metadata while preserving image chunks", () => {
    const pngBytes = normalizeImage(png(10, 10, { text: "secret" })).bytes;
    expect(pngBytes.includes(Buffer.from("tEXt", "latin1"))).toBe(false);
    expect(pngBytes.includes(Buffer.from("secret", "latin1"))).toBe(false);
    expect(pngBytes.includes(Buffer.from("IHDR", "latin1"))).toBe(true);

    const jpegBytes = normalizeImage(jpeg(10, 10)).bytes;
    expect(jpegBytes.includes(Buffer.from("Exif", "latin1"))).toBe(false);
    expect(jpegBytes.includes(Buffer.from("JFIF", "latin1"))).toBe(true);

    const gifBytes = normalizeImage(gif(10, 10, "hidden")).bytes;
    expect(gifBytes.includes(Buffer.from("hidden", "latin1"))).toBe(false);

    const webpBytes = normalizeImage(webp(10, 10, { exif: true })).bytes;
    expect(webpBytes.includes(Buffer.from("EXIF", "latin1"))).toBe(false);
    expect(webpBytes[20]! & 0x0c).toBe(0);
  });

  it("rejects unsupported data, oversized images and rotated EXIF orientations", () => {
    expect(() => normalizeImage(Buffer.from("not an image"))).toThrow(/Unsupported image format/);
    expect(() => normalizeImage(png(9000, 10))).toThrow(/too large/);
    expect(() => normalizeImage(jpeg(10, 10, 6))).toThrow(/EXIF orientation/);
    expect(normalizeImage(jpeg(10, 10, 1)).width).toBe(10);
  });

  it("deduplicates masters and verifies them on read", () => {
    const home = tempDir("cooper-attach-");
    const first = storeImageAttachment(png(20, 20), { home });
    const second = storeImageAttachment(png(20, 20), { home });
    expect(second).toEqual(first);
    expect(fs.readdirSync(attachmentDir(home))).toHaveLength(1);
    expect(readImageAttachment(first, { home }).length).toBe(first.bytes);
    const dataUrl = imageAttachmentDataUrl(first, { home });
    expect(dataUrl.startsWith("data:image/png;base64,")).toBe(true);

    const file = path.join(attachmentDir(home), first.id);
    fs.writeFileSync(file, Buffer.from("tampered"));
    expect(() => readImageAttachment(first, { home })).toThrow(/integrity check/);

    fs.rmSync(file);
    expect(() => readImageAttachment(first, { home })).toThrow(/missing/);
  });
});

// ---- view_image tool ----------------------------------------------------------

describe("view_image tool", () => {
  it("returns an image block for an image-capable route and stores the master", async () => {
    const root = tempDir("cooper-view-root-");
    const home = tempDir("cooper-view-home-");
    fs.writeFileSync(path.join(root, "shot.png"), png(640, 480, { text: "secret" }));
    const result = await viewImageTool.execute({ path: "shot.png" }, { root, imageInput: true, attachmentHome: home });
    expect(result.isError).toBeUndefined();
    expect(result.images).toHaveLength(1);
    expect(result.images?.[0]?.ref).toMatchObject({ mediaType: "image/png", width: 640, height: 480 });
    expect(result.images?.[0]?.name).toBe("shot.png");
    expect(result.content).not.toMatch(/base64/);
    expect(result.content).toContain("640×480");
    const master = fs.readFileSync(path.join(attachmentDir(home), result.images![0]!.ref.id));
    expect(master.includes(Buffer.from("secret", "latin1"))).toBe(false);
  });

  it("returns a deterministic text notice on a text-only route", async () => {
    const root = tempDir("cooper-view-root-");
    const home = tempDir("cooper-view-home-");
    fs.writeFileSync(path.join(root, "shot.png"), png(10, 10));
    const result = await viewImageTool.execute({ path: "shot.png" }, { root, imageInput: false, attachmentHome: home });
    expect(result.images).toBeUndefined();
    expect(result.content).toContain("does not accept image input");
    expect(fs.existsSync(attachmentDir(home))).toBe(false);
  });

  it("rejects paths outside the workspace and non-image files", async () => {
    const root = tempDir("cooper-view-root-");
    const home = tempDir("cooper-view-home-");
    fs.writeFileSync(path.join(root, "notes.txt"), "plain text");
    const outside = path.join(tempDir("cooper-view-out-"), "outside.png");
    fs.writeFileSync(outside, png(10, 10));
    await expect(viewImageTool.execute({ path: outside }, { root, imageInput: true, attachmentHome: home }))
      .rejects.toThrow(/outside the workspace/);
    await expect(viewImageTool.execute({ path: "notes.txt" }, { root, imageInput: true, attachmentHome: home }))
      .rejects.toThrow(/Unsupported image format/);
  });

  it("passes the declared read action through the permission vocabulary", () => {
    expect(viewImageTool.actionOf?.({ path: "docs/a.png" })).toEqual({ kind: "fs.read", path: "docs/a.png" });
    expect(viewImageTool.capabilities).toEqual(["read"]);
  });
});

// ---- agent, providers, estimator, compaction ---------------------------------

describe("tool result image path", () => {
  it("records images on the tool message and emits them in the tool-end result", async () => {
    const root = tempDir("cooper-agent-root-");
    const home = tempDir("cooper-agent-home-");
    fs.writeFileSync(path.join(root, "shot.png"), png(64, 32));
    let call = 0;
    const provider: Provider = {
      async *stream(): AsyncIterable<ProviderEvent> {
        call += 1;
        if (call === 1) {
          yield {
            type: "done",
            finishReason: "tool_calls",
            message: {
              content: "",
              toolCalls: [{ id: "c1", name: "view_image", arguments: JSON.stringify({ path: "shot.png" }) }],
            },
          };
          return;
        }
        yield { type: "done", finishReason: "stop", message: { content: "seen", toolCalls: [] } };
      },
    };
    const messages: Message[] = [{ role: "user", content: "look" }];
    const events = [];
    for await (const event of runAgent({
      provider,
      model: "vision",
      tools: [viewImageTool],
      messages,
      context: { root, imageInput: true, attachmentHome: home },
      mode: "plan",
      contextBudget: false,
    })) {
      events.push(event);
    }
    const toolMessage = messages.find((message) => message.role === "tool");
    expect(toolMessage?.role === "tool" ? toolMessage.images : undefined).toHaveLength(1);
    const end = events.find((event) => event.type === "tool-end");
    expect(end?.type === "tool-end" ? end.result.images : undefined).toHaveLength(1);
  });

  it("maps tool images natively for Anthropic and Responses, and to a placeholder for Chat", () => {
    const home = tempDir("cooper-map-home-");
    const image = storedRef(png(32, 16), home);
    const message: Message = { role: "tool", toolCallId: "c1", content: "Viewed.", images: [image] };

    const anthropic = toAnthropicMessages([message], undefined, [], { home });
    const toolResult = anthropic.messages[0]?.content;
    expect(Array.isArray(toolResult) && toolResult[0]?.type === "tool_result").toBe(true);
    const blocks = (toolResult as { type: "tool_result"; content: unknown[] }[])[0]!.content;
    expect(blocks).toEqual([
      { type: "text", text: "Viewed." },
      expect.objectContaining({
        type: "image",
        source: expect.objectContaining({ type: "base64", media_type: "image/png" }),
      }),
    ]);

    const responses = toInputItems(
      message,
      { protocol: "openai-responses", endpoint: "e", model: "m" },
      "p",
      { includeImages: true, attachmentHome: home },
    );
    expect(responses[0]).toMatchObject({ type: "function_call_output", call_id: "c1" });
    const output = (responses[0] as { output: unknown[] }).output;
    expect(output[0]).toEqual({ type: "input_text", text: "Viewed." });
    expect(output[1]).toMatchObject({ type: "input_image" });
    expect((output[1] as { image_url: string }).image_url.startsWith("data:image/png;base64,")).toBe(true);

    const chat = toOpenAIMessages([message]);
    const chatContent = (chat[0] as { content: string }).content;
    expect(chatContent).toContain("Viewed.");
    expect(chatContent).toContain("[image: shot.png image/png 32×16]");
    expect(chatContent).toContain("not sent");
    expect(chatContent).not.toContain("base64");
  });

  it("estimates image tokens from dimensions and stubs images when pruning", () => {
    const home = tempDir("cooper-estimate-home-");
    const image = storedRef(png(1000, 1000), home);
    const message: Message = { role: "tool", toolCallId: "c1", content: "short", images: [image] };
    const withoutImages: Message = { role: "tool", toolCallId: "c1", content: "short" };
    expect(estimateMessageTokens(message)).toBe(
      estimateMessageTokens(withoutImages) + estimateImageTokens(image),
    );
    expect(estimateImageTokens(image)).toBe(Math.ceil((1000 * 1000) / 750));

    const messages: Message[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "view_image", arguments: "{}" }] },
      message,
    ];
    const stats = pruneToolOutputs(messages, { keepRecent: 0 });
    expect(stats.pruned).toBe(1);
    const stubbed = messages[2];
    expect(stubbed?.role === "tool" ? stubbed.images : "missing").toBeUndefined();
    expect(stubbed?.content).toContain("1 image (omitted)");
  });

  it("summarizes images as placeholders without image bytes", async () => {
    const home = tempDir("cooper-summary-home-");
    const image = storedRef(png(40, 20), home);
    let transcript = "";
    const provider: Provider = {
      async *stream(request): AsyncIterable<ProviderEvent> {
        transcript = request.messages.at(-1)?.content ?? "";
        yield { type: "done", finishReason: "stop", message: { content: "summary", toolCalls: [] } };
      },
    };
    const messages: Message[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "view_image", arguments: "{}" }] },
      { role: "tool", toolCallId: "c1", content: "Viewed.", images: [image] },
    ];
    await summarizeMessages({ provider, model: "m", messages });
    expect(transcript).toContain("[image: shot.png image/png 40×20]");
    expect(transcript).not.toContain("base64");
  });
});

// ---- session format -----------------------------------------------------------

describe("session image persistence", () => {
  it("round-trips tool images in a version 3 session", () => {
    const home = tempDir("cooper-session-home-");
    const ref = storeImageAttachment(png(24, 12), { home });
    const writer = SessionWriter.create({ cwd: home, home, model: "m", version: 3 });
    const message: Message = {
      role: "tool",
      toolCallId: "c1",
      content: "Viewed.",
      images: [{ type: "image", ref, name: "shot.png" }],
    };
    expect(writer.appendMessage({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", name: "view_image", arguments: "{}" }],
    })).toBeNull();
    expect(writer.appendMessage(message)).toBeNull();
    writer.close();
    const loaded = loadSession(writer.file);
    expect(loaded.header.version).toBe(3);
    const loadedMessage = loaded.messages.find((entry) => entry.role === "tool");
    expect(loadedMessage?.role === "tool" ? loadedMessage.images : undefined).toEqual([
      { type: "image", ref, name: "shot.png" },
    ]);
    const raw = fs.readFileSync(writer.file, "utf8");
    expect(raw).not.toContain("base64");
    expect(raw.includes(createHash("sha256").update(Buffer.from("tampered")).digest("hex"))).toBe(false);
  });

  it("rejects image blocks in a version 2 session and unknown versions", () => {
    const home = tempDir("cooper-session-home-");
    const writer = SessionWriter.create({ cwd: home, home, model: "m", version: 2 });
    const ref = storeImageAttachment(png(8, 8), { home });
    fs.appendFileSync(writer.file, `${JSON.stringify({
      type: "message",
      at: new Date().toISOString(),
      message: { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "view_image", arguments: "{}" }] },
    })}\n${JSON.stringify({
      type: "message",
      at: new Date().toISOString(),
      message: { role: "tool", toolCallId: "c1", content: "Viewed.", images: [{ type: "image", ref, name: "x.png" }] },
    })}\n`);
    writer.close();
    const loaded = loadSession(writer.file);
    expect(loaded.messages.map(({ role }) => role)).toEqual(["assistant", "tool"]);
    expect(loaded.messages[1]).toMatchObject({ role: "tool", toolCallId: "c1", isError: true });
    expect(loaded.integrity.skippedRecords).toBe(1);
    expect(loaded.integrity.synthesizedResults).toBe(1);

    const file = path.join(home, "future.jsonl");
    fs.writeFileSync(file, `${JSON.stringify({ type: "session", version: 99, id: "x", cwd: home, model: "m", createdAt: new Date().toISOString() })}\n`);
    expect(() => loadSession(file)).toThrow(/Unsupported session version/);
  });
});

// ---- Chat Completions follow-up user message projection ------------------------

function namedImage(bytes: Buffer, name: string, home: string): ImageBlock {
  return { type: "image", ref: storeImageAttachment(bytes, { home }), name };
}

describe("Chat Completions tool result images projection", () => {
  it("appends one user message after the whole tool group ordered by assistant tool_calls", () => {
    const home = tempDir("cooper-chat-home-");
    const imgB = namedImage(png(12, 6), "b.png", home);
    const imgA1 = namedImage(png(20, 10), "a1.png", home);
    const imgA2 = namedImage(png(30, 15), "a2.png", home);
    const messages: Message[] = [
      { role: "user", content: "inspect" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "call_b", name: "view_image", arguments: '{"path":"b.png"}' },
          { id: "call_a", name: "view_image", arguments: '{"path":"a.png"}' },
        ],
      },
      { role: "tool", toolCallId: "call_a", content: "A text", images: [imgA1, imgA2] },
      { role: "tool", toolCallId: "call_b", content: "B text", images: [imgB] },
      { role: "assistant", content: "after group" },
    ];
    const snapshot = structuredClone(messages);

    const wire = toOpenAIMessages(messages, undefined, { imageInput: true, attachmentHome: home });
    expect(wire).toHaveLength(6);
    expect(wire[0]).toEqual({ role: "user", content: "inspect" });
    expect(wire[2]).toEqual({ role: "tool", tool_call_id: "call_a", content: "A text" });
    expect(wire[3]).toEqual({ role: "tool", tool_call_id: "call_b", content: "B text" });
    expect(wire[5]).toEqual({ role: "assistant", content: "after group" });

    const followUp = wire[4];
    expect(followUp?.role).toBe("user");
    const parts = (followUp as { content: { type: string }[] }).content;
    expect(parts).toEqual([
      {
        type: "text",
        text: `Images returned by tool call call_b:\n- ${imagePlaceholder(imgB)}`,
      },
      { type: "image_url", image_url: { url: imageAttachmentDataUrl(imgB.ref, { home }) } },
      {
        type: "text",
        text: `Images returned by tool call call_a:\n- ${imagePlaceholder(imgA1)}\n- ${imagePlaceholder(imgA2)}`,
      },
      { type: "image_url", image_url: { url: imageAttachmentDataUrl(imgA1.ref, { home }) } },
      { type: "image_url", image_url: { url: imageAttachmentDataUrl(imgA2.ref, { home }) } },
    ]);

    expect(messages).toEqual(snapshot);
    expect(JSON.stringify(messages)).not.toContain("base64");
    const again = toOpenAIMessages(messages, undefined, { imageInput: true, attachmentHome: home });
    expect(JSON.stringify(again)).toBe(JSON.stringify(wire));
  });

  it("keeps text-only routes and image-free groups byte-identical to the previous projection", () => {
    const home = tempDir("cooper-chat-text-home-");
    const image = storedRef(png(20, 10), home);
    const messages: Message[] = [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "view_image", arguments: "{}" }],
      },
      { role: "tool", toolCallId: "c1", content: "Viewed.", images: [image] },
    ];

    const defaultWire = toOpenAIMessages(messages);
    const explicitTextWire = toOpenAIMessages(messages, undefined, { imageInput: false, attachmentHome: home });
    expect(explicitTextWire).toEqual(defaultWire);
    expect(explicitTextWire).toHaveLength(messages.length);
    expect((explicitTextWire[2] as { content: string }).content).toContain(
      "not sent: this protocol cannot attach images to tool results",
    );

    const noImages: Message[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "plain answer" },
    ];
    expect(toOpenAIMessages(noImages, undefined, { imageInput: true, attachmentHome: home })).toEqual(
      toOpenAIMessages(noImages),
    );
  });

  it("projects separate tool groups and duplicate image references deterministically", () => {
    const home = tempDir("cooper-chat-groups-home-");
    const image = storedRef(png(16, 16), home);
    const messages: Message[] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "c1", name: "view_image", arguments: "{}" },
          { id: "c2", name: "shell", arguments: "{}" },
        ],
      },
      { role: "tool", toolCallId: "c1", content: "first", images: [image] },
      { role: "tool", toolCallId: "c2", content: "no image here" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c3", name: "view_image", arguments: "{}" }],
      },
      { role: "tool", toolCallId: "c3", content: "dup", images: [image, image] },
    ];

    const wire = toOpenAIMessages(messages, undefined, { imageInput: true, attachmentHome: home });
    expect(wire.map((entry) => entry.role)).toEqual([
      "assistant", "tool", "tool", "user", "assistant", "tool", "user",
    ]);
    const firstFollowUp = wire[3] as { content: { type: string }[] };
    expect(firstFollowUp.content).toHaveLength(2);
    const secondFollowUp = wire[6] as { content: { type: string; text?: string }[] };
    expect(secondFollowUp.content).toHaveLength(3);
    const imageParts = secondFollowUp.content.filter((part) => part.type === "image_url");
    expect(imageParts).toHaveLength(2);
    expect(imageParts[0]).toEqual(imageParts[1]);
  });

  it("does not alter Anthropic or Responses wire bytes or history hashes", () => {
    const home = tempDir("cooper-chat-switch-home-");
    const image = storedRef(png(24, 12), home);
    const messages: Message[] = [
      { role: "user", content: "look" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "view_image", arguments: "{}" }],
      },
      { role: "tool", toolCallId: "c1", content: "Viewed.", images: [image] },
    ];
    const owner = { protocol: "anthropic-messages" as const, endpoint: "e", model: "m" };
    const anthropicBefore = toAnthropicMessages(messages, undefined, [], { home });
    const responsesBefore = messages.map((message) =>
      toInputItems(message, { protocol: "openai-responses", endpoint: "e", model: "m" }, "p", {
        includeImages: true,
        attachmentHome: home,
      }));

    toOpenAIMessages(messages, owner, { imageInput: true, attachmentHome: home });
    toOpenAIMessages(messages, owner, { imageInput: false, attachmentHome: home });

    const anthropicAfter = toAnthropicMessages(messages, undefined, [], { home });
    const responsesAfter = messages.map((message) =>
      toInputItems(message, { protocol: "openai-responses", endpoint: "e", model: "m" }, "p", {
        includeImages: true,
        attachmentHome: home,
      }));
    expect(JSON.stringify(anthropicAfter.messages)).toBe(JSON.stringify(anthropicBefore.messages));
    expect(anthropicAfter.historyHash).toBe(anthropicBefore.historyHash);
    expect(JSON.stringify(responsesAfter)).toBe(JSON.stringify(responsesBefore));
  });

  it("fails explicitly when an attachment is missing or corrupted instead of emitting a placeholder", () => {
    const home = tempDir("cooper-chat-missing-home-");
    const image = storedRef(png(24, 12), home);
    const message: Message = { role: "tool", toolCallId: "c1", content: "Viewed.", images: [image] };
    const file = path.join(attachmentDir(home), image.ref.id);

    fs.rmSync(file);
    expect(() => toOpenAIMessages([message], undefined, { imageInput: true, attachmentHome: home })).toThrow(/missing/);
    expect(toOpenAIMessages([message], undefined, { imageInput: false, attachmentHome: home })).toHaveLength(1);

    storeImageAttachment(png(24, 12), { home });
    fs.writeFileSync(file, Buffer.from("tampered"));
    expect(() => toOpenAIMessages([message], undefined, { imageInput: true, attachmentHome: home })).toThrow(/integrity check/);
  });

  it("counts image geometry tokens in estimates without reading base64 length", () => {
    const home = tempDir("cooper-chat-est-home-");
    const image = namedImage(png(2000, 2000), "big.png", home);

    const messages: Message[] = [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "view_image", arguments: "{}" }],
      },
      { role: "tool", toolCallId: "c1", content: "Viewed.", images: [image] },
    ];
    const provider = new OpenAICompatibleProvider({ apiKey: "test", imageInput: true, attachmentHome: home });

    const fullWire = toOpenAIMessages(messages, undefined, { imageInput: true, attachmentHome: home });
    const estimateWire = fullWire.map((entry) => {
      if (entry.role !== "user" || !Array.isArray(entry.content)) return entry;
      return {
        role: "user" as const,
        content: entry.content.filter((part) => part.type === "text"),
      };
    });
    const expected =
      estimateTextTokens(JSON.stringify(estimateWire)) +
      estimateToolSpecTokens([]) +
      estimateImageTokens(image);

    expect(provider.estimateInputTokens({ model: "m", messages, tools: [] })).toBe(expected);

    const textOnlyProvider = new OpenAICompatibleProvider({ apiKey: "test", imageInput: false, attachmentHome: home });
    const textOnlyWire = toOpenAIMessages(messages);
    expect(textOnlyProvider.estimateInputTokens({ model: "m", messages, tools: [] })).toBe(
      estimateTextTokens(JSON.stringify(textOnlyWire)) + estimateToolSpecTokens([]),
    );
  });

  it("counts image geometry tokens in Anthropic and Responses wire estimates", () => {
    const home = tempDir("cooper-other-providers-est-home-");
    const image = namedImage(png(2000, 2000), "big.png", home);
    const messages: Message[] = [
      { role: "assistant", content: "check", toolCalls: [{ id: "c1", name: "view_image", arguments: "{}" }] },
      { role: "tool", toolCallId: "c1", content: "Viewed.", images: [image] },
    ];
    const withoutImages: Message[] = [
      messages[0]!,
      { role: "tool", toolCallId: "c1", content: "Viewed." },
    ];
    const imageTokens = estimateImageTokens(image);

    for (const provider of [
      new AnthropicProvider({ apiKey: "test", attachmentHome: home }),
      new OpenAIResponsesProvider({ apiKey: "test", baseURL: "https://api.openai.com/v1", attachmentHome: home }),
    ]) {
      const withImage = provider.estimateInputTokens!({ model: "m", messages, tools: [] });
      const textOnly = provider.estimateInputTokens!({ model: "m", messages: withoutImages, tools: [] });
      expect(withImage - textOnly).toBeGreaterThanOrEqual(imageTokens);
      expect(withImage - textOnly).toBeLessThan(imageTokens + 500);
    }
  });

  it("counts thinking after image tool results in Anthropic wire estimates with stream-matching anchors", async () => {
    const home = tempDir("cooper-anth-est-img-think-");
    const image = namedImage(png(800, 600), "shot.png", home);
    const longThinking = "alpha beta gamma ".repeat(900);
    const sse = (type: string, payload: unknown) => `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
    const start = sse("message_start", {
      type: "message_start",
      message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } },
    });
    const end = (reason: string) =>
      sse("message_delta", { type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 5 } }) +
      sse("message_stop", { type: "message_stop" });
    const first =
      start +
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: longThinking, signature: "sig-img-anchor" } }) +
      sse("content_block_stop", { type: "content_block_stop", index: 0 }) +
      sse("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }) +
      sse("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "plan" } }) +
      sse("content_block_stop", { type: "content_block_stop", index: 1 }) +
      end("end_turn");
    const second =
      start +
      sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
      sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "next" } }) +
      sse("content_block_stop", { type: "content_block_stop", index: 0 }) +
      end("end_turn");

    const bodies: string[] = [];
    const client = new Anthropic({
      apiKey: "test",
      baseURL: "https://anthropic.example.test",
      maxRetries: 0,
      fetch: async (_url, init) => {
        bodies.push(String(init?.body));
        return new Response(bodies.length === 1 ? first : second, { headers: { "content-type": "text/event-stream" } });
      },
    });
    const provider = new AnthropicProvider({ apiKey: "test", attachmentHome: home, client });
    const messages: Message[] = [
      { role: "user", content: "inspect screenshot" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "view_image", arguments: "{}" }] },
      { role: "tool", toolCallId: "c1", content: "Viewed.", images: [image] },
    ];

    for await (const _event of provider.stream({ model: "m", messages, tools: [] })) {
      if (_event.type === "done") {
        messages.push({
          role: "assistant",
          content: _event.message.content,
          ...( _event.message.toolCalls ? { toolCalls: _event.message.toolCalls } : {}),
          ...(_event.message.continuation ? { continuation: _event.message.continuation } : {}),
        });
      }
    }
    for await (const _event of provider.stream({ model: "m", messages, tools: [] })) {
      // Drain second request to capture its exact wire body.
    }
    // Real wire still replays the signed thinking produced after the image result.
    expect(bodies[1]).toContain("sig-img-anchor");

    const tail = messages.at(-1)!;
    const bareTail: Message = tail.role === "assistant"
      ? { role: "assistant", content: tail.content, ...(tail.toolCalls ? { toolCalls: tail.toolCalls } : {}) }
      : tail;
    const withoutContinuation = [...messages.slice(0, -1), bareTail];

    // Estimate must not need the attachment file on disk either.
    fs.rmSync(path.join(attachmentDir(home), image.ref.id));
    const withThinking = provider.estimateInputTokens!({ model: "m", messages, tools: [] });
    const baseline = provider.estimateInputTokens!({ model: "m", messages: withoutContinuation, tools: [] });
    const thinkingTokens = estimateTextTokens(longThinking);
    expect(withThinking - baseline).toBeGreaterThanOrEqual(thinkingTokens - 20);
    expect(withThinking - baseline).toBeLessThan(thinkingTokens + 200);
  });

  it("counts reasoning after image tool results in Responses wire estimates with stream-matching anchors", async () => {
    const home = tempDir("cooper-resp-est-img-think-");
    const image = namedImage(png(800, 600), "shot.png", home);
    const longThinking = "delta epsilon zeta ".repeat(900);
    const bodies: string[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      const output = bodies.length === 1
        ? [
            { type: "reasoning", id: "rs_img_1", summary: [], content: [{ type: "reasoning_text", text: longThinking }], encrypted_content: "opaque-encrypted-blob" },
            { type: "message", id: "msg1", status: "completed", role: "assistant", content: [{ type: "output_text", text: "plan", annotations: [] }] },
          ]
        : [{ type: "message", id: "msg2", status: "completed", role: "assistant", content: [{ type: "output_text", text: "next", annotations: [] }] }];
      const completed = {
        id: "r1", object: "response", created_at: 1, status: "completed", model: "m", output,
        parallel_tool_calls: true, tool_choice: "auto", tools: [], top_p: 1, metadata: {},
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: completed })}\n\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Expected TCP server address");
    try {
      const provider = new OpenAIResponsesProvider({
        apiKey: "test",
        baseURL: `http://127.0.0.1:${address.port}/v1`,
        attachmentHome: home,
      });
      const messages: Message[] = [
        { role: "user", content: "inspect screenshot" },
        { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "view_image", arguments: "{}" }] },
        { role: "tool", toolCallId: "c1", content: "Viewed.", images: [image] },
      ];
      for await (const event of provider.stream({ model: "m", messages, tools: [] })) {
        if (event.type === "done") {
          messages.push({
            role: "assistant",
            content: event.message.content,
            ...(event.message.toolCalls ? { toolCalls: event.message.toolCalls } : {}),
            ...(event.message.continuation ? { continuation: event.message.continuation } : {}),
          });
        }
      }
      for await (const _event of provider.stream({ model: "m", messages, tools: [] })) {
        // Drain second request to capture its exact wire body.
      }
      expect(bodies[1]).toContain("opaque-encrypted-blob");

      const tail = messages.at(-1)!;
      const bareTail: Message = tail.role === "assistant"
        ? { role: "assistant", content: tail.content, ...(tail.toolCalls ? { toolCalls: tail.toolCalls } : {}) }
        : tail;
      const withoutContinuation = [...messages.slice(0, -1), bareTail];

      fs.rmSync(path.join(attachmentDir(home), image.ref.id));
      const withThinking = provider.estimateInputTokens!({ model: "m", messages, tools: [] });
      const baseline = provider.estimateInputTokens!({ model: "m", messages: withoutContinuation, tools: [] });
      const thinkingTokens = estimateTextTokens(longThinking);
      expect(withThinking - baseline).toBeGreaterThan(thinkingTokens * 0.85);
      expect(withThinking - baseline).toBeLessThan(thinkingTokens + 300);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps session JSONL and resumed history free of the synthesized user message", () => {
    const home = tempDir("cooper-chat-session-home-");
    const image = storedRef(png(24, 12), home);
    const cwd = tempDir("cooper-chat-session-cwd-");
    const writer = SessionWriter.create({ cwd, home, model: "m", version: 3 });
    const assistant: Message = {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", name: "view_image", arguments: "{}" }],
    };
    const tool: Message = { role: "tool", toolCallId: "c1", content: "Viewed.", images: [image] };
    writer.appendMessage(assistant);
    writer.appendMessage(tool);
    writer.close();

    const raw = fs.readFileSync(writer.file, "utf8");
    expect(raw).not.toContain("base64");
    expect(raw).not.toContain("Images returned by tool call");

    const loaded = loadSession(writer.file).messages;
    expect(loaded).toEqual([assistant, tool]);
    const wire = toOpenAIMessages(loaded, undefined, { imageInput: true, attachmentHome: home });
    expect(wire.map((entry) => entry.role)).toEqual(["assistant", "tool", "user"]);
  });
});
