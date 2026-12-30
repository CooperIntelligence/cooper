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
    fallback: {
      "fs.read": "allow",
      "fs.write": "deny",
      exec: "deny",
      "exec.background": "deny",
      "job.read": "allow",
      // Cleanup of the conversation's own jobs is allowed even in plan.
      "job.kill": "allow",
      net: "deny",
      mcp: "deny",
      "skill.read": "allow",
      "mcp.read": "allow",
    },
  },
  manual: {
    name: "manual",
    ceiling: "workspace",
    fallback: {
      "fs.read": "allow",
      "fs.write": "ask",
      exec: "ask",
      "exec.background": "ask",
      "job.read": "allow",
      "job.kill": "allow",
      net: "ask",
      mcp: "ask",
      "skill.read": "allow",
      "mcp.read": "allow",
    },
  },
  acceptEdits: {
    name: "acceptEdits",
    ceiling: "workspace",
    fallback: {
      "fs.read": "allow",
      "fs.write": "allow",
      exec: "ask",
      "exec.background": "ask",
      "job.read": "allow",
      "job.kill": "allow",
      net: "ask",
      mcp: "ask",
      "skill.read": "allow",
      "mcp.read": "allow",
    },
  },
  dontAsk: {
    name: "dontAsk",
    ceiling: "workspace",
    fallback: {
      "fs.read": "allow",
      "fs.write": "deny",
      exec: "deny",
      "exec.background": "deny",
      "job.read": "allow",
      "job.kill": "allow",
      net: "deny",
      mcp: "deny",
      "skill.read": "allow",
      "mcp.read": "allow",
    },
  },
};
