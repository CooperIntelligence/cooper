import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Action } from "../src/permission/action.js";
import { execAction, fileAction, mcpAction, netAction } from "../src/permission/action.js";
import type { Containment } from "../src/permission/contain.js";
import { decide } from "../src/permission/decide.js";
import { PRESETS } from "../src/permission/preset.js";
import type { Rule } from "../src/permission/rules.js";

const root = path.join(os.tmpdir(), "cooper-decide");

const inside = (rel: string): Containment => ({
  verdict: "inside",
  canonical: path.join(root, rel),
  root,
});

const outside: Containment = {
  verdict: "outside",
  canonical: path.join(os.tmpdir(), "elsewhere", "secret.txt"),
};

const read = (rel: string): Action => fileAction("fs.read", inside(rel));
const write = (rel: string): Action => fileAction("fs.write", inside(rel));
const writeOutside = (): Action => fileAction("fs.write", outside);
const exec = (command: string, segments: string[], analyzable = true): Action =>
  execAction(command, root, { analyzable, segments });
const net = (url: string): Action => netAction(url);
const mcp = (server: string, tool: string): Action => mcpAction(server, tool);

const rule = (
  action: Rule["action"],
  resource: string,
  effect: Rule["effect"],
  source: Rule["source"] = "user",
): Rule => ({ action, resource, effect, source });

describe("ceiling", () => {
  it("allows reads inside the workspace in plan", () => {
    expect(decide(read("src/app.ts"), PRESETS.plan, [])).toEqual({
      effect: "allow",
      by: "fallback",
    });
  });

  it("denies writes in plan before any rule is consulted", () => {
    const allow: Rule = rule("fs.write", "**", "allow");
    expect(decide(write("src/app.ts"), PRESETS.plan, [allow])).toEqual({
      effect: "deny",
      by: "ceiling",
    });
  });

  it("denies commands in plan", () => {
    expect(decide(exec("git status", ["git status"]), PRESETS.plan, []).effect).toBe("deny");
  });

  it("denies reads outside the workspace in every preset", () => {
    const outsideRead = fileAction("fs.read", outside);
    for (const preset of Object.values(PRESETS)) {
      expect(decide(outsideRead, preset, []).effect).toBe("deny");
    }
  });

  it("denies writes outside the workspace in acceptEdits", () => {
    expect(decide(writeOutside(), PRESETS.acceptEdits, []).effect).toBe("deny");
  });
});

describe("fallbacks", () => {
  it("asks for a workspace write in manual", () => {
    expect(decide(write("src/app.ts"), PRESETS.manual, [])).toEqual({
      effect: "ask",
      by: "fallback",
    });
  });

  it("allows a workspace write in acceptEdits", () => {
    expect(decide(write("src/app.ts"), PRESETS.acceptEdits, []).effect).toBe("allow");
  });

  it("denies a workspace write in dontAsk unless a rule allows it", () => {
    expect(decide(write("src/app.ts"), PRESETS.dontAsk, []).effect).toBe("deny");
    const allow: Rule = rule("fs.write", "src/**", "allow");
    expect(decide(write("src/app.ts"), PRESETS.dontAsk, [allow]).effect).toBe("allow");
  });
});

describe("rules", () => {
  it("lets the last matching rule win", () => {
    const rules = [rule("fs.write", "**", "ask"), rule("fs.write", "src/**", "allow")];
    const decision = decide(write("src/app.ts"), PRESETS.manual, rules);
    expect(decision.effect).toBe("allow");
    expect(decision.by).toBe("rule");
    expect(decision.rule?.resource).toBe("src/**");
  });

  it("matches a bare filename at any depth", () => {
    const allow: Rule = rule("fs.read", "*.log", "allow");
    expect(decide(read("logs/app.log"), PRESETS.manual, [allow]).effect).toBe("allow");
  });

  it("does not let a narrow .env allow rule bypass the floor", () => {
    const allow: Rule = rule("fs.read", "*.env", "allow");
    expect(decide(read("config/.env"), PRESETS.manual, [allow]).effect).toBe("ask");
  });
});

describe("floor", () => {
  it("denies writes into .git even in acceptEdits", () => {
    const decision = decide(write(".git/config"), PRESETS.acceptEdits, []);
    expect(decision.effect).toBe("deny");
    expect(decision.by).toBe("floor");
  });

  it("asks before rewriting AGENTS.md", () => {
    const decision = decide(write("AGENTS.md"), PRESETS.acceptEdits, []);
    expect(decision.effect).toBe("ask");
    expect(decision.by).toBe("floor");
  });

  it("cannot be loosened by a matching allow rule", () => {
    const allow: Rule = rule("fs.read", "**", "allow");
    const decision = decide(read(".env"), PRESETS.manual, [allow]);
    expect(decision.effect).toBe("ask");
    expect(decision.by).toBe("floor");
  });
});

