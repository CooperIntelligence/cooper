import { z } from "zod";

export const modelTierNames = {
  fast: "Fast",
  pro: "Pro",
} as const;

export const modelTierSchema = z.enum(["fast", "pro"]);
export type ModelTier = z.infer<typeof modelTierSchema>;

/** Retired three-tier names. Only ever read from legacy session JSONL or warned settings. */
export const legacyModelTiers = ["sera", "cher", "thr"] as const;
export const legacyModelTierSchema = z.enum(legacyModelTiers);
export type LegacyModelTier = z.infer<typeof legacyModelTierSchema>;

export function isModelTier(value: unknown): value is ModelTier {
  return value === "fast" || value === "pro";
}

export function isLegacyModelTier(value: unknown): value is LegacyModelTier {
  return value === "sera" || value === "cher" || value === "thr";
}

export const reasoningEffortSchema = z.enum([
  "none", "minimal", "low", "medium", "high", "xhigh", "max",
]);
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;

/** Default reasoning effort for `fast` and `pro` tiers when not explicitly configured. */
export const DEFAULT_TIER_REASONING_EFFORT: ReasoningEffort = "high";

/**
 * In-memory model selection. `tier` holds the logical tier name (`"fast"`/`"pro"`,
 * or a legacy label for a restored snapshot), or `null` for the base model.
 */
export const modelSelectionSchema = z.object({
  tier: z.string().nullable(),
  model: z.string().min(1),
  reasoningEffort: reasoningEffortSchema.optional(),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive().optional(),
  inputLimit: z.number().int().nonnegative(),
  /** Whether the model accepts image input; omitted means text-only. */
  imageInput: z.boolean().optional(),
});
export type ModelSelection = z.infer<typeof modelSelectionSchema>;

export type StoredModelSelection = ModelSelection & { tier: null; tierId?: string };

/**
 * Storage projection for session JSONL. Any non-empty tier label is stored with
 * `tier: null` and `tierId: selection.tier` (`fast`/`pro`, legacy labels such as
 * `sera`/`cher`/`thr`, or future labels) so older binaries whose schema only
 * knows `sera/cher/thr` accept `tier` and strip `tierId` instead of dropping a
 * whole compaction checkpoint (and setting evidenceDowngraded), while current
 * binaries restore the label via `tierId ?? tier`. `tier: null` omits `tierId`.
 */
export function toStoredModelSelection(selection: ModelSelection): StoredModelSelection {
  const { tier, ...rest } = selection;
  return {
    tier: null,
    ...(tier !== null && tier !== "" ? { tierId: tier } : {}),
    ...rest,
  };
}

const storedModelSelectionSchema = modelSelectionSchema.extend({
  /** Accept unknown future tier labels without dropping a checkpoint. */
  tierId: z.string().min(1).optional(),
});

/** Parses a persisted selection (legacy `tier`, new `tierId`, or base `tier: null`). */
export function parseStoredModelSelection(value: unknown): ModelSelection | null {
  const parsed = storedModelSelectionSchema.safeParse(value);
  if (!parsed.success) return null;
  const { tierId, ...rest } = parsed.data;
  return { ...rest, tier: tierId ?? rest.tier };
}
