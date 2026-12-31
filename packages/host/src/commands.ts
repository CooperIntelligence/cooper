import type { I18nKey, TranslateFn } from "./i18n/index.js";

export type CommandSpec<Name extends string = string> = {
  name: Name;
  aliases: readonly string[];
  usage: string;
  /** English fallback; UI renderers prefer descriptionKey via commandDescription(). */
  description: string;
  descriptionKey?: I18nKey;
  descriptionParams?: Record<string, string | number>;
};

/** Resolve a command's user-facing description in the current UI locale without mutating the spec. */
export function commandDescription(spec: CommandSpec, translate: TranslateFn): string {
  return spec.descriptionKey === undefined
    ? spec.description
    : translate(spec.descriptionKey, spec.descriptionParams);
}

export const BUILTIN_COMMANDS = [
  {
    name: "help",
    aliases: [],
    usage: "/help",
    description: "show this help",
    descriptionKey: "cmd.help",
  },
  {
    name: "plan",
    aliases: [],
    usage: "/plan",
    description: "read-only planning mode",
    descriptionKey: "cmd.plan",
  },
  {
    name: "ask",
    aliases: [],
    usage: "/ask",
    description: "approve writes, commands, web requests, and MCP calls",
    descriptionKey: "cmd.ask",
  },
  {
    name: "accept-edits",
    aliases: [],
    usage: "/accept-edits",
    description: "accept workspace edits; commands, web requests, and MCP calls still need approval",
    descriptionKey: "cmd.acceptEdits",
  },
  {
    name: "auto",
    aliases: [],
    usage: "/auto",
    description: "accept edits and let an independent reviewer judge commands, web requests, and MCP calls",
    descriptionKey: "cmd.auto",
  },
  {
    name: "clear",
    aliases: ["new", "reset"],
    usage: "/clear",
    description: "start a new conversation (aliases /new /reset)",
    descriptionKey: "cmd.clear",
  },
  {
    name: "compact",
    aliases: [],
    usage: "/compact",
    description: "compact context now if above the summarize threshold",
    descriptionKey: "cmd.compact",
  },
  {
    name: "sessions",
    aliases: [],
    usage: "/sessions",
    description: "list saved sessions for this workspace",
    descriptionKey: "cmd.sessions",
  },
  {
    name: "resume",
    aliases: [],
    usage: "/resume <id>",
    description: "switch to a saved session (unique id prefix works)",
    descriptionKey: "cmd.resume",
  },
  {
    name: "mcp",
    aliases: [],
    usage: "/mcp",
    description: "show MCP server status",
    descriptionKey: "cmd.mcp",
  },
  {
    name: "tools",
    aliases: [],
    usage: "/tools",
    description: "list tools and their capabilities",
    descriptionKey: "cmd.tools",
  },
  {
    name: "skill",
    aliases: [],
    usage: "/skill <name> [request]",
    description: "use a skill for this request",
    descriptionKey: "cmd.skill",
  },
  {
    name: "skills",
    aliases: [],
    usage: "/skills",
    description: "list discovered skills",
    descriptionKey: "cmd.skills",
  },
  {
    name: "status",
    aliases: [],
    usage: "/status",
    description: "show effective settings and where each value came from",
    descriptionKey: "cmd.status",
  },
  {
    name: "metrics",
    aliases: [],
    usage: "/metrics",
    description: "show the last run's token, cache, latency, tool, and approval totals",
    descriptionKey: "cmd.metrics",
  },
  {
    name: "config",
    aliases: [],
    usage: "/config [setting]",
    description: "edit and apply user configuration",
    descriptionKey: "cmd.config",
  },
  {
    name: "reload",
    aliases: [],
    usage: "/reload",
    description: "apply edits to ~/.cooper/config.json",
    descriptionKey: "cmd.reload",
  },
  {
    name: "language",
    aliases: ["lang"],
    usage: "/language [auto|zh|en]",
    description: "switch UI language (auto, zh, or en)",
    descriptionKey: "cmd.language",
  },
  {
    name: "rename",
    aliases: [],
    usage: "/rename <title>",
    description: "rename the current session (manual titles are never auto-overwritten)",
    descriptionKey: "cmd.rename",
  },
  {
    name: "exit",
    aliases: [],
    usage: "/exit",
    description: "quit the TUI",
    descriptionKey: "cmd.exit",
  },
] as const satisfies readonly CommandSpec[];

export type BuiltinCommandName = (typeof BUILTIN_COMMANDS)[number]["name"];

export type ParsedCommand<Name extends string> =
  | { kind: "prompt"; text: string }
  | { kind: "command"; name: Name; args: string }
  | { kind: "unknown"; name: string };

export function isSlashInput(input: string): boolean {
  return input.trimStart().startsWith("/");
}

export function parseCommand<Name extends string>(
  input: string,
  commands: readonly CommandSpec<Name>[],
): ParsedCommand<Name> {
  if (!isSlashInput(input)) return { kind: "prompt", text: input };

  const match = /^([^\s]*)(?:\s+([\s\S]*))?$/.exec(input.trim().slice(1));
  const rawName = (match?.[1] ?? "").toLowerCase();
  const spec = commands.find(({ name, aliases }) => name === rawName || aliases.includes(rawName));
  if (!spec) return { kind: "unknown", name: rawName };
  return { kind: "command", name: spec.name, args: (match?.[2] ?? "").trim() };
}

export function filterCommands<Name extends string>(
  input: string,
  commands: readonly CommandSpec<Name>[],
): CommandSpec<Name>[] {
  if (!isSlashInput(input)) return [];
  const token = (/^\S*/.exec(input.trimStart().slice(1))?.[0] ?? "").toLowerCase();
  return commands.filter(
    ({ name, aliases }) => name.startsWith(token) || aliases.some((alias) => alias.startsWith(token)),
  );
}

/** Text after the first slash token, e.g. `/resume abc` → `abc`. */
export function commandArgsOf(input: string): string {
  const match = /^\/\S*(?:\s+([\s\S]*))?$/.exec(input.trim());
  return (match?.[1] ?? "").trim();
}

/** Canonical invocation for a spec, preserving any typed args. */
export function completeCommand(input: string, spec: CommandSpec): string {
  const args = commandArgsOf(input);
  const base = `/${spec.name}`;
  if (args.length > 0) return `${base} ${args}`;
  // Placeholders like `/resume <id>` get a trailing space for the argument.
  return spec.usage.includes("<") ? `${base} ` : base;
}
