import type { Rule } from "./rules.js";

export const FLOOR: readonly Rule[] = [
  { action: "fs.write", resource: "**/.git/**", effect: "deny", source: "builtin" },
  { action: "fs.write", resource: "**/.cooper/**", effect: "deny", source: "builtin" },
  { action: "fs.read", resource: "**/.env*", effect: "ask", source: "builtin" },
  { action: "fs.write", resource: "**/AGENTS.md", effect: "ask", source: "builtin" },
];
