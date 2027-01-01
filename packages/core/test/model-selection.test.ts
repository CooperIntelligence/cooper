import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseStoredModelSelection,
  toStoredModelSelection,
  type ModelSelection,
} from "../src/model-selection.js";
import { loadSession, SessionWriter } from "../src/session.js";

const legacyBinarySchema = z.object({
  tier: z.enum(["sera", "cher", "thr"]).nullable(),
  model: z.string().min(1),
  reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive().optional(),
  inputLimit: z.number().int().nonnegative(),
  imageInput: z.boolean().optional(),
});

const baseSelection: Omit<ModelSelection, "tier"> = {
  model: "snapshot-model",
  reasoningEffort: "low",
  contextWindow: 128_000,
  maxOutputTokens: 8_000,
  inputLimit: 90_000,
  imageInput: true,
};

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("stored model selection tierId projection", () => {
  it.each(["fast", "pro", "sera", "cher", "thr", "future-tier-label"])(
    "round-trips non-empty tier label %s through tierId with legacy-safe tier:null",
    (label) => {
      const selection: ModelSelection = { ...baseSelection, tier: label };
      const stored = toStoredModelSelection(selection);
      expect(stored).toEqual({ ...baseSelection, tier: null, tierId: label });
      expect(legacyBinarySchema.safeParse(stored).success).toBe(true);
      expect(parseStoredModelSelection(stored)).toEqual(selection);
      const reparsed = parseStoredModelSelection(JSON.parse(JSON.stringify(stored))!)!;
      expect(toStoredModelSelection(reparsed)).toEqual(stored);
    },
  );

  it("omits tierId for the base model (tier: null)", () => {
    const selection: ModelSelection = { ...baseSelection, tier: null };
    const stored = toStoredModelSelection(selection);
    expect(stored.tier).toBeNull();
    expect("tierId" in stored).toBe(false);
    expect(legacyBinarySchema.safeParse(stored).success).toBe(true);
    expect(parseStoredModelSelection(stored)).toEqual(selection);
  });

  it("still reads legacy raw tier labels written without tierId", () => {
    const legacyRaw = { ...baseSelection, tier: "sera" };
    expect(parseStoredModelSelection(legacyRaw)).toEqual(legacyRaw);
  });

  it("survives repeated SessionWriter appendModelSelection -> loadSession cycles for unknown labels", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cooper-model-sel-"));
    tempDirs.push(dir);
    const writer = SessionWriter.create({ cwd: dir, home: dir, model: "snapshot-model", version: 3 });
    const selection: ModelSelection = { ...baseSelection, tier: "future-label" };
    expect(writer.appendModelSelection(selection)).toBeNull();
    expect(writer.appendMessage({ role: "user", content: "keep history" })).toBeNull();
    writer.close();

    let loaded = loadSession(writer.file);
    for (let cycle = 0; cycle < 3; cycle++) {
      expect(loaded.integrity.skippedRecords).toBe(0);
      expect(loaded.modelSelection).toEqual(selection);
      expect(loaded.messages.map((m) => m.content)).toEqual(["keep history"]);
      const reopened = SessionWriter.from(loaded, { writeV2: true });
      expect(reopened.appendModelSelection(loaded.modelSelection!)).toBeNull();
      reopened.close();
      loaded = loadSession(writer.file);
    }
    const lastRow = JSON.parse(fs.readFileSync(writer.file, "utf8").trim().split("\n").at(-1)!) as { selection: Record<string, unknown> };
    expect(lastRow.selection).toMatchObject({ tier: null, tierId: "future-label" });
  });
});
