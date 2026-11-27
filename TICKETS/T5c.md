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
   b. else the mode's resolver runs. In Auto the reviewer is the **only**
      decision maker: `allow` → execute, everything else (including `ask`) →
      deny. The question never bounces back to the user.
   c. Ask / Accept edits use the human approver; a headless Ask has nobody and
      denies.

## Reviewer constraints

- **Independent call.** Its own prompt and message list: the action, the
  resource, the preview and the summary. It never sees the conversation's
  intent, and the proposing model cannot answer its own request.
- **Uncertainty is denial.** The reviewer may return `ask` internally, but Auto
  converts it to `deny`; the user is never re-prompted, or Auto would not solve
  the problem it exists for.
- **Never above `decide()`.** It cannot turn deny/floor/ceiling into allow.
- **Denials explain themselves; allows do not.** The reason travels with the
  denial; an allow needs no justification.
- **Model:** `config.json` `reviewModel`, defaulting to the conversation model;
  this is where a purpose-trained auto-review model would plug in.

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

Implemented for shell. `permission/ask.ts` defines the resolver, Auto installs
`createShellReviewer`, and uncertainty denies. `net` / `mcp` are not reviewed
yet, so Auto denies their `ask` — extending the reviewer to those actions is
T5c-2.