describe("exec", () => {
  it("allows a command when every segment is allowed", () => {
    const rules = [
      rule("exec", "git status*", "allow"),
      rule("exec", "npm test*", "allow"),
    ];
    const action = exec("git status --short && npm test", ["git status --short", "npm test"]);
    expect(decide(action, PRESETS.manual, rules).effect).toBe("allow");
  });

  it("asks when any segment has no allow rule", () => {
    const rules = [rule("exec", "git status*", "allow")];
    const action = exec("git status --short && npm test", ["git status --short", "npm test"]);
    expect(decide(action, PRESETS.manual, rules).effect).toBe("ask");
  });

  it("denies when any segment matches a deny rule", () => {
    const rules = [rule("exec", "git status*", "allow"), rule("exec", "rm *", "deny")];
    const action = exec("git status --short && rm -rf /", ["git status --short", "rm -rf /"]);
    expect(decide(action, PRESETS.manual, rules).effect).toBe("deny");
  });

  it("asks for an unanalyzable command", () => {
    const action = exec('node -e "x"', [], false);
    expect(decide(action, PRESETS.manual, []).effect).toBe("ask");
  });

  it("never lets a rule grant an unanalyzable command", () => {
    const allow = rule("exec", "node -e*", "allow");
    const action = exec('node -e "x"', [], false);
    expect(decide(action, PRESETS.manual, [allow]).effect).toBe("ask");
  });

  it("still denies an unanalyzable command that matches a deny rule", () => {
    const deny = rule("exec", "node -e*", "deny");
    const action = exec('node -e "x"', [], false);
    expect(decide(action, PRESETS.manual, [deny]).effect).toBe("deny");
  });

  it("matches a trailing star against the bare command", () => {
    const allow = rule("exec", "git status *", "allow");
    expect(decide(exec("git status", ["git status"]), PRESETS.manual, [allow]).effect).toBe("allow");
    expect(decide(exec("git status --short", ["git status --short"]), PRESETS.manual, [allow]).effect)
      .toBe("allow");
    expect(decide(exec("git push", ["git push"]), PRESETS.manual, [allow]).effect).toBe("ask");
  });
});

describe("read-only actions", () => {
  const skill = (ref: string): Action => ({ kind: "skill.read", ref });
  const browse: Action = { kind: "skill.read" };
  const resource = (server: string): Action => ({ kind: "mcp.read", server });

  it("allows a skill read in every preset, including plan and dontAsk", () => {
    for (const preset of Object.values(PRESETS)) {
      expect(decide(skill("project:review"), preset, [])).toEqual({
        effect: "allow",
        by: "fallback",
      });
      expect(decide(browse, preset, [])).toEqual({ effect: "allow", by: "fallback" });
    }
  });

  it("allows an MCP resource read in every preset", () => {
    for (const preset of Object.values(PRESETS)) {
      expect(decide(resource("docs"), preset, [])).toEqual({
        effect: "allow",
        by: "fallback",
      });
    }
  });

  it("still denies an MCP tool call in plan", () => {
    expect(decide(mcp("github", "create_issue"), PRESETS.plan, []).effect).toBe("deny");
  });

  it("denies a skill ref matched by a rule", () => {
    const deny = rule("skill.read", "user:*", "deny");
    expect(decide(skill("user:global"), PRESETS.manual, [deny]).effect).toBe("deny");
    expect(decide(skill("project:review"), PRESETS.manual, [deny]).effect).toBe("allow");
  });

  it("matches skill rules on the ref only, not the bundled file", () => {
    const deny = rule("skill.read", "user:*", "deny");
    const action: Action = { kind: "skill.read", ref: "user:global", file: "notes.md" };
    expect(decide(action, PRESETS.manual, [deny]).effect).toBe("deny");
  });

  it("matches MCP resource rules on the server", () => {
    const deny = rule("mcp.read", "docs", "deny");
    expect(decide(resource("docs"), PRESETS.manual, [deny]).effect).toBe("deny");
    expect(decide(resource("github"), PRESETS.manual, [deny]).effect).toBe("allow");
  });

  it("addresses a catalog browse as the wildcard resource", () => {
    const deny = rule("skill.read", "*", "deny");
    expect(decide(browse, PRESETS.manual, [deny]).effect).toBe("deny");
  });

  it("lets a deny rule tighten a plan read", () => {
    const deny = rule("skill.read", "user:*", "deny");
    expect(decide(skill("user:global"), PRESETS.plan, [deny]).effect).toBe("deny");
  });
});

describe("net and mcp", () => {
  it("allows an allowlisted host and asks otherwise", () => {
    const allow = rule("net", "*.npmjs.org", "allow");
    expect(decide(net("https://registry.npmjs.org/x"), PRESETS.manual, [allow]).effect).toBe("allow");
    expect(decide(net("https://example.com"), PRESETS.manual, [allow]).effect).toBe("ask");
  });

  it("allows an allowlisted MCP tool and asks otherwise", () => {
    const allow = rule("mcp", "github__create_issue", "allow");
    expect(decide(mcp("github", "create_issue"), PRESETS.manual, [allow]).effect).toBe("allow");
    expect(decide(mcp("github", "delete_repo"), PRESETS.manual, [allow]).effect).toBe("ask");
  });
});

