import React, { useMemo, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import { editFileTool, writeFileTool, type ApprovalOutcome, type ApprovalRequest } from "@cooper/core";
import { buildPreviewRows, visiblePreviewText, wrapPreviewText, type PreviewRow } from "./preview.js";

const colors = { add: "green", remove: "red", hunk: "cyan", context: "gray" } as const;

type ApprovalOption = {
  number: string;
  label: string;
  outcome?: ApprovalOutcome;
  confirm?: boolean;
};

function describePreview(request: ApprovalRequest) {
  const { preview, summary, toolName } = request;
  if (preview?.kind === "diff") {
    const diff = buildPreviewRows(preview);
    return {
      title: preview.createsFile ? "Create file" : toolName === writeFileTool.name ? "Overwrite file" : "Edit file",
      target: `${preview.path} · +${diff.added} −${diff.removed}`,
      rows: diff.rows,
    };
  }
  if (preview?.kind === "command") {
    return {
      title: "Run command",
      target: `${preview.shell} · cwd: ${preview.cwd}${preview.outbound ? " · outbound network enabled" : ""}`,
      rows: [
        { text: `Purpose: ${preview.description}`, tone: "context" },
        ...(request.reviewReason ? [{ text: `Review: ${request.reviewReason}`, tone: "context" as const }] : []),
        { text: `Shell executable: ${preview.executable}`, tone: "context" },
        { text: preview.command, tone: "hunk" },
      ] satisfies PreviewRow[],
    };
  }
  if (preview?.kind === "text") {
    return { title: preview.title, target: toolName, rows: [{ text: preview.text, tone: "context" }] satisfies PreviewRow[] };
  }
  const reason = preview?.kind === "unavailable" ? ` ${preview.reason}` : "";
  const title = toolName === writeFileTool.name ? "Write file"
    : toolName === editFileTool.name ? "Edit file"
    : toolName.startsWith("mcp__") ? "MCP tool" : "Run tool";
  const [headline, ...details] = summary.split(/\r?\n/);
  return {
    title,
    target: headline || toolName,
    rows: [
      { text: `Effect preview unavailable.${reason}`, tone: "hunk" },
      ...details.map((text) => ({ text, tone: "context" as const })),
    ] satisfies PreviewRow[],
  };
}

export function ApprovalPanel({ request, onDecision, onInterrupt }: {
  request: ApprovalRequest;
  onDecision: (decision: ApprovalOutcome) => void;
  onInterrupt: () => void;
}) {
  const { columns, rows } = useWindowSize();
  const width = Math.max(2, columns - 4);
  const [page, setPage] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [confirmPage, setConfirmPage] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const canGrantSession = request.allowSessionGrant === true;
  const preview = useMemo(() => describePreview(request), [request]);
  const fullTarget = useMemo(() => wrapPreviewText(preview.target, width), [preview.target, width]);

  const wrappedRows = useMemo(() => {
    const source: PreviewRow[] = confirming
      ? [
          { text: "Allow this call and identical calls for the rest of this session. Nothing is saved to disk.", tone: "context" },
        ]
      : preview.rows;
    const body = source.flatMap((row) => wrapPreviewText(row.text, width).map((text) => ({ ...row, text })));
    return fullTarget.length > 1 && !confirming
      ? [...fullTarget.map((text) => ({ text, tone: "context" as const })), ...body]
      : body;
  }, [confirming, fullTarget, preview.rows, request.toolName, width]);
  const options: ApprovalOption[] = confirming
    ? [
        { number: "1", label: "Confirm", outcome: "allow-session" as const },
        { number: "2", label: "Deny", outcome: "deny" as const },
      ]
    : canGrantSession
      ? [
          { number: "1", label: "Allow once", outcome: "allow" as const },
          { number: "2", label: "Allow for this session…", confirm: true },
          { number: "3", label: "Deny", outcome: "deny" as const },
        ]
      : [
          { number: "1", label: "Allow once", outcome: "allow" as const },
          { number: "2", label: "Deny", outcome: "deny" as const },
        ];
  const controls = [
    ...options.flatMap((option, index) => wrapPreviewText(
      `${selected === index ? "> " : "  "}${option.number} ${option.label}`,
      width,
    ).map((text) => ({ text, selected: selected === index }))),
    ...wrapPreviewText(
      confirming
        ? "↑↓ Select · Enter Confirm (after selection) · Esc Back"
        : "↑↓ Select · Enter Confirm (after selection) · Esc Deny",
      width,
    ).map((text) => ({ text, selected: false })),
  ];
  const changed = request.previewChanged && !confirming;
  const changedTarget = request.preview?.kind === "command" ? "Working directory" : "File";
  // Borders, heading, target, page label and keys stay visible. Keep a spare
  // row so Ink can redraw the live panel without clearing the scrollback.
  const pageSize = Math.max(1, rows - 6 - controls.length - (changed ? 1 : 0));
  const pages = Math.max(1, Math.ceil(wrappedRows.length / pageSize));
  const current = Math.min(confirming ? confirmPage : page, pages - 1);

  const choose = (index: number) => {
    const option = options[index];
    if (!option) return;
    if (option.confirm === true) {
      setConfirming(true);
      setConfirmPage(0);
      setSelected(null);
      return;
    }
    if (option.outcome !== undefined) onDecision(option.outcome);
  };

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      onInterrupt();
      return;
    }
    if ((key.ctrl || key.meta) && !key.escape) return;
    if (key.leftArrow || key.rightArrow) {
      const next = Math.max(0, Math.min(current + (key.leftArrow ? -1 : 1), pages - 1));
      (confirming ? setConfirmPage : setPage)(next);
    } else if (key.escape && confirming) {
      setConfirming(false);
      setSelected(null);
    } else if (key.escape) {
      onDecision("deny");
    } else if (key.upArrow || key.downArrow) {
      setSelected((currentSelection) => {
        if (currentSelection === null) return key.upArrow ? options.length - 1 : 0;
        const delta = key.upArrow ? -1 : 1;
        return (currentSelection + delta + options.length) % options.length;
      });
    } else if (key.tab && !key.ctrl && !key.meta) {
      setSelected((currentSelection) =>
        currentSelection === null ? 0 : (currentSelection + 1) % options.length);
    } else if (key.return && input.length === 1 && selected !== null) {
      choose(selected);
    } else if (input.length === 1 && !key.ctrl && !key.meta) {
      const index = options.findIndex((option) => option.number === input);
      if (index >= 0) choose(index);
    }
  });

  return (
    <Box width="100%" flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
      <Text bold color="yellow" wrap="truncate-end">
        {confirming ? "Confirm tool permission" : `Waiting for approval · ${visiblePreviewText(preview.title)}`}
      </Text>
      <Text wrap="truncate-middle">{visiblePreviewText(preview.target).replace(/\n/g, "\\n")}</Text>
      {changed ? <Text color="yellow" wrap="truncate-end">{changedTarget} changed. Review the updated preview.</Text> : null}
      {wrappedRows.slice(current * pageSize, (current + 1) * pageSize).map((row, index) => (
        <Text key={index} color={colors[row.tone]} wrap="truncate-end">{row.text || " "}</Text>
      ))}
      <Text dimColor wrap="truncate-end">
        {`Page ${current + 1}/${pages}${pages > 1 ? " · ←/→ Browse" : ""}`}
      </Text>
      {controls.map((line, index) => (
        <Text
          key={index}
          color={line.selected ? "cyan" : undefined}
          dimColor={!line.selected}
          bold={line.selected}
          wrap="truncate-end"
        >
          {line.text}
        </Text>
      ))}
    </Box>
  );
}
