# T4c-2b-1b — close three analyzer gaps

Follow-up to T4c-2b-1. Same file, same command; the reviewer added adversarial
tests that the first draft does not satisfy.

## Gaps

1. **Wrappers addressed by path.** `/usr/bin/env git status` must strip to
   `git status`. Compare the wrapper word by its basename (POSIX: after the
   last `/`) instead of the whole word.
2. **cmd variable expansion inside double quotes.** cmd expands `%NAME%` and,
   with delayed expansion, `!NAME!` inside double-quoted strings too. Refuse
   `%` and `!` anywhere in cmd mode, quoted or not. (`^`, `(`, `)` stay
   refused only outside quotes, and `'` stays refused because cmd does not
   quote with it.)
3. **cmd block keywords.** Refuse a segment whose command word is `call`,
   `for`, `if`, `goto`, `setlocal`, or `endlocal`, case-insensitively, the same
   way the other refused commands are matched.

Do not change POSIX or PowerShell behavior, and do not edit the POSIX wrapper
tests: they already pin the current working behavior.

## Allowed files

- `packages/core/src/permission/shell.ts`

## Allowed command

From `packages/core`:

```bash
npx vitest run test/shell-analyzer.test.ts
```

## Done when

`test/shell-analyzer.test.ts` passes, including the wrapper-by-path case and
the quoted/`call`/`for`/`if`/`goto` cmd cases.
