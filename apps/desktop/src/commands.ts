import { modelTierNames, type ModelTier } from "@cooper/core/model-selection";
import { BUILTIN_COMMANDS, type CommandSpec } from "@cooper/host/commands";

const desktopCommandNames = ["help", "plan", "ask", "accept-edits", "auto", "clear", "sessions", "resume", "status", "config"] as const;
export type DesktopCommandName = (typeof desktopCommandNames)[number] | ModelTier;
type BuiltinCommand = (typeof BUILTIN_COMMANDS)[number];

function supportsCommand(spec: BuiltinCommand): spec is Extract<BuiltinCommand, { name: Exclude<DesktopCommandName, ModelTier> }> {
  return desktopCommandNames.some((name) => name === spec.name);
}

const builtinDesktopCommands = BUILTIN_COMMANDS.filter(supportsCommand).map((spec): CommandSpec<DesktopCommandName> => {
  switch (spec.name) {
    case "help":
      return { ...spec, description: "show available commands" };
    case "sessions":
      return { ...spec, description: "open the conversations sidebar" };
    case "status":
      return { ...spec, description: "show the current workspace, conversation, model, and mode" };
    case "config":
      return { ...spec, usage: "/config", description: "open model settings" };
    default:
      return spec;
  }
});

const tierCommands: readonly CommandSpec<DesktopCommandName>[] = (Object.keys(modelTierNames) as ModelTier[]).map((tier) => ({
  name: tier,
  aliases: [],
  usage: `/${tier}`,
  description: `switch to ${modelTierNames[tier]} model tier`,
}));

export const DESKTOP_COMMANDS: readonly CommandSpec<DesktopCommandName>[] = [...builtinDesktopCommands, ...tierCommands];
