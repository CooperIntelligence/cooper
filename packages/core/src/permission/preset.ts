import type { ActionKind } from "./action.js";
import type { Effect } from "./rules.js";

export type PresetName = "plan" | "manual" | "acceptEdits" | "dontAsk";

export type Preset = {
  name: PresetName;
  ceiling: "read" | "workspace";
  fallback: Record<ActionKind, Effect>;
};

export const PRESETS: Record<PresetName, Preset> = {
  plan: {
    name: "plan",
    ceiling: "read",
    fallback: { "fs.read": "allow", "fs.write": "deny", exec: "deny", net: "deny", mcp: "deny" },
  },
  manual: {
    name: "manual",
    ceiling: "workspace",
    fallback: { "fs.read": "allow", "fs.write": "ask", exec: "ask", net: "ask", mcp: "ask" },
  },
  acceptEdits: {
    name: "acceptEdits",
    ceiling: "workspace",
    fallback: { "fs.read": "allow", "fs.write": "allow", exec: "ask", net: "ask", mcp: "ask" },
  },
  dontAsk: {
    name: "dontAsk",
    ceiling: "workspace",
    fallback: { "fs.read": "allow", "fs.write": "deny", exec: "deny", net: "deny", mcp: "deny" },
  },
};
