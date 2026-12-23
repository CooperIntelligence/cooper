import { isReadOnlyAction, type Action, type ActionKind, type ExecAction } from "./action.js";
import { FLOOR } from "./floor.js";
import type { Preset } from "./preset.js";
import { matchResource, type Effect, type Rule } from "./rules.js";

export type Decision = {
  effect: Effect;
  by: "ceiling" | "rule" | "fallback" | "floor";
  rule?: Rule;
};

const severity: Record<Effect, number> = { allow: 0, ask: 1, deny: 2 };

function decideResource(kind: ActionKind, resource: string, fallback: Effect, rules: readonly Rule[]): Decision {
  let decision: Decision = { effect: fallback, by: "fallback" };
  for (const rule of rules) {
    if (rule.action === kind && matchResource(kind, rule.resource, resource)) {
      decision = { effect: rule.effect, by: "rule", rule };
    }
  }

  for (const rule of FLOOR) {
    if (rule.action !== kind || severity[rule.effect] <= severity[decision.effect] ||
        !matchResource(kind, rule.resource, resource)) {
      continue;
    }
    decision = { effect: rule.effect, by: "floor", rule };
  }
  return decision;
}

function decideExec(
  kind: "exec" | "exec.background",
  action: ExecAction,
  fallback: Effect,
  rules: readonly Rule[],
): Decision {
  if (action.analyzable) {
    let strictest: Decision | undefined;
    for (const segment of action.segments) {
      const decision = decideResource(kind, segment, fallback, rules);
      if (!strictest || severity[decision.effect] > severity[strictest.effect]) {
        strictest = decision;
      }
    }
    if (strictest) return strictest;
  }

  const matchesDeny = (rule: Rule) =>
    rule.action === kind && rule.effect === "deny" && matchResource(kind, rule.resource, action.command);
  const floor = FLOOR.find(matchesDeny);
  if (floor) return { effect: "deny", by: "floor", rule: floor };
  const rule = rules.findLast(matchesDeny);
  if (rule) return { effect: "deny", by: "rule", rule };
  return { effect: "ask", by: "fallback" };
}

export function decide(action: Action, preset: Preset, rules: readonly Rule[]): Decision {
  const kind = action.kind;
  // job.kill is the one deliberate exception: stopping a job this conversation
  // already owns is cleanup, allowed even under the read-only plan ceiling.
  if (!isReadOnlyAction(kind) && kind !== "job.kill" && preset.ceiling !== "workspace") {
    return { effect: "deny", by: "ceiling" };
  }

  const fallback = preset.fallback[kind];
  switch (kind) {
    case "fs.read":
    case "fs.write":
      if (action.containment.verdict !== "inside") return { effect: "deny", by: "ceiling" };
      return decideResource(kind, action.path, fallback, rules);
    case "exec":
    case "exec.background":
      return decideExec(kind, action, fallback, rules);
    case "job.read":
    case "job.kill":
      return decideResource(kind, action.job ?? "*", fallback, rules);
    case "net":
      return decideResource(kind, action.host, fallback, rules);
    case "mcp":
      return decideResource(kind, `${action.server}__${action.tool}`, fallback, rules);
    case "skill.read":
      return decideResource(kind, action.ref ?? "*", fallback, rules);
    case "mcp.read":
      return decideResource(kind, action.server, fallback, rules);
    case "git.read":
    case "git.write":
    case "git.net":
    case "git.hooks":
      return decideResource(kind, action.operation, fallback, rules);
  }
}
