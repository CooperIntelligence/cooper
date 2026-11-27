# Permission Rewrite — Ticket Protocol

Current state and the next step: **[HANDOFF.md](HANDOFF.md)**.

This directory is the contract between the reviewer (DeepSeek lead) and the
implementer (Codex). Read this file before every ticket.

## Target architecture (what we are building)

The current mode enum (`plan` / `ask` / `auto`) and `Tool.capabilities` are
being replaced by three independent questions:

| Question | Module | Answer |
| --- | --- | --- |
| 1. May this action happen at all? | `permission/contain.ts` + preset ceiling | `inside` / `outside` / `unknown` |
| 2. Did the user already say yes? | `permission/rules.ts` | ordered rule table on disk |
| 3. Should we ask now? | `permission/preset.ts` | four presets, pure data |

One decision function:

```ts
decide(action, preset, rules): { effect: "allow" | "ask" | "deny", by, rule? }
```

Rules:

- `Action` comes from the tool after parsing its input: `fs.read` / `fs.write`
  carry a canonical path plus a containment verdict; `exec` carries the raw
  command and its parsed segments; `net` carries a URL host; `mcp` carries
  `server__tool`.
- The model never produces an action or a resource string. Tools do.
- `contain()` is the only real boundary, and it applies to file actions only.
  `exec`, `net`, and `mcp` have no boundary without an OS sandbox.
- A missing OS sandbox may only make the system **ask more**, never allow more.
- Presets are data: `plan`, `manual`, `acceptEdits`, `dontAsk`, plus
  `sandboxed` when a real sandbox exists. There is no `auto` preset.
- A built-in floor runs after the rules and may only tighten (`allow` → `ask`
  or `deny`), never loosen.

## Ticket protocol

1. One ticket = one module or one mechanical change. Never more than three
   files, never a refactor across modules.
2. The reviewer writes the acceptance tests. The implementer **must not modify
   tests**, and must not "fix" a test to make it pass.
3. The implementer may run exactly the command named in the ticket's
   `Allowed command` section. No other commands, no installs, no formatters.
4. Touch only the files listed under `Allowed files`. If another file needs a
   change, stop and say so instead of editing it.
5. Report back with: files changed, command output, anything the ticket did not
   specify. The reviewer verifies independently.
6. Keep names and comments in English. Chinese documentation is written by the
   reviewer, not by the implementer.

## Ticket index

| Ticket | Scope | State |
| --- | --- | --- |
| T0 | Retire old permission rules in `AGENTS.md` | done (reviewer) |
| T1 | `permission/contain.ts` | done |
| T2 | `permission/action.ts` + per-tool `actionOf` | done |
| T3 | `permission/rules.ts`, `floor.ts`, `preset.ts`, `decide.ts` | done |
| T4a | `actionOf` for fs tools + `resolveAction` | done |
| T4b | Wire fs actions into `agent.ts` (temporary legacy bridge) | done |
| T4c-1 | Scope-aware skills: `scope:name` refs, ambiguity, source, dedupe | done |
| T4c-2a-1 | `skill.read` / `mcp.read` kinds, presets, `decide()` read-only | done |
| T4c-2a-2 | `actionOf` for `load_skill`, `web_fetch`, `web_search` | done |
| T4c-2a-3 | MCP `actionOf`; agent `actionOf` error handling, read-only recovery | done |
| T4c-2b-1 | Hand-written fail-closed shell analyzer | done |
| T4c-2b-2 | `shell.actionOf`, exec analysis, sandbox precondition | done |
| T4c-2b-3 | Delete the legacy agent branch; fail closed for untyped tools | done |
| T5a-1 | `RunAgentOptions.rules`, `local` source, exec ` *` matching | done |
| T5a-2 | Rule file parser and merger (user / local / project) | done |
| T5a-3 | Rule loader, host wiring, rules take effect | done |
| T5b-1 | Session grants in memory; approval shows "allow for this session" | done |
| T5b-2 | Headless flags, banner, exit code 2 | pending |
| T5c | Ask resolver carried by the Auto mode (reviewer, default off) | done |
| T5c-2 | Extend the reviewer to `net` and `mcp` asks | pending |
| T6 | Host wiring: remove `auto`, migrate sessions, repair the copy | pending |
| T7 | Docs, delete `permissions.ts` (keep `shell-review.ts`), archive notes | pending |

## Known environment notes

- `codex exec -s workspace-write` fails with `orchestrator_helper_exit_nonzero`
  because `~/.codex/config.toml` selects the legacy `elevated` Windows sandbox,
  whose command-runner cannot start on this machine (access denied on
  `C:\Users\Default`). Pass `-c windows.sandbox="mxc"` to use the MXC backend,
  which works. `-s danger-full-access` is the fallback if MXC cannot write.
- `subagent_codex` is unusable on this machine. The plugin pins Codex 0.153.4,
  which only accepts `windows.sandbox = "elevated" | "unelevated"`; with the
  `mxc` value it fails `thread/start` with `unknown variant mxc`, and the two
  values it does accept both fail here (elevated: command-runner access denied
  on `C:\Users\Default`; unelevated: process creation denied). Do not use it.
  Reported upstream: https://github.com/deepseek-ai/deepseek-harness/discussions/14373
- `subagent_claude_code` works and can read the repository. Use it for
  read-only review, not for edits until an edit probe passes.
- The reviewer always runs the tests independently; never accept the
  implementer's test report as evidence.

## Invariants the reviewer will test after every ticket

1. `npm run typecheck` passes.
2. `npm test` passes.
3. With no matching rule, `exec` / `net` / `mcp` never resolve to `allow`.
4. The floor can only tighten a decision.
5. `contain()` returns `unknown` rather than guessing.
