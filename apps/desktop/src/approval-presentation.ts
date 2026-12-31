import { t, type Language } from "@cooper/host/i18n";
import type { ApprovalCommandPreview, ApprovalDiffLine } from "./ipc.js";

export type ApprovalBadge = {
  text: string;
  tone: "add" | "remove" | "warning" | "muted";
};

export function diffStat(diffLines: readonly ApprovalDiffLine[] | undefined): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diffLines ?? []) {
    if (line.kind === "add") added += 1;
    else if (line.kind === "remove") removed += 1;
  }
  return { added, removed };
}

export function approvalBadges(input: {
  previewKind?: string;
  diffLines?: readonly ApprovalDiffLine[];
  commandPreview?: ApprovalCommandPreview;
}, locale: Language = "en"): ApprovalBadge[] {
  if (input.previewKind === "diff") {
    const { added, removed } = diffStat(input.diffLines);
    return [
      { text: `+${added}`, tone: "add" },
      { text: `−${removed}`, tone: "remove" },
    ];
  }
  if (input.previewKind === "command" && input.commandPreview) {
    const badges: ApprovalBadge[] = [{ text: input.commandPreview.shell, tone: "muted" }];
    if (input.commandPreview.outbound) badges.push({ text: t(locale, "approval.outboundBadge"), tone: "warning" });
    return badges;
  }
  return [];
}
