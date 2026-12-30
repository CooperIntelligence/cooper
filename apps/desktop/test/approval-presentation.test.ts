import { describe, expect, it } from "vitest";
import { approvalBadges, diffStat } from "../src/approval-presentation.js";

describe("approval presentation", () => {
  it("counts added and removed diff lines without counting hunk headers or context", () => {
    const stat = diffStat([
      { kind: "hunk", text: "@@ -1,3 +1,4 @@" },
      { kind: "context", text: "a", oldLine: 1, newLine: 1 },
      { kind: "remove", text: "b", oldLine: 2 },
      { kind: "add", text: "b2", newLine: 2 },
      { kind: "add", text: "c", newLine: 3 },
    ]);
    expect(stat).toEqual({ added: 2, removed: 1 });
    expect(diffStat(undefined)).toEqual({ added: 0, removed: 0 });
  });

  it("builds diff stat badges and command shell/outbound badges", () => {
    expect(approvalBadges({ previewKind: "diff", diffLines: [{ kind: "add", text: "x" }] }))
      .toEqual([{ text: "+1", tone: "add" }, { text: "−0", tone: "remove" }]);
    expect(approvalBadges({
      previewKind: "command",
      commandPreview: { shell: "powershell", cwd: "D:\\repo", outbound: true, command: "git status", purpose: "check" },
    })).toEqual([
      { text: "powershell", tone: "muted" },
      { text: "Outbound network", tone: "warning" },
    ]);
    expect(approvalBadges({ previewKind: "text" })).toEqual([]);
  });
});
