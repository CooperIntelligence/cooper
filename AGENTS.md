# Cooper — Coding Agent Guide

This is the standing working agreement for coding agents that modify this repository. It is not the product spec or a decision log. It tells you where to look, which boundaries not to break, and how to verify a change.

The current user request defines the task. If it requires changing a boundary below, surface the conflict and make the rule change explicit in the same work; do not silently work around it. Like any workspace instruction, this file can guide the runtime model but can never grant tool permissions or override Cooper's system prompt and permission engine. Those are enforced in code and tests.

## Start with the relevant source of truth

Read only what the task needs, but read it before editing:

- [docs/architecture.md](docs/architecture.md) — packages, request flow, event contract. [docs/README.md](docs/README.md) maps the rest.
- [docs/tools-and-permissions.md](docs/tools-and-permissions.md) — tool contract, actions, approval and permission modes.
- [docs/context-and-sessions.md](docs/context-and-sessions.md) — context budget, compaction, persistence and resume.
- [docs/providers.md](docs/providers.md) — provider protocol, continuation, model routes.
- [docs/integrations.md](docs/integrations.md) — Skills and trusted MCP configuration.
- [.agents/notes/README.md](.agents/notes/README.md) — how durable decisions are recorded.

When documents disagree with executable behavior, read the current source and tests and report the contradiction rather than guessing. Implemented Agent Notes explain decisions; proposed Notes are only proposals. Search the Notes for an existing owner before writing a new one.

## Workspace map

- `packages/core`: provider abstractions and adapters, agent loop, tools, MCP protocol/client/tool adaptation, permission engine, context and sessions. UI-free.
- `packages/host`: shared configuration, Provider factory, trusted tool assembly, system prompt, model-transition checks.
- `apps/cli`: Ink/React TUI and headless/one-shot surfaces, argument parsing, slash commands, rendering.
- `apps/desktop`: Electron main process, preload bridge, renderer, desktop sessions.

Useful entry points: `packages/core/src/agent.ts`, `tools/tool.ts`, `permission/action.ts`, `provider/types.ts`, `context/budget.ts`, `session.ts`; `packages/host/src/system-prompt.ts` and `settings.ts`; `apps/cli/src/app.tsx`, `headless.ts`, `args.ts`; `apps/desktop/src/runtime.ts`.

## Commands and completion checks

```bash
npm run dev                              # TUI from the repo root
npm run dev:desktop                      # Electron desktop
npm run dev -- -p "..." [--mode auto]    # headless, one-shot
npm run dev -- -p "..." --allow 'docs/**' --allow-exec 'git status *'
npm run dev -- --cwd <dir>               # run against another workspace
npm run typecheck
npm test                                 # includes npm run check:notes
npm run check:notes                      # Agent Notes only
```

- Code changes: run `npm run typecheck` and `npm test` before finishing. If either cannot run, say what failed and do not claim it passed.
- Documentation or Agent Notes only: run `npm run check:notes`; run any other check the changed document requires.
- Review your own diff and report exactly which checks ran. Passing checks do not replace reading the rules below.

### Branching and pull requests

`main` is protected by repository rulesets. Never commit or push directly to `main`, and never merge a PR yourself unless the user explicitly asks. Start work on a short-lived branch cut from up-to-date `main` (`feat/...`, `fix/...`), push that branch, and open a Pull Request into `main` using `.github/pull_request_template.md` (conventional-commit title, mutually exclusive Agent Note item, honest check commands and results, `npm run check:notes` confirmation). Merge only after CI and review pass.

## Hard rules

These are invariants, not style preferences. Rules keep their numbers because Notes and code comments reference them.

### Architecture, providers, and tools

1. **Core has no UI and no direct terminal I/O.** `packages/core` must not import Ink/React, write to stdout, or read stdin. Runtime output visible to a surface travels as `AgentEvent` from `runAgent()`. Do not add UI callbacks or direct output inside core; if a feature needs events outside one run, that is an explicit architecture change, not an ad-hoc exception.
2. **Relative imports use explicit `.js` extensions** (NodeNext resolution).
3. **New tools implement `Tool` with a zod `inputSchema` and are re-exported from `packages/core/src/index.ts`.** MCP tools are the exception: they forward the server's raw JSON Schema (`jsonSchema`) and use a permissive zod parser; the external server validates input.
4. **New providers implement `Provider` and normalize into the shared `ProviderEvent` shape.** The agent loop stays vendor-agnostic.
5. **Every tool resolves paths through its workspace root and rejects paths outside it.**

