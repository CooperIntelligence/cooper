# Agent Note: Desktop status banners, command menu footer, and code blocks

Status: implemented

## Problem

In the composer footer, transient run status (`Running tool…`, `Reconnecting…`) sat directly beside the model label in one grey text run. An `in-use` or lock-unavailable conversation stacked a status banner on top of a read-only composer box. Run-status banners shared one neutral grey style for failures, warnings, and notices alike. The slash command menu had no keyboard hint footer, and assistant code blocks had no language label or way to copy without selecting text by hand.

## Decision

`#activity` is a separate flex item outside `.composer-readouts` (model label / tier selector), shown only when non-empty with a pulsing dot (`prefers-reduced-motion` disables the animation); `.composer-readouts` stays right-aligned via `margin-left: auto`.

When `isReadOnly()` (`in-use` or lock-unavailable `read-only`), the composer is hidden and a single `#run-status` banner is shown with a sidebar switching hint and the `Refresh` button. `#run-status` carries `data-tone` (`error` for failed/interrupted, `warning` for in-use/read-only/limit-reached, `neutral` otherwise); `Continue` is a primary button and `Refresh` is secondary.

`#command-menu` is now an outer wrapper containing `#command-menu-list` (`role="listbox"`) and a pinned `.command-menu-footer` with keycap hints. `bindCommandMenu` manages the list and mirrors its `hidden` state onto the wrapper, and `aria-controls` on `#prompt` points to `command-menu-list`. Menus with zero matches still close completely so `Enter` is never swallowed.

Assistant code blocks are wrapped by `renderAssistantMarkdown` into a `.code-block` container with a header (language label from `codeLanguageLabel` and a `Copy` button) and the `<pre>`. Copy uses a delegated click handler on `#messages` and calls `DesktopApi.copyText` over a new validated IPC channel `cooper:copy` (`main.ts` returns Electron `clipboard.writeText`, which is Promise-based in Electron 45 so IPC resolves only after the write completes), rather than browser clipboard APIs blocked by the deny-all permission handler.

## Alternatives considered

**Allowing browser `navigator.clipboard.writeText` by relaxing `setPermissionRequestHandler`.** Rejected: routing only `cooper:copy` through main-process IPC with a type/length check avoids broadening renderer browser permissions.

**Keeping a read-only composer visible under the `in-use` banner so slash commands still work.** Dropped: `submit` and `setMode` reject during busy sessions anyway, and two stacked grey boxes obscured the single useful action (`Refresh`); the sidebar `+` button and conversation list remain available for switching.

## Consequences

Model selection and transient activity never collide horizontally. `in-use` conversations present one action-oriented banner instead of two boxes. Failed runs stand out in error colors with an obvious `Continue` action. Code copy works regardless of renderer clipboard permissions; the `DesktopApi` surface gains `copyText(text: string): Promise<void>`.

## Related

- [Desktop semantic theme tokens](./2026-12-30-desktop-semantic-theme.md)
- [Electron Desktop Host](../architecture/2026-11-17-electron-desktop-host.md)
