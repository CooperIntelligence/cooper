import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cooperHome } from "./home.js";
import type { ImageAttachmentRef, ImageBlock, ImageMediaType } from "./types.js";

/**
 * Image attachments for tool results.
 *
 * This module never decodes pixels. It identifies the container by signature,
 * reads the dimensions from the header, rejects EXIF orientations that would
 * need a re-encode, strips metadata at the container level, and stores the
 * resulting bytes as an immutable, content-addressed master.
 */

export const MAX_IMAGE_SOURCE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 8192;

const ATTACHMENT_ID = /^[0-9a-f]{64}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_KEEP_ANCILLARY = new Set(["tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT"]);
const JPEG_SOF = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export type AttachmentOptions = {
  /** Overrides the `cooperHome()` anchor; tests use an isolated directory. */
  home?: string;
};

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function invalidImage(): Error {
  return new Error("Invalid or unsupported image data.");
}

export function detectImageMediaType(bytes: Buffer): ImageMediaType | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6) {
    const header = bytes.toString("latin1", 0, 6);
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return undefined;
}

/** Reads the EXIF orientation tag (0x0112) from a TIFF-structured EXIF block. */
function exifOrientation(tiff: Buffer): number | undefined {
  if (tiff.length < 8) return undefined;
  const order = tiff.toString("latin1", 0, 2);
  if (order !== "II" && order !== "MM") return undefined;
  const little = order === "II";
  const u16 = (offset: number) => (little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset));
  const u32 = (offset: number) => (little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset));
  if (u16(2) !== 42) return undefined;
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return undefined;
  const count = u16(ifd);
  for (let index = 0; index < count; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > tiff.length) break;
    if (u16(entry) !== 0x0112) continue;
    const type = u16(entry + 2);
    return type === 3 ? u16(entry + 8) : u32(entry + 8);
  }
  return undefined;
}

type ImageInfo = {
  width: number;
  height: number;
  orientation?: number;
  stripped: Buffer;
};

function pngInfo(bytes: Buffer): ImageInfo {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) throw invalidImage();
  if (bytes.toString("latin1", 12, 16) !== "IHDR") throw invalidImage();
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  const parts: Buffer[] = [PNG_SIGNATURE];
  let orientation: number | undefined;
  let offset = 8;
  let sawEnd = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) throw invalidImage();
    const chunk = bytes.subarray(offset, dataEnd + 4);
    offset = dataEnd + 4;
    const critical = type.charCodeAt(0) < 0x61;
    if (type === "IEND") {
      parts.push(chunk);
      sawEnd = true;
      break;
    }
    if (critical) {
      if (type !== "IHDR" && type !== "PLTE" && type !== "IDAT") throw invalidImage();
      parts.push(chunk);
      continue;
    }
    if (type === "eXIf") {
      orientation ??= exifOrientation(bytes.subarray(dataStart, dataEnd));
      continue;
    }
    if (PNG_KEEP_ANCILLARY.has(type)) parts.push(chunk);
  }
  if (!sawEnd) throw invalidImage();
  return {
    width,
    height,
    ...(orientation === undefined ? {} : { orientation }),
    stripped: Buffer.concat(parts),
  };
}

