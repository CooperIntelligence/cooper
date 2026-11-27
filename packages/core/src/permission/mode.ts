import type { PresetName } from "./preset.js";

/** The four modes a user can pick. This is the only user-facing permission choice. */
export type ModeName = "plan" | "ask" | "acceptEdits" | "auto";

export const MODE_NAMES: readonly ModeName[] = ["plan", "ask", "acceptEdits", "auto"];

/**
 * Who answers when `decide()` returns `ask`.
 *
 * - `human`: the approval panel;
 * - `reviewer`: an independent model call (T5c);
 * - `none`: no answer means deny (plan, headless).
 */
export type ResolverKind = "human" | "reviewer" | "none";

export type ModeSpec = {
  name: ModeName;
  /** The preset's ceiling and default effects. */
  preset: PresetName;
  resolver: ResolverKind;
  label: string;
  description: string;
};

/**
 * A mode is a named bundle of (preset, resolver). Users pick one mode; the
 * axes below it are implementation structure, never separate switches.
 */
export const MODES: Record<ModeName, ModeSpec> = {
  plan: {
    name: "plan",
    preset: "plan",
    resolver: "none",
    label: "Plan",
    description: "read-only: no writes, commands, or web requests",
  },
  ask: {
    name: "ask",
    preset: "manual",
    resolver: "human",
    label: "Ask",
    description: "writes, commands, and web requests need approval",
  },
  acceptEdits: {
    name: "acceptEdits",
    preset: "acceptEdits",
    resolver: "human",
    label: "Accept edits",
    description: "workspace file edits are accepted; commands and web requests still need approval",
  },
  auto: {
    name: "auto",
    preset: "acceptEdits",
    resolver: "reviewer",
    label: "Auto",
    description: "file edits are accepted; commands are reviewed by an independent model",
  },
};

export function isModeName(value: unknown): value is ModeName {
  return typeof value === "string" && (MODE_NAMES as readonly string[]).includes(value);
}
