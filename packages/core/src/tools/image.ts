import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  MAX_IMAGE_SOURCE_BYTES,
  normalizeImage,
  storeImageAttachment,
} from "../attachments.js";
import type { Tool, ToolContext, ToolResult } from "./tool.js";
import { resolveInRoot } from "./paths.js";

const viewImageSchema = z.object({
  path: z.string().min(1).describe("Workspace-relative path to an image file."),
});

/**
 * Brings an image file into the conversation as a model-visible image block.
 * Validation never decodes pixels: the header is checked, container metadata
 * is stripped and the bytes are stored as an immutable attachment.
 */
export const viewImageTool: Tool<typeof viewImageSchema> = {
  name: "view_image",
  description:
    "View an image file (PNG, JPEG, WebP, GIF) from the workspace so you can see it. " +
    "Images over the size limits are rejected; crop or resize the image with a shell tool " +
    "and call view_image again. Requires a model that accepts image input.",
  inputSchema: viewImageSchema,
  capabilities: ["read"],
  actionOf(input) {
    return { kind: "fs.read", path: input.path };
  },
  summarize(input) {
    return `View image ${input.path}`;
  },
  async execute(input, ctx: ToolContext): Promise<ToolResult> {
    ctx.signal?.throwIfAborted();
    const absolute = await resolveInRoot(ctx.root, input.path);
    const stat = await fs.stat(absolute);
    if (!stat.isFile()) throw new Error(`Not a file: ${input.path}`);
    if (ctx.imageInput !== true) {
      return {
        content:
          `Image not sent: the configured model does not accept image input. ` +
          `File: ${input.path}`,
      };
    }
    if (stat.size > MAX_IMAGE_SOURCE_BYTES) {
      throw new Error(
        `Image ${input.path} is too large (${stat.size} bytes; limit ${MAX_IMAGE_SOURCE_BYTES}). ` +
          "Crop or resize it, then call view_image again.",
      );
    }
    const source = await fs.readFile(absolute);
    ctx.signal?.throwIfAborted();
    const normalized = normalizeImage(source);
    const ref = storeImageAttachment(normalized.bytes, {
      ...(ctx.attachmentHome === undefined ? {} : { home: ctx.attachmentHome }),
    });
    const name = path.basename(absolute);
    return {
      content:
        `Viewed ${name}: ${ref.mediaType}, ${ref.width}×${ref.height}, ${ref.bytes} bytes. ` +
        "The image is attached below.",
      images: [{ type: "image", ref, name }],
    };
  },
};
