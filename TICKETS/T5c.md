# T5c — the ask resolver (reviewer)

`auto` was never a preset: it was an answer to "who replies when `decide()`
says ask". This ticket adds that layer back, explicitly, without restoring the
old mode.

## Model

`RunAgentOptions.resolver?: (request: ApprovalRequest, action: Action) =>
Promise<"allow" | "deny" | "ask">` (or an equivalent object). It is consulted
only when the decision is `ask` and no session grant covers the action:

1. `decide()` → `deny` → stop. The resolver is never called.
2. `decide()` → `allow` → execute. The resolver is never called.
3. `decide()` → `ask`:
   a. a session grant matches → execute;
   b. else the surface's resolver runs. `allow` → execute, `deny` → deny,
      `ask` → fall through to the human approver (or deny when there is none);
   c. no resolver → human approver (or deny when there is none).

## Reviewer constraints

- **Independent call.** Its own prompt and message list: the action, the
  resource, the preview and the summary. It never sees the conversation's
  intent, and the proposing model cannot answer its own request.
- **Three-state.** Uncertainty returns `ask`, never an implicit allow.
- **Never above `decide()`.** It cannot turn deny/floor/ceiling into allow.
- **Off by default.** Enabled explicitly (`--review` in headless, `/review on`
  in the TUI). The state appears in `/status`.
- **Auditable.** Each reviewer allow/deny is recorded with the action, the
  reason, and the model that produced it, and surfaces in the run transcript.

## Implementation

- Reuse [`shell-review.ts`](../packages/core/src/shell-review.ts) as the first
  resolver: a separate provider call returning allow / deny / ask.
- The resolver signature takes the action, not the whole tool input, so the
  same implementation can cover exec now and other kinds later.
- The TUI keeps its human approver; reviewer is opt-in and composes with it.
- Headless: default resolver is "none" (ask → deny); `--review` installs the
  reviewer. `--allow` / `--allow-exec` rules are independent of it.

## Out of scope

- Per-action reviewer policies (e.g. reviewer only for exec).
- Persisting reviewer decisions as rules.

## Status

Proposed. Blocked on T5b-2 only for the `--review` flag wiring; the resolver
interface itself can land first.