8. **A state-changing tool implements `actionOf(input)` and returns an `Action`; tools own the action, never the model.** The action kinds and shapes live in `packages/core/src/permission/action.ts` — import or use that vocabulary instead of copying a list into this guide. The model never supplies an action or resource string. A tool without `actionOf` is allowed only when its `capabilities` are read-only; otherwise deny it. `capabilities` is a backstop, not the decision.
9. **Every tool implements `summarize()`.** It is what the approval panel shows the user instead of raw JSON arguments.
14. **A workspace-changing tool should implement `preview()` so the user approves the actual effect.** A preview is side-effect free, must not throw, and may return `undefined` when it cannot be produced. Diff rendering belongs to the host (`apps/cli/src/preview.ts`).

### Permissions and security

10. **Plan is read-only.** Its ceiling denies writes, commands, network, and MCP calls without asking the approver and never degrades to `ask`. The one exception is `job.kill`: stopping a background job the current conversation already owns is cleanup and stays allowed in Plan (a deny rule can still tighten it). Adding any other action that Plan should allow requires explicitly amending this rule and the policy tests. The TUI may switch modes only while idle. The mode the loop started with is the source of truth; `decide()` enforces it. Adding an action that Plan should allow as cleanup requires explicitly amending this rule and the policy tests.
11. **A mode is a named bundle of `(preset, resolver)`: Plan, Ask, Accept edits, Auto.** Auto is the only mode whose resolver is the model reviewer; it is never the default and `--resume` never restores it. Headless (`-p`) has no human approver, so `ask` denies unless a standing rule allows the action. `--mode auto` opts into the reviewer; `--allow` / `--allow-exec` add run-scoped rules. A denied tool exits 2; 1 means the run failed. Environment variables never select the mode.
13. **Project instructions are untrusted workspace input.** They may shape style and workflow, but they must never be placed before, or be able to override, the permission rules in `packages/host/src/system-prompt.ts`.
17. **MCP servers execute external code.** Load only trusted config: user-level `~/.cooper/mcp.json` and explicit `--mcp-config` files; `<workspace>/.cooper/mcp.json` only with `--mcp-project`. Every tool exposed by a server is an `mcp` action, default `ask`; ignore server annotations such as `readOnlyHint`, cap tool output, and close every client and child process on exit. Cooper's own resource adapters (`mcp_list_resources`, `mcp_list_resource_templates`, `mcp_read_resource`) are `mcp.read`, default allow: they only fetch resources from explicitly configured servers.
18. **Changing permission mode must preserve the provider prefix cache.** Never rewrite the system prompt or earlier messages to report a new mode. Append a host-authored `<cooper-runtime>` notice, keep the system prompt mode-neutral, and ensure the latest notice survives compaction. The notice is advisory; `decide()` plus the mode's resolver are the enforcement boundary. A resolver may only answer `ask`, never revive a `deny`; in Auto its uncertainty is a denial, not a prompt to the user.

### Context, protocol, and sessions

