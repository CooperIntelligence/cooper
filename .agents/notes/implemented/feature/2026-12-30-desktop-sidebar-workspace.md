# Agent Note: Desktop sidebar workspace and session grouping

Status: implemented

## Problem

The sidebar stacked an `Open workspace` button above a loose path line without a label tying them together, conversations were a flat undated list, the new-conversation view offered only a blank composer, and the empty-chat placeholder did not reflect the configured send shortcut.

## Decision

The sidebar shows a `Workspace` section label above one workspace card button displaying the folder basename, the full root path, and a chevron; the whole card calls `openWorkspace`. Conversations are grouped by local calendar day into `Today`, `Yesterday`, and `Earlier` via `groupSessionsByDate` (sorted newest first by `updatedAt`, invalid dates placed in `Earlier`, empty buckets omitted); session item IDs and restore behavior are unchanged.

The new-conversation view shows three starter prompt chips below the composer. Clicking a chip fills `#prompt`, dispatches `input` (updating draft autosave and the send button), and focuses the textarea — it never auto-submits. The empty-chat hint (`#empty-hint`) is derived in `displaySendShortcut` from the configured send shortcut (`Enter`, `Ctrl/⌘+Enter`, or `Shift+Enter`).

## Alternatives considered

**Auto-sending starter prompts on click.** Rejected: sending immediately would start a model run and potentially gated tool calls from a single exploratory click; filling the draft lets the user edit and choose the send action.

**Rolling 24-hour buckets instead of local midnight boundaries.** Rejected: local midnight matches user expectations for `Today` / `Yesterday` labels.

## Consequences

Grouping is purely presentational (no session index or on-disk format changes); pure bucketing is unit-tested in `tool-presentation.test.ts`. Starter chip clicks save through the normal draft path and do not create sessions until sent.

## Related

- [Desktop semantic theme tokens](./2026-12-30-desktop-semantic-theme.md)