describe("background jobs", () => {
  const execBackground = (command: string, segments: string[], analyzable = true): Action => ({
    kind: "exec.background",
    command,
    cwd: root,
    analyzable,
    segments,
  });
  const jobRead = (job?: string): Action => ({ kind: "job.read", ...(job === undefined ? {} : { job }) });
  const jobKill = (job: string): Action => ({ kind: "job.kill", job });

  it("denies background launches in plan before any rule is consulted", () => {
    const allow: Rule = rule("exec.background", "**", "allow");
    expect(decide(execBackground("npm test", ["npm test"]), PRESETS.plan, [allow])).toEqual({
      effect: "deny",
      by: "ceiling",
    });
  });

  it("keeps foreground and background command rules separate", () => {
    // An allow for the foreground command must not authorize the same
    // command as a long-running background job.
    const allowForeground: Rule = rule("exec", "npm test*", "allow");
    expect(decide(execBackground("npm test", ["npm test"]), PRESETS.manual, [allowForeground]).effect)
      .toBe("ask");
    const allowBackground: Rule = rule("exec.background", "npm test*", "allow");
    expect(decide(execBackground("npm test", ["npm test"]), PRESETS.manual, [allowBackground]).effect)
      .toBe("allow");
  });

  it("asks for a background launch in manual and acceptEdits, denies in dontAsk", () => {
    expect(decide(execBackground("npm test", ["npm test"]), PRESETS.manual, []).effect).toBe("ask");
    expect(decide(execBackground("npm test", ["npm test"]), PRESETS.acceptEdits, []).effect).toBe("ask");
    expect(decide(execBackground("npm test", ["npm test"]), PRESETS.dontAsk, []).effect).toBe("deny");
  });

  it("never lets a rule grant an unanalyzable background command", () => {
    const allow = rule("exec.background", "node -e*", "allow");
    expect(decide(execBackground('node -e "x"', [], false), PRESETS.manual, [allow]).effect).toBe("ask");
    const deny = rule("exec.background", "node -e*", "deny");
    expect(decide(execBackground('node -e "x"', [], false), PRESETS.manual, [deny]).effect).toBe("deny");
  });

  it("allows reading and listing own jobs in every preset, including plan", () => {
    for (const preset of Object.values(PRESETS)) {
      expect(decide(jobRead(), preset, [])).toEqual({ effect: "allow", by: "fallback" });
      expect(decide(jobRead("job-x"), preset, [])).toEqual({ effect: "allow", by: "fallback" });
    }
  });

  it("allows stopping own jobs in plan — the one ceiling exception", () => {
    // Rule 10: plan is read-only, with job.kill as the narrow cleanup
    // exception. A deny rule can still tighten it.
    expect(decide(jobKill("job-x"), PRESETS.plan, [])).toEqual({ effect: "allow", by: "fallback" });
    const deny = rule("job.kill", "*", "deny");
    expect(decide(jobKill("job-x"), PRESETS.plan, [deny]).effect).toBe("deny");
  });

  it("matches job rules on the job id", () => {
    const deny = rule("job.kill", "job-x", "deny");
    expect(decide(jobKill("job-x"), PRESETS.manual, [deny]).effect).toBe("deny");
    expect(decide(jobKill("job-y"), PRESETS.manual, [deny]).effect).toBe("allow");
  });
});

describe("git", () => {
  const gitRead = (operation: string): Action => ({ kind: "git.read", operation });
  const gitWrite = (operation: string): Action => ({ kind: "git.write", operation });
  const gitHooks = (): Action => ({ kind: "git.hooks", operation: "hook_install" });

  it("allows git reads in plan but denies writes and hook installs", () => {
    expect(decide(gitRead("status"), PRESETS.plan, []).effect).toBe("allow");
    expect(decide(gitWrite("commit"), PRESETS.plan, []).effect).toBe("deny");
    expect(decide(gitHooks(), PRESETS.plan, []).effect).toBe("deny");
  });

  it("asks for commits in manual and acceptEdits, and denies them in dontAsk", () => {
    expect(decide(gitWrite("commit"), PRESETS.manual, []).effect).toBe("ask");
    expect(decide(gitWrite("commit"), PRESETS.acceptEdits, []).effect).toBe("ask");
    expect(decide(gitWrite("commit"), PRESETS.dontAsk, []).effect).toBe("deny");
  });

  it("matches a rule on the git operation", () => {
    const allow = rule("git.write", "commit", "allow");
    expect(decide(gitWrite("commit"), PRESETS.manual, [allow]).effect).toBe("allow");
    expect(decide(gitWrite("add"), PRESETS.manual, [allow]).effect).toBe("ask");
  });

  it("asks for hook installs and lets a rule tighten them", () => {
    expect(decide(gitHooks(), PRESETS.manual, []).effect).toBe("ask");
    const deny = rule("git.hooks", "hook_install", "deny");
    expect(decide(gitHooks(), PRESETS.manual, [deny]).effect).toBe("deny");
  });
});