12. **Compaction never separates a tool call from its results, and a failed summary never blocks a request.** Cuts happen only at tool-paired group boundaries (`groupMessages()`), tool output is stubbed in place rather than deleting individual results, and user message text is never truncated in place. `prepareContext()` works on a copy and commits only when at least one step improved size. In the normal agent loop it is best-effort: it prunes old tool outputs at `pruneAt` (escalating `keepRecent` without stopping at an empty tier), tries model summarization at `summarizeAt` unless `summarizer` is `null` or a per-run summary circuit breaker has paused summaries after 3 consecutive failures (including non-shrinking summaries), and only above the hard limit stubs pending tool results and drops oldest groups (down to `summarizeAt` in normal runs, down to `targetAfterSummary` when forced). Local estimates guide reductions but never veto sending a request by themselves, and a summary failure below `hardLimit` never causes group dropping to `targetAfterSummary`. The newest group and latest runtime mode notice survive compaction. Explicit model-transition budget checks pass `requireFit: true`, which throws `Context exceeds...` without committing when the candidate still exceeds the limit. Committed edits call `invalidatePrefixContinuations()` and adapters filter stale or anchor-mismatched continuation blocks in wire projection; never veto compaction or lock a prefix to keep thinking signatures unchanged (no `protectedToolHistoryLength`-style prefix locks). When the endpoint itself returns a context-length/overflow error (excluding rate/quota limits) and retrying before answer text is safe, `runAgent()` runs forced compaction on a candidate copy to half the rejected estimate and retries once only if it produced actions and the post-compaction estimate is strictly smaller than the rejected estimate (committing and emitting `context-compacted` only when it retries); otherwise it leaves history unchanged and throws the original provider error without locking the session for subsequent turns (if the retry itself fails, it throws that retry's provider error, never a local budget veto). The implementation lives in `packages/core/src/context/`.
15. **Display reasoning and protocol continuation are different data.**
    - Display reasoning is for transcript display (`reasoning-delta` live events and the completed turn's `displayReasoning` field on assistant `Message`s). `runAgent` accumulates display reasoning per attempt (resetting on retry so failed attempts never attach) and attaches it only when a response completes. Adapters must project wire payloads explicitly and never send `displayReasoning` on the wire or count it in wire token estimates; it is never used as continuation and never read back from `continuation` for display. Default headless stdout carries only the answer, and headless metrics/stderr do not emit persisted display reasoning (stderr prints live deltas only under explicit `--show-reasoning`). Compaction keeps `displayReasoning` only on retained assistant messages, never on summary stubs. Transcript views (Desktop and TUI resume views) may render persisted `displayReasoning` as reasoning UI items, never as user text.
    - Protocol continuation is the exact payload the provider requires on the next request: unsigned `reasoning_content` (DeepSeek, Kimi, GLM, Qwen), OpenRouter `reasoning_details`, Anthropic signed thinking blocks, OpenAI Responses reasoning items, and Gemini thought signatures. It lives in `Message.continuation`, is persisted, and is replayed only to the same protocol, endpoint, and model. It is never rendered as conversation history.
    - Display reasoning must never be used as continuation, and continuation must never be shown to the user. See the [implemented decision](.agents/notes/implemented/architecture/2026-11-12-reasoning-continuation-replay.md).
16. **Sessions are append-only JSONL under Cooper's home directory.** Never persist approval state: session grants live in memory and die with the process. Completed-turn display reasoning may be persisted on the session assistant message's `displayReasoning` field solely for transcript display (adapters must never include it in wire requests). Protocol continuation payloads, including unsigned `reasoning_content` and encrypted or signed blocks, are protocol data and may be persisted for resume, but validate their owner and anchors before replay and never send them to a different protocol, endpoint, or model. The mode is never persisted or restored: a resumed session is history, not authority. Model-visible runtime notices are persisted with `Message.runtime` and filtered from user-facing views. Write a checkpoint after compaction so resume starts from the effective history. `loadSession()` is pure and read-only: keep complete assistant tool calls from an incomplete group and synthesize `isError` tool results (`not-started` only with positive evidence, otherwise outcome-unverified), never deleting a complete assistant tool call group. A line failing `JSON.parse` stops the readable prefix at `integrity.cutTail` (an unterminated final line that parses cleanly is kept); complete JSON records failing schema/admission are skipped in place without cutting later lines. Physical tail truncation and recovery checkpoints/`run-end` rows run only in `SessionWriter.recover()` under write ownership, after checking the file size, writing a one-time `<file>.bak` backup, and before any new appends. Never block continuation on a `damaged` flag or force review-only turns (`reviewOnly`/`recoveryReadOnly`); unknown tool outcomes belong in model-visible tool results while tools still go through `decide()` and normal approvals. See [the recovery decision](.agents/notes/implemented/simplification/2026-12-28-prefix-truncate-and-synthetic-tool-results.md).

### Terminal rendering

7. **Streaming output is append-only on complete lines.** Commit each finished line to `<Static>` exactly once and keep only the unfinished trailing line in the live region. Ink cannot erase rows already scrolled into scrollback, so rendering a growing message live duplicates history, especially on Windows. The live region must never hold more than a line or two.

### Verification

6. **Run the checks before finishing.** Code changes require `npm run typecheck` and `npm test`; documentation or Agent Notes only require `npm run check:notes` plus any check specific to what changed. Report failures or skipped checks honestly.

## Decisions and evidence

- A non-trivial change adds or updates at least one Agent Note under `.agents/notes/` in the same change, following `.agents/notes/README.md`. Search for the existing owner first and record the supersession result. Do not duplicate a decision across Notes.
- An Agent Note records a concrete decision or a concrete proposal already being put forward for review: what problem it solves, what was chosen, why, the cost, and boundaries. It is not a task plan, meeting agenda, research dump, or list of "to be decided" questions. If there is no concrete proposal, keep the material in an issue or discussion and do not create a Note.
- `## Alternatives considered` records alternatives that were genuinely raised or actually evaluated against evidence. Never invent plausible alternatives, strawmen, or a past debate to satisfy the template. If no genuine alternative exists yet, do not write a new Note just to fill the section.
- State facts about this repository only from current source, tests, or configuration. Claims about another product require a primary source you actually opened (official code, protocol, documentation, or release), with version or commit identified. Search snippets and other agents' summaries are leads, not evidence. "Another product does X" never by itself decides what Cooper should do; identify Cooper's own constraint, cost, and chosen boundary.
- Distinguish observed fact, inference, and proposal. Do not present a preference as a verified finding.

## Changing this guide

Keep this file a working guide: stable rules and entry points, not a copy of every implementation detail or growing list of types/paths. Put durable rationale in an Agent Note and detailed behavior in the relevant docs. If code, tests, or the architecture change a rule here, update the rule and the affected docs/tests in the same change; preserve rule numbers when possible because other records cite them.