function jpegInfo(bytes: Buffer): ImageInfo {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw invalidImage();
  const parts: Buffer[] = [bytes.subarray(0, 2)];
  let offset = 2;
  let width = 0;
  let height = 0;
  let orientation: number | undefined;
  let sawFrame = false;
  let sawScan = false;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) throw invalidImage();
    const markerStart = offset;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) throw invalidImage();
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0x00) throw invalidImage();
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(bytes.subarray(markerStart, offset));
      continue;
    }
    if (marker === 0xd9) throw invalidImage();
    if (offset + 2 > bytes.length) throw invalidImage();
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) throw invalidImage();
    const payloadStart = offset + 2;
    const segEnd = offset + length;
    const payload = bytes.subarray(payloadStart, segEnd);
    const segment = bytes.subarray(markerStart, segEnd);
    offset = segEnd;
    if (JPEG_SOF.has(marker)) {
      if (payload.length < 5) throw invalidImage();
      height = payload.readUInt16BE(1);
      width = payload.readUInt16BE(3);
      sawFrame = true;
      parts.push(segment);
      continue;
    }
    if (marker === 0xda) {
      parts.push(bytes.subarray(markerStart));
      sawScan = true;
      break;
    }
    if (marker === 0xe1) {
      if (payload.subarray(0, 6).toString("latin1") === "Exif\u0000\u0000") {
        orientation ??= exifOrientation(payload.subarray(6));
      }
      continue; // EXIF/XMP APP1 segments are metadata
    }
    if (marker === 0xfe || marker === 0xed) continue; // COM, Photoshop APP13
    if (marker === 0xe2 && payload.subarray(0, 12).toString("latin1") !== "ICC_PROFILE\u0000") continue;
    if (marker >= 0xe3 && marker <= 0xef && marker !== 0xee) continue; // APP3..APP13, APP15; keep APP14
    parts.push(segment);
  }
  if (!sawFrame || !sawScan || width === 0 || height === 0) throw invalidImage();
  return {
    width,
    height,
    ...(orientation === undefined ? {} : { orientation }),
    stripped: Buffer.concat(parts),
  };
}

function gifInfo(bytes: Buffer): ImageInfo {
  if (bytes.length < 13) throw invalidImage();
  const header = bytes.toString("latin1", 0, 6);
  if (header !== "GIF87a" && header !== "GIF89a") throw invalidImage();
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  const packed = bytes[10]!;
  let offset = 13;
  if ((packed & 0x80) !== 0) offset += 3 * (2 << (packed & 0x07));
  if (offset > bytes.length) throw invalidImage();
  const parts: Buffer[] = [bytes.subarray(0, offset)];
  const skipSubBlocks = (start: number): number => {
    let cursor = start;
    for (;;) {
      if (cursor >= bytes.length) throw invalidImage();
      const size = bytes[cursor]!;
      cursor += 1;
      if (size === 0) return cursor;
      cursor += size;
      if (cursor > bytes.length) throw invalidImage();
    }
  };
  while (offset < bytes.length) {
    const intro = bytes[offset]!;
    if (intro === 0x3b) {
      parts.push(bytes.subarray(offset));
      break;
    }
    if (intro === 0x21) {
      if (offset + 2 >= bytes.length) throw invalidImage();
      const label = bytes[offset + 1]!;
      const end = skipSubBlocks(offset + 2);
      if (label !== 0xfe && label !== 0xff && label !== 0x01) parts.push(bytes.subarray(offset, end));
      offset = end;
      continue;
    }
    if (intro === 0x2c) {
      if (offset + 10 > bytes.length) throw invalidImage();
      const imagePacked = bytes[offset + 9]!;
      let cursor = offset + 10;
      if ((imagePacked & 0x80) !== 0) cursor += 3 * (2 << (imagePacked & 0x07));
      if (cursor >= bytes.length) throw invalidImage();
      cursor += 1; // LZW minimum code size
      const end = skipSubBlocks(cursor);
      parts.push(bytes.subarray(offset, end));
      offset = end;
      continue;
    }
    throw invalidImage();
  }
  return { width, height, stripped: Buffer.concat(parts) };
}

