# Cooper — Agent Guidelines

> **Permission rewrite in progress (started 2026-11-27).**
> `packages/core/src/permissions.ts` is being replaced by
> `packages/core/src/permission/` (`contain`, `action`, `rules`, `preset`,
> `floor`, `decide`). Until the migration completes, the permission clauses in
> hard rules 8, 10, 11, 14, 16, 17 and 18 below are suspended; follow
> `TICKETS/README.md` instead. Do not add new `capabilities`, `plan/ask/auto`
> mode branches, or new `PermissionPolicy` dependencies. Remove this block when
> T7 lands.

## Stack

- TypeScript, Node.js 22.12.0+, npm workspaces
- `apps/cli`: Ink 8 + React 19 TUI
- `apps/desktop`: Electron desktop app
- `packages/host`: shared Node.js host setup
- `packages/core`: provider abstraction, agent loop, tools

## Layout

- `packages/core/src/provider/` — `Provider` interface and adapters (OpenAI-compatible, Anthropic)
- `packages/core/src/tools/` — tool interface and implementations
- `packages/core/src/mcp/` — MCP config, client, resource tools, and tool adapter
- `packages/core/src/agent.ts` — the agent loop and approval hook
- `packages/core/src/permissions.ts` — presets, tool capabilities, fail-closed decisions
- `packages/core/src/runtime-notice.ts` — host-authored permission-mode notices
- `packages/core/src/context/` — token estimation and compaction
- `packages/core/src/instructions.ts` — COOPER.md / AGENTS.md loading
- `packages/core/src/session.ts` — append-only session files and `--resume`
- `apps/cli/src/` — surfaces only: `app.tsx` (TUI), `headless.ts` (one-shot),
  `args.ts`, `commands.ts` (TUI slash commands), `stream-lines.ts`, `session-view.ts`
- `apps/desktop/src/` — Electron main process, preload bridge, renderer, desktop sessions
- `packages/host/src/` — configuration, Provider factory, trusted MCP tool assembly,
  system prompt, model transition checks

## Hard rules

1. `packages/core` must not import Ink/React, write to stdout, or read stdin.
   UI-facing output travels as `AgentEvent` from `runAgent()`.
2. Relative imports use explicit `.js` extensions (NodeNext resolution).
3. New tools implement the `Tool` type with a zod `inputSchema`, and are
   re-exported through `packages/core/src/index.ts`. MCP tools are the
   exception: they forward the server's raw JSON Schema (`jsonSchema`) and use
   a permissive zod parser, with the external server validating input.
4. New providers implement `Provider` and normalize into the shared
   `ProviderEvent` shape; the agent loop must stay vendor-agnostic.
5. Tools must resolve every path through their workspace root and reject
   paths outside it.
6. Run `npm run typecheck` and `npm test` before finishing any change.
7. Streaming output must be append-only on complete lines: commit each
   finished line to `<Static>` exactly once, and keep only the unfinished
   trailing line in the live region. Ink cannot erase rows that already
   scrolled into scrollback, so rendering the whole growing message live
   duplicates content in terminal history (especially on Windows). The live
   region must never hold more than a line or two.
8. Every tool must declare `capabilities` (`read` / `write` / `execute` /
   `network`). Writes, commands, and web requests are approval-gated by
   `PermissionPolicy`. Network tools support single-call approval in `ask`.
   The agent loop must never execute a gated tool without an explicit allow
   outcome.
   Missing capabilities are treated as dangerous.
9. Implement `summarize()` on every tool — it is what the user sees in the
   approval panel instead of raw JSON arguments.
10. `plan` mode is enforced by `PermissionPolicy`: it denies every
    write/execute/network tool without consulting the approver, and never silently
    downgrades to `ask`. The TUI may switch the preset at runtime only while
    idle; the policy instance the loop holds is the source of truth.
