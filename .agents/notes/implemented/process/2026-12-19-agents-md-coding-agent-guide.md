# Agent Note: AGENTS.md as a Working Guide for Coding Agents

Status: implemented

## Problem

The root `AGENTS.md` was a single 137-line document mixing four jobs: repository orientation, executable-behavior rules, process requirements, and a growing list of implementation facts. It duplicated mutable enumerations (for example the old Action list omitted the Git actions already in `action.ts`), gave UI-specific advice the same weight as permission and session invariants, and did not point contributors to the Agent Notes process. A coding agent could read every line and still not know which source wins when docs disagree, or what to do when a requested design conflicts with a listed rule.

## Decision

`AGENTS.md` is now the working agreement for an agent modifying Cooper. It tells the agent what to read for the task, which boundaries must not be broken, how to verify the change, and how to record a decision. It is not the product specification, a design walkthrough, or a mechanism that grants Cooper runtime permissions.

- Start with the relevant authoritative document and current source/tests. Report contradictions instead of choosing a convenient one.
- Keep the 18 numbered rules because code comments and implemented Notes already cite Rules 4, 15, and 16. Group them by concern instead of presenting a flat list. Replace copied action enumerations with a link to `permission/action.ts`.
- State the application boundary explicitly: instructions loaded from a workspace can guide the runtime model but cannot change the host system prompt, approval policy, or permission enforcement.
- Distinguish completion checks for executable changes (`npm run typecheck` and `npm test`) from documentation/Agent-Note changes (`npm run check:notes` and any document-specific check).
- State branch discipline alongside completion checks: `main` is protected by repository rulesets, so agents work on short-lived branches cut from up-to-date `main`, open Pull Requests into `main` following `.github/pull_request_template.md`, and never merge their own PRs unless the user explicitly asks.
- Put the Agent Notes workflow and evidence standard in the guide: a proposed Note needs a concrete proposal, alternatives must be genuine, external behavior needs a primary source at a named version/commit, and proposals must be distinguished from observed facts.
- Require a rule change to be explicit in the same change as the implementation that needs it. A design that conflicts with Rule 1, 8, 10, or any other boundary must amend the rule, docs, and tests rather than silently bypass it.

The numbering is preserved for existing references. This Note supersedes no earlier Note; [the provider-route Note](../../proposed/architecture/2026-11-13-provider-routes-key-the-llm-adapter.md) and [the reasoning-continuation Note](../architecture/2026-11-12-reasoning-continuation-replay.md) still refer to Rules 4, 15, and 16 and those references remain valid.

## Alternatives considered

**Keep the original flat list.** It had the right safety content, but it mixed stable boundaries with drifts in exact types and paths, did not explain precedence or the Agent Notes workflow, and made every task pay equally for TUI-specific and protocol-specific detail. Its stale Action enumeration already demonstrates the maintenance problem.

**Replace the file with links to the detailed docs.** That shortens the always-loaded text but removes the few non-negotiable rules from the place an agent reads before editing, making it easier to violate them without opening the linked document. The guide keeps the boundaries at the point of use and links out for mechanics and rationale.

**Create a separate coding-agent handbook and leave `AGENTS.md` unchanged.** Agents auto-load `AGENTS.md`; a new document would only help if every agent remembered to read it. The standing guide belongs where it is discovered automatically.

## Consequences

- The file is longer than a bare link index because it retains all safety invariants, but it now separates entry points, commands, rules, and the decision-recording workflow.
- Rule numbers remain stable; paths and action kinds that tend to drift are referenced at their owning source instead of recopied.
- The guide now tells contributors that non-trivial work needs an Agent Note. That increases process work but makes the rationale for future changes discoverable.
- This change is documentation only. The code and runtime permission policy are unchanged; the new guidance cannot enforce behavior by itself. Future code changes must align with the named tests and owners.