function webpInfo(bytes: Buffer): ImageInfo {
  if (
    bytes.length < 20 ||
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WEBP"
  ) {
    throw invalidImage();
  }
  const riffEnd = Math.min(bytes.length, 8 + bytes.readUInt32LE(4));
  if (riffEnd < 20) throw invalidImage();
  const chunks: { fourcc: string; payload: Buffer }[] = [];
  let offset = 12;
  while (offset + 8 <= riffEnd) {
    const fourcc = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    if (end > riffEnd) throw invalidImage();
    chunks.push({ fourcc, payload: bytes.subarray(start, end) });
    offset = end + (size & 1);
  }
  const first = chunks[0];
  if (first === undefined) throw invalidImage();
  let width = 0;
  let height = 0;
  if (first.fourcc === "VP8X") {
    if (first.payload.length < 10) throw invalidImage();
    width = 1 + first.payload.readUIntLE(4, 3);
    height = 1 + first.payload.readUIntLE(7, 3);
  } else if (first.fourcc === "VP8 ") {
    const payload = first.payload;
    if (
      payload.length < 10 ||
      payload[3] !== 0x9d || payload[4] !== 0x01 || payload[5] !== 0x2a
    ) {
      throw invalidImage();
    }
    width = payload.readUInt16LE(6) & 0x3fff;
    height = payload.readUInt16LE(8) & 0x3fff;
  } else if (first.fourcc === "VP8L") {
    const payload = first.payload;
    if (payload.length < 5 || payload[0] !== 0x2f) throw invalidImage();
    const bits = payload.readUInt32LE(1);
    width = (bits & 0x3fff) + 1;
    height = ((bits >>> 14) & 0x3fff) + 1;
  } else {
    throw invalidImage();
  }

  let orientation: number | undefined;
  const out: Buffer[] = [Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")];
  for (const chunk of chunks) {
    if (chunk.fourcc === "EXIF") {
      const tiff = chunk.payload.subarray(0, 6).toString("latin1") === "Exif\u0000\u0000"
        ? chunk.payload.subarray(6) : chunk.payload;
      orientation ??= exifOrientation(tiff);
      continue;
    }
    if (chunk.fourcc === "XMP ") continue;
    let payload = chunk.payload;
    if (chunk.fourcc === "VP8X") {
      payload = Buffer.from(payload);
      // Clear the EXIF (0x08) and XMP (0x04) feature flags with the chunks.
      payload[0] = payload[0]! & ~0x0c;
    }
    const head = Buffer.alloc(8);
    head.write(chunk.fourcc, 0, "latin1");
    head.writeUInt32LE(payload.length, 4);
    out.push(head, payload);
    if ((payload.length & 1) !== 0) out.push(Buffer.from([0]));
  }
  const body = Buffer.concat(out);
  body.writeUInt32LE(body.length - 8, 4);
  return {
    width,
    height,
    ...(orientation === undefined ? {} : { orientation }),
    stripped: body,
  };
}

export type NormalizedImage = {
  mediaType: ImageMediaType;
  width: number;
  height: number;
  bytes: Buffer;
  ref: ImageAttachmentRef;
};

/**
 * Validates and normalizes raw image bytes without decoding pixels: the
 * container metadata is stripped and the result is content-addressed.
 */
export function normalizeImage(source: Buffer): NormalizedImage {
  if (source.length === 0) throw new Error("Image file is empty.");
  if (source.length > MAX_IMAGE_SOURCE_BYTES) {
    throw new Error(
      `Image is too large (${source.length} bytes; limit ${MAX_IMAGE_SOURCE_BYTES}). ` +
        "Crop or resize it, then call view_image again.",
    );
  }
  const mediaType = detectImageMediaType(source);
  if (mediaType === undefined) {
    throw new Error(
      "Unsupported image format. Only PNG, JPEG, WebP and GIF images are accepted.",
    );
  }
  const info = mediaType === "image/png" ? pngInfo(source)
    : mediaType === "image/jpeg" ? jpegInfo(source)
      : mediaType === "image/gif" ? gifInfo(source)
        : webpInfo(source);
  if (info.width === 0 || info.height === 0) throw invalidImage();
  if (info.width > MAX_IMAGE_DIMENSION || info.height > MAX_IMAGE_DIMENSION) {
    throw new Error(
      `Image is too large (${info.width}×${info.height}; limit ${MAX_IMAGE_DIMENSION}px per side). ` +
        "Crop or resize it, then call view_image again.",
    );
  }
  if (info.orientation !== undefined && info.orientation !== 1) {
    throw new Error(
      `Image carries EXIF orientation ${info.orientation}. Rotate and re-export it ` +
        "without an orientation tag, then call view_image again.",
    );
  }
  if (info.stripped.length > MAX_IMAGE_SOURCE_BYTES) {
    throw new Error("Image is too large after metadata removal. Crop or resize it, then try again.");
  }
  const id = sha256(info.stripped);
  return {
    mediaType,
    width: info.width,
    height: info.height,
    bytes: info.stripped,
    ref: { id, mediaType, bytes: info.stripped.length, width: info.width, height: info.height },
  };
}

export function attachmentDir(home: string = cooperHome()): string {
  return path.join(home, "attachments");
}

function attachmentFile(id: string, home: string): string {
  if (!ATTACHMENT_ID.test(id)) throw new Error("Invalid image attachment id.");
  return path.join(attachmentDir(home), id);
}

/** Stores normalized image bytes as an immutable master and returns its ref. */
export function storeImageAttachment(source: Buffer, options: AttachmentOptions = {}): ImageAttachmentRef {
  const normalized = normalizeImage(source);
  const home = options.home ?? cooperHome();
  const dir = attachmentDir(home);
  fs.mkdirSync(dir, { recursive: true });
  const file = attachmentFile(normalized.ref.id, home);
  if (!fs.existsSync(file)) {
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(temporary, normalized.bytes, { flag: "wx", mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch (error) {
      try {
        fs.unlinkSync(temporary);
      } catch {
        // Keep the original write error.
      }
      if (!fs.existsSync(file)) throw error;
    }
  }
  return normalized.ref;
}

/**
 * Re-reads an attachment and verifies its digest, format, length and
 * dimensions. Missing or replaced masters fail explicitly.
 */
export function readImageAttachment(ref: ImageAttachmentRef, options: AttachmentOptions = {}): Buffer {
  const file = attachmentFile(ref.id, options.home ?? cooperHome());
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    throw new Error(`Image attachment ${ref.id} is missing from the attachment store.`);
  }
  if (sha256(bytes) !== ref.id || bytes.length !== ref.bytes) {
    throw new Error(`Image attachment ${ref.id} failed its integrity check.`);
  }
  let normalized: NormalizedImage;
  try {
    normalized = normalizeImage(bytes);
  } catch (error) {
    throw new Error(
      `Image attachment ${ref.id} is corrupt: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (
    normalized.mediaType !== ref.mediaType ||
    normalized.width !== ref.width ||
    normalized.height !== ref.height
  ) {
    throw new Error(`Image attachment ${ref.id} does not match its recorded metadata.`);
  }
  return bytes;
}

export function imageAttachmentDataUrl(
  ref: ImageAttachmentRef,
  options: AttachmentOptions = {},
): string {
  const bytes = readImageAttachment(ref, options);
  return `data:${ref.mediaType};base64,${bytes.toString("base64")}`;
}

/** Display/placeholder text; never contains image bytes. */
export function imagePlaceholder(image: ImageBlock): string {
  const name = (image.name ?? image.ref.id.slice(0, 12)).replace(/[\r\n]+/g, " ");
  return `[image: ${name} ${image.ref.mediaType} ${image.ref.width}×${image.ref.height}]`;
}

/** Appends deterministic placeholder lines for a text-only protocol surface. */
export function appendImagePlaceholders(
  content: string,
  images: readonly ImageBlock[] | undefined,
  note: string,
): string {
  if (images === undefined || images.length === 0) return content;
  const lines = images.map((image) => `${imagePlaceholder(image)} — ${note}`);
  return content.length === 0 ? lines.join("\n") : `${content}\n${lines.join("\n")}`;
}
