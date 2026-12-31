import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useWindowSize } from "ink";
import { editFileTool, writeFileTool, type ApprovalOutcome, type ApprovalRequest } from "@cooper/core";
import { createTranslator, t, type Language } from "@cooper/host/i18n";
import { numericMenuLineCount, useNumericMenu } from "./numeric-menu.js";
import { buildPreviewRows, visiblePreviewText, wrapPreviewText, type PreviewRow } from "./preview.js";

const colors = { add: "green", remove: "red", hunk: "cyan", context: "gray" } as const;

type ApprovalOption = {
  number: string;
  label: string;
  outcome?: ApprovalOutcome;
  confirm?: boolean;
};

function describePreview(request: ApprovalRequest, locale: Language) {
  const { preview, summary, toolName } = request;
  if (preview?.kind === "diff") {
    const diff = buildPreviewRows(preview);
    return {
      title: preview.createsFile ? t(locale, "approval.createFile")
        : toolName === writeFileTool.name ? t(locale, "approval.overwriteFile")
        : t(locale, "approval.editFile"),
      target: `${preview.path} · +${diff.added} −${diff.removed}`,
      rows: diff.rows,
    };
  }
  if (preview?.kind === "command") {
    return {
      title: t(locale, "approval.runCommand"),
      target: `${preview.shell} · cwd: ${preview.cwd}${preview.outbound ? t(locale, "approval.outboundSuffix") : ""}`,
      rows: [
        { text: t(locale, "approval.purposeLine", { text: preview.description }), tone: "context" },
        ...(preview.note ? [{ text: t(locale, "approval.noteLine", { text: preview.note }), tone: "context" as const }] : []),
        ...(request.reviewReason ? [{ text: t(locale, "approval.reviewLine", { text: request.reviewReason }), tone: "context" as const }] : []),
        { text: t(locale, "approval.shellExecutableLine", { text: preview.executable }), tone: "context" },
        { text: preview.command, tone: "hunk" },
      ] satisfies PreviewRow[],
    };
  }
  if (preview?.kind === "text") {
    return { title: preview.title, target: toolName, rows: [{ text: preview.text, tone: "context" }] satisfies PreviewRow[] };
  }
  const reason = preview?.kind === "unavailable" ? ` ${preview.reason}` : "";
  const title = toolName === writeFileTool.name ? t(locale, "approval.writeFile")
    : toolName === editFileTool.name ? t(locale, "approval.editFile")
    : toolName.startsWith("mcp__") ? t(locale, "approval.mcpTool") : t(locale, "approval.runTool");
  const [headline, ...details] = summary.split(/\r?\n/);
  return {
    title,
    target: headline || toolName,
    rows: [
      { text: `${t(locale, "approval.previewUnavailable")}${reason}`, tone: "hunk" },
      ...details.map((text) => ({ text, tone: "context" as const })),
    ] satisfies PreviewRow[],
  };
}

export function ApprovalPanel({ request, onDecision, onInterrupt, locale = "en" }: {
  request: ApprovalRequest;
  onDecision: (decision: ApprovalOutcome) => void;
  onInterrupt: () => void;
  /** UI display language; defaults to English so standalone callers stay deterministic. */
  locale?: Language;
}) {
  const { columns, rows } = useWindowSize();
  const width = Math.max(2, columns - 4);
  const [page, setPage] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [confirmPage, setConfirmPage] = useState(0);
  const [inputReady, setInputReady] = useState(false);
  const canGrantSession = request.allowSessionGrant === true;
  const preview = useMemo(() => describePreview(request, locale), [request, locale]);
  const fullTarget = useMemo(() => wrapPreviewText(preview.target, width), [preview.target, width]);

  const wrappedRows = useMemo(() => {
    const source: PreviewRow[] = confirming
      ? [{ text: t(locale, "approval.confirmGrantHint"), tone: "context" }]
      : preview.rows;
    const body = source.flatMap((row) => wrapPreviewText(row.text, width).map((text) => ({ ...row, text })));
    return fullTarget.length > 1 && !confirming
      ? [...fullTarget.map((text) => ({ text, tone: "context" as const })), ...body]
      : body;
  }, [confirming, fullTarget, locale, preview.rows, width]);
  const options: ApprovalOption[] = confirming
    ? [
        { number: "1", label: t(locale, "approval.confirm"), outcome: "allow-session" as const },
        { number: "3", label: t(locale, "approval.deny"), outcome: "deny" as const },
      ]
    : canGrantSession
      ? [
          { number: "1", label: t(locale, "approval.allowOnce"), outcome: "allow" as const },
          { number: "2", label: t(locale, "approval.allowSessionMore"), confirm: true },
          { number: "3", label: t(locale, "approval.deny"), outcome: "deny" as const },
        ]
      : [
          { number: "1", label: t(locale, "approval.allowOnce"), outcome: "allow" as const },
          { number: "2", label: t(locale, "approval.deny"), outcome: "deny" as const },
        ];
  const changed = request.previewChanged && !confirming;
  const changedTarget = request.preview?.kind === "command" ? t(locale, "approval.cwdLabel") : t(locale, "approval.fileLabel");
  const hint = confirming
    ? t(locale, "approval.keysConfirmBack")
    : t(locale, "approval.keysConfirmDeny");
  const controlLineCount = numericMenuLineCount(options, width, hint);
  // Borders, heading, target, page label and keys stay visible. Keep a spare
  // row so Ink can redraw the live panel without clearing the scrollback.
  const pageSize = Math.max(1, rows - 6 - controlLineCount - (changed ? 1 : 0));
  const pages = Math.max(1, Math.ceil(wrappedRows.length / pageSize));
  const current = Math.min(confirming ? confirmPage : page, pages - 1);
  const pageText = t(locale, "approval.page", { current: current + 1, pages }) +
    (pages > 1 ? ` · ${t(locale, "approval.browse")}` : "");

  const choose = (index: number) => {
    const option = options[index];
    if (!option) return;
    if (option.confirm === true) {
      setConfirming(true);
      setConfirmPage(0);
      return;
    }
    if (option.outcome !== undefined) onDecision(option.outcome);
  };

  const menu = useNumericMenu({
    options,
    width,
    hint,
    onChoose: choose,
    onEscape: () => {
      if (confirming) setConfirming(false);
      else onDecision("deny");
    },
    onInterrupt,
    onBrowse: (direction) => {
      const next = Math.max(0, Math.min(current + direction, pages - 1));
      (confirming ? setConfirmPage : setPage)(next);
    },
  });

  // The frame Ink writes during commit can reach the terminal before this
  // panel's useInput effects attach. Keep the panel invisible for that one
  // render so a key pressed as soon as it appears cannot be lost.
  useEffect(() => {
    setInputReady(true);
  }, []);
  if (!inputReady) return null;

  return (
    <Box width="100%" flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
      <Text bold color="yellow" wrap="truncate-end">
        {confirming ? t(locale, "approval.confirmTitle") : t(locale, "approval.waiting", { title: visiblePreviewText(preview.title) })}
      </Text>
      <Text wrap="truncate-middle">{visiblePreviewText(preview.target).replace(/\n/g, "\\n")}</Text>
      {changed ? <Text color="yellow" wrap="truncate-end">{t(locale, "approval.changedInline", { target: changedTarget })}</Text> : null}
      {wrappedRows.slice(current * pageSize, (current + 1) * pageSize).map((row, index) => (
        <Text key={index} color={colors[row.tone]} wrap="truncate-end">{row.text || " "}</Text>
      ))}
      <Text dimColor wrap="truncate-end">
        {pageText}
      </Text>
      {menu.controls}
    </Box>
  );
}
