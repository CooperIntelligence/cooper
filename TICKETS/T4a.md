# T4a — tool actions

Connect the file tools to the new action model. No behavior change: nothing in
`agent.ts` or the hosts uses this yet.

## Allowed files

- `packages/core/src/permission/action.ts`
- `packages/core/src/tools/tool.ts`
- `packages/core/src/tools/fs.ts`

Do not modify any other file, including the test.

## Contract

`packages/core/test/action-of.test.ts` is authoritative. Read it first.

## action.ts additions

```ts
import type { CanonicalRoots } from "./contain.js";

export type ToolAction =
  | { kind: "fs.read" | "fs.write"; path: string }
  | { kind: "exec"; command: string; cwd?: string }
  | { kind: "net"; url: string }
  | { kind: "mcp"; server: string; tool: string };

export function resolveAction(input: ToolAction, roots: CanonicalRoots): Promise<Action>;
```

`resolveAction`:

- `fs.*`: `fileAction(input.kind, await contain(roots, input.path))`.
- `exec`: `execAction(input.command, input.cwd ?? roots.workspace, { analyzable: false, segments: [] })`.
  The shell analyzer is a later ticket; an exec action built here must not claim
  to be analyzable.
- `net`: `netAction(input.url)`.
- `mcp`: `mcpAction(input.server, input.tool)`.

## tool.ts addition

Add one optional member to `Tool`:

```ts
actionOf?(input: z.infer<S>): ToolAction;
```

Import the type from `../permission/action.js`. Do not touch `capabilities`,
`preview`, or `execute`.

## fs.ts additions

Add `actionOf` to exactly three tools:

- `readFileTool` → `{ kind: "fs.read", path: input.path }`
- `writeFileTool` → `{ kind: "fs.write", path: input.path }`
- `editFileTool` → `{ kind: "fs.write", path: input.path }`

No other file tool changes. `list_dir` and `grep` stay without `actionOf` for
now.

## Allowed command

From `packages/core`:

    npx vitest run test/action-of.test.ts

## Forbidden

- Editing the test or any file outside the three listed.
- Changing existing tool behavior, `capabilities`, `preview`, or `execute`.
- Running other commands, installing packages, or touching git history.
- Adding dependencies.