11. Headless (`-p`) runs have no approver and must fail closed: build a
    non-interactive policy where `ask` denies gated tools. Only `auto` allows
    them; never default headless to `auto`. Resuming a session never restores
    `auto` implicitly. A new process requires explicit `--mode auto`;
    an idle TUI can also switch via `/auto`. Config defaults accept only
    `plan` or `ask`, and environment variables do not select the mode.
    `system-prompt.ts` describes the permission mechanism from the same policy
    instance the loop enforces; the current mode itself travels in a runtime
    notice (rule 18).
12. Context compaction lives in `packages/core/src/context/`. It must never
    separate an `assistant` tool call from its `tool` results — compact only
    at `groupMessages()` boundaries, stub tool output in place instead of
    deleting messages, and guarantee that `prepareContext()` returns with the
    estimate under the hard limit (truncation has no model dependency).
    Never let a failed summary block a request: fall through to truncation.
13. Project instructions are untrusted input from the workspace. They may
    shape style and workflow, but they must never be placed before, or be able
    to override, the permission rules in `system-prompt.ts`.
14. Tools that change the workspace should implement `preview()` so the user
    approves the actual effect, not a summary. A preview must be side-effect
    free, must not throw, and may return `undefined` when it cannot be
    produced. Diff rendering lives in the host (`apps/cli/src/preview.ts`).
15. Display reasoning and protocol continuation are different data.
    - Display reasoning (`reasoning-delta`) is ephemeral: never in `messages`,
      session files, or headless stdout. Headless stdout carries only the answer.
    - Protocol continuation is the exact payload the provider requires on the
      next request: unsigned `reasoning_content` (DeepSeek, Kimi, GLM, Qwen),
      OpenRouter `reasoning_details`, Anthropic signed thinking blocks,
      OpenAI Responses reasoning items, and Gemini thought signatures.
      It lives in `Message.continuation`, is persisted, and is replayed only to
      the same protocol / endpoint / model. It is never rendered as
      conversation history.
    - Display reasoning must never be used as continuation, and continuation
      must never be shown to the user.
16. Session files are append-only JSONL under Cooper's home directory. Never
    persist user-facing display reasoning or in-session "always allow" state.
    Protocol continuation payloads — including unsigned `reasoning_content` and
    encrypted or signed blocks — are protocol data and may be persisted so a
    resumed session can replay them. Validate their owner and anchors before
    replay; never send a payload to a different protocol, endpoint, or model.
    The effective permission preset is persisted as a `policy` record;
    model-visible runtime notices are persisted with `Message.runtime` and
    filtered from user-facing views.
    Write a checkpoint after compaction so resume starts from the effective
    history, and repair an incomplete trailing tool-call group on load instead
    of replaying it (the chat protocol requires every call to have its results).
17. MCP servers execute external code. Load only trusted config: the
    user-level `~/.cooper/mcp.json` and explicit `--mcp-config` files;
    `<workspace>/.cooper/mcp.json` only with `--mcp-project`. Treat every tool
    exposed by an MCP server as `execute` (ignore server annotations such as
    `readOnlyHint`), cap tool output, and close every client and child process
    on exit. Cooper's own resource adapters (`mcp_list_resources`,
    `mcp_list_resource_templates`, `mcp_read_resource`) are `read`: they only
    fetch read-only resources from explicitly configured servers, never run
    server tools.
18. Permission mode changes must preserve the provider prefix cache: never
    rewrite the system prompt or earlier messages to report a new mode. Append
    a host-authored `<cooper-runtime>` notice, keep the system prompt
    mode-neutral, and ensure the latest notice survives compaction. The notice
    is advisory; `PermissionPolicy` remains the enforcement boundary.

## Commands

```bash
npm run dev                              # start the TUI from the repo root
npm run dev:desktop                      # start Electron from the repo root
npm run dev -- -p "..." [--mode auto]    # headless, one-shot
npm run dev -- --cwd <dir>               # run against another workspace
npm run typecheck
npm test
```
