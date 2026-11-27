# T4b — wire fs actions into the agent

Reviewer-implemented (integration refactor; not delegated).

## Change

`runAgent` now builds canonical roots once per run. For a tool that declares
`actionOf` and whose roots resolved, the call goes through
`resolveAction()` and `decide()`; every other tool keeps the legacy
`PermissionPolicy` path. This is the explicit bridge described in T4a, and it is
removed when every tool describes its action (T4c).

New path:

1. `resolveAction(tool.actionOf(input), roots)`.
2. `decide(action, actionPreset(policy.preset), [])`.
   - `plan → PRESETS.plan`, `ask → PRESETS.manual`, `auto → PRESETS.acceptEdits`.
3. `deny` returns the decision message; `ask` uses the approver with
   `allowProcessGrant: false`; no approver means deny; `allow` executes.
4. The shell-sandbox project-root check now also covers `fs.write` actions.

## Behavior change

- `auto`/`acceptEdits` writes inside the workspace run without approval.
- `.git/**`, `.cooper/**` writes are denied by the floor.
- `.env*` reads ask; `AGENTS.md` writes ask.
- Writes outside the workspace are denied before approval.
- File tools no longer offer "allow this tool until exit": the approval request
  carries `allowProcessGrant: false`, so the panel hides the option. Standing
  authorization comes from rules in a later ticket.

## Tests

- New: `packages/core/test/agent-actions.test.ts` (8 cases).
- Updated: `apps/cli/test/approval.test.tsx` and
  `apps/cli/test/tool-batch.test.tsx` no longer expect a process grant on a
  file tool; the grant path is still covered through the shell tool.
- Full suite: 299 core + 158 CLI + 31 desktop, all passing.

## Removal condition

Delete the `else` legacy branch in `runAgent`, `policyDeniedMessage`,
`ordinaryWorkspaceEdit`, `reviewShellCommand`, and the `PermissionPolicy`
dependencies once T4c gives `actionOf` to the remaining tools.
