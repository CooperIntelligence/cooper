# Agent Note: Desktop structured approval previews

Status: implemented

## Problem

Desktop approvals rendered every preview as monochrome plain text inside a single `<pre>`: diffs had no add/remove coloring or line numbers and wrapped long lines out of alignment. Approval focus sat on the `<section tabindex="-1">`, so pressing `Enter` did nothing, and `Stop` (abort the run) looked interchangeable with `Deny` (reject this call). An empty `<p id="session-grant-note">` was also unhidden on session-grant approvals.

## Decision

`DesktopRuntime.describeApproval` keeps emitting the existing `preview` string for compatibility and also attaches `previewKind` (`"diff" | "command" | "text"`), `diffLines` (with `hunk`/`add`/`remove`/`context` kinds, clean line text without trailing EOL symbols, and `oldLine`/`newLine` numbers), and `commandPreview` (shell, cwd, outbound flag, command, purpose, optional note and reviewer reason). These fields travel on `ApprovalEvent` and in `DesktopState.approval` for reattachment; all are optional so older mock/state objects remain valid.

The renderer builds preview DOM with `createElement` and `textContent` (never `innerHTML` for file or command content). Diffs render two line-number gutters, full-width row backgrounds from semantic `--diff-add-*`/`--diff-remove-*`/`--diff-hunk-*` tokens, non-wrapping lines inside a horizontally scrolling container, and header `+N`/`−M` stat badges. Commands render purpose and notes as readable prose with a shell/cwd meta line and one monospace command block, plus shell and `Outbound network` badges (`approvalBadges` in `approval-presentation.ts`). The composer stays hidden during approvals because `DesktopRuntime.setMode` and `submit` both call `requireIdle()`.

Keyboard behavior avoids single-letter `y`/`n` hotkeys: on open, focus goes to `Approve`, `Enter` approves unless focus is on another button or form control (and always approves with `Ctrl/⌘+Enter` outside form controls), and `Esc` denies — or backs out of session-grant confirmation first if that step is showing.

## Alternatives considered

**Keeping composer mode controls interactive during approval.** Rejected after verifying `setMode` throws on non-idle state; switching permission modes mid-run is already disallowed by the runtime.

**Single-letter `y`/`n`/`a` approval shortcuts.** Rejected to stay consistent with the existing decision against IME-breaking single-key approval hotkeys.

**Parsing the plain `preview` string back into diff rows in the renderer.** Dropped in favor of structured fields from the runtime so hunk headers and line numbers are exact rather than re-parsed.

## Consequences

Approval diffs and commands are scannable in both light and dark themes without altering the approval IPC contract (`approve(id, outcome)` outcomes are unchanged). Plain-text fallbacks and `preview` strings still work for legacy or mock events. Pure badge/stat helpers are covered by `approval-presentation.test.ts`, and runtime preview shape is asserted in `runtime.test.ts`.

## Related

- [Electron Desktop Host](../architecture/2026-11-17-electron-desktop-host.md)
- [Desktop process group lifecycle](../bug-fix/2026-12-30-desktop-process-grouping.md)
