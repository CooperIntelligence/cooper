# Agent Note: Desktop process group lifecycle

Status: implemented

## Problem

Desktop trace groups drifted out of sync with run state: group titles flipped between `Process` and `Completed · …`, `lastTraceGroup.live` was never cleared, and `run` events rewrote stale group titles with end-time durations. Reattaching to a running conversation created two adjacent `Process` groups, and finishing an active tool relied on a single `liveTool` slot that could leave orphaned `Running` cards and timers.

## Decision

Contiguous reasoning, tool, and context-note rows share one `<details class="trace-group">`; assistant text and user messages break the group in place so chronological order is preserved. Finished groups always use the stable title `Process` (or `Reasoning` when they contain zero tool rows), with a right-aligned meta string built by `formatProcessSummary` (tool count, failure count when non-zero, duration when at least 1 second).

`finishTraceGroup` clears `traceGroup` and sets `root.open = !forceCollapse && failed > 0`: clean groups collapse to one summary line, while groups with failed, denied, or interrupted tool rows stay expanded and failed tool details auto-open (`tone === "error"`). On `displayState` replay, `activeTool` is attached into the open replay group before any finish step, and only groups that are not the active `traceGroup` are closed, keeping `traceGroup` and DOM `open` state consistent.

Active tools live in a `Map` keyed by `callId`. `tool` and `tool-interrupted` events clear only their matching timer and card, and `showActiveTool` finalizes any pending `liveAnswer` before appending a tool card. Terminal `run` events call `finishTraceGroup()` without mutating already-finished groups.

## Alternatives considered

**Merging every trace item of a turn into one process block regardless of assistant text.** Rejected because moving tool rows across interleaved assistant messages either reorders the transcript or buries intermediate assistant explanations inside a collapsed accordion.

**Auto-collapsing failed groups on completion along with clean ones.** Rejected: failure output is the first thing the user needs to inspect, so failed groups and failed tool details stay expanded until the user closes them.

## Consequences

Completed clean turns read as user message, compact `Process` summary lines, and the assistant answer; opening a saved session starts with historical groups collapsed. Concurrent or out-of-order tool result events update their original card rather than duplicating rows. Summary formatting is unit-tested in `apps/desktop/test/tool-presentation.test.ts`.

## Related

- [Electron Desktop Host](../architecture/2026-11-17-electron-desktop-host.md)
- [Desktop semantic theme tokens](../feature/2026-12-30-desktop-semantic-theme.md)
