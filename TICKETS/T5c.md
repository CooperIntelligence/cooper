# T5c — the ask resolver, carried by the mode

`auto` was never a preset: it was the answer to "who replies when `decide()`
says ask". This ticket adds that layer back. The resolver is **part of the
mode**, not a separate switch: the user picks one mode, and the mode decides
both the default effect and who answers `ask`.

## Modes and their resolver

| Mode | Preset | Resolver |
| --- | --- | --- |
| Plan | `plan` | none (ask never happens; denies) |
| Ask | `manual` | the user |
| Accept edits | `acceptEdits` | the user |
| Auto | `acceptEdits` | the reviewer |
| (headless) Ask | `manual` | none → `ask` denies |
| (headless) Auto | `acceptEdits` | the reviewer |

- Selecting Auto (`/auto`, `--mode auto`, the desktop selector) is the only
  way to start the reviewer. There is no `/review`, no `--review`, and no
  hidden default.
- Auto is never restored by `--resume`; the process starts in its default mode.
- `dontAsk` stays an internal preset for rule-driven runs, not a UI mode.

## Consultation order

The resolver is consulted only when the decision is `ask` and no session grant
covers the action:

1. `decide()` → `deny` → stop. The resolver is never called.
2. `decide()` → `allow` → execute. The resolver is never called.
3. `decide()` → `ask`:
   a. a session grant matches → execute;
   b. else the mode's resolver runs. `allow` → execute, `deny` → deny,
      `ask` → fall through to the human approver (or deny when there is none);
   c. no resolver (Ask in headless) → deny.

## Reviewer constraints

- **Independent call.** Its own prompt and message list: the action, the
  resource, the preview and the summary. It never sees the conversation's
  intent, and the proposing model cannot answer its own request.
- **Three-state.** Uncertainty returns `ask`, never an implicit allow.
- **Never above `decide()`.** It cannot turn deny/floor/ceiling into allow.
- **Auditable.** Each reviewer allow/deny records the action, the reason and
  the model, and appears in the run transcript.

## Implementation

- Reuse [`shell-review.ts`](../packages/core/src/shell-review.ts) as the first
  reviewer: a separate provider call returning allow / deny / ask.
- `RunAgentOptions.resolver` is a function the host installs from the mode; the
  agent consults it in the `ask` branch described above.
- The TUI keeps its human approver for Ask / Accept edits; Auto installs the
  reviewer instead.
- Headless `--mode auto` installs the reviewer; `--allow` / `--allow-exec`
  rules stay orthogonal.

## Out of scope

- Per-action reviewer policies (e.g. reviewer only for exec).
- Persisting reviewer decisions as rules.
- More than the four modes above.

## Status

Proposed. The resolver interface can land before T5b-2; the headless flag
wiring depends on it.
