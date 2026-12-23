import { describe, expect, it } from "vitest";
import {
  execAction,
  fileAction,
  mcpAction,
  netAction,
  type Action,
} from "../src/permission/action.js";
import { grantKey, SessionGrants } from "../src/permission/grants.js";

const inside = {
  verdict: "inside" as const,
  canonical: "/ws/src/app.ts",
  root: "/ws",
};

const read = (path: string): Action => fileAction("fs.read", {
  ...inside,
  canonical: `/ws/${path}`,
});
const exec = (command: string): Action =>
  execAction(command, "/ws", { analyzable: true, segments: [command] });

describe("grantKey", () => {
  it("is exact per action and resource", () => {
    expect(grantKey(exec("git status"))).not.toBe(grantKey(exec("git status --short")));
    expect(grantKey(read("a.txt"))).not.toBe(grantKey(read("b.txt")));
    expect(grantKey(mcpAction("github", "create_issue"))).toBe("mcp:github__create_issue");
    expect(grantKey(netAction("https://example.com/x"))).toBe("net:example.com");
    expect(grantKey({ kind: "skill.read", ref: "project:review" })).toBe("skill.read:project:review");
    expect(grantKey({ kind: "skill.read" })).toBe("skill.read:*");
  });

  it("keeps foreground and background grants for the same command apart", () => {
    const background: Action = {
      kind: "exec.background", command: "npm test", cwd: "/ws", analyzable: true, segments: ["npm test"],
    };
    expect(grantKey(background)).toBe("exec.background:npm test");
    expect(grantKey(exec("npm test"))).toBe("exec:npm test");
    expect(grantKey(background)).not.toBe(grantKey(exec("npm test")));
  });

  it("keys job grants by id, with a wildcard for listing", () => {
    expect(grantKey({ kind: "job.read" })).toBe("job.read:*");
    expect(grantKey({ kind: "job.read", job: "job-x" })).toBe("job.read:job-x");
    expect(grantKey({ kind: "job.kill", job: "job-x" })).toBe("job.kill:job-x");
  });
});

describe("SessionGrants", () => {
  it("allows the granted action only", () => {
    const grants = new SessionGrants();
    grants.grant(exec("git status"));
    expect(grants.allows(exec("git status"))).toBe(true);
    expect(grants.allows(exec("git status --short"))).toBe(false);
    expect(grants.allows(read("a.txt"))).toBe(false);
  });

  it("lists keys in sorted order and clears", () => {
    const grants = new SessionGrants();
    grants.grant(exec("npm test"));
    grants.grant(exec("git status"));
    expect(grants.list()).toEqual(["exec:git status", "exec:npm test"]);
    grants.clear();
    expect(grants.list()).toEqual([]);
    expect(grants.allows(exec("git status"))).toBe(false);
  });
});
