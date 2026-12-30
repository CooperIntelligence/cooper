# Agent Note: Desktop semantic theme tokens

Status: implemented

## Problem

The desktop stylesheet hardcoded hex colors across component rules and referenced font families (`Geist`, `IBM Plex Mono`) that were never bundled or loaded, so typography silently fell back per OS. Action icons were Unicode characters (`⌨`, `↑`) or CSS gradients whose rendering depended on the local font. Dark mode did not exist, while the Windows `titleBarOverlay` color was hardcoded to light grey.

## Decision

Component styles reference semantic CSS custom properties (`--sidebar`, `--paper`, `--surface`, `--text`, `--accent`, `--code`, border, error, warning, and shadow tokens) declared in `:root`, with the dark palette in `@media (prefers-color-scheme: dark)` alongside `color-scheme: dark`. Dark mode follows the OS theme; there is no separate in-app theme switch.

`DESKTOP_CHROME_COLORS` in `apps/desktop/src/theme.ts` owns the titlebar background and symbol colors for Windows, and the main process updates `titleBarOverlay` and the window background on `nativeTheme` `"updated"`. `apps/desktop/test/styles.test.ts` enforces that hex literals only appear in custom-property lines and that `--sidebar` matches `DESKTOP_CHROME_COLORS` in both themes.

Typography uses system font stacks (`Segoe UI Variable Text`/`Segoe UI`/`PingFang SC`/`Microsoft YaHei UI`, and `Cascadia Code`/`Cascadia Mono`/`Consolas`) rather than bundled font files. Interface icons and dropdown chevrons are inline SVGs; no native `<select>` elements remain, and CSP keeps `img-src` at `'self'` and `script-src` at `'self'`. Brand PNGs use a brightness/invert filter in dark mode.

## Alternatives considered

**Bundling Geist/Inter woff2 fonts.** Rejected for this pass: binary font files add package weight and cover only Latin glyphs, leaving Chinese text on a system fallback anyway, whereas Cascadia and Segoe UI Variable already ship with current Windows desktops.

**Manual light/dark toggle persisted in `localStorage`.** Not built: following `prefers-color-scheme` directly avoids an extra preference surface while the desktop UI is being restructured.

**Native `<select>` arrows with `appearance: auto`.** Dropped because native Windows arrows and borders ignore surrounding styling and cannot be colored cleanly for dark mode; native selects were later replaced entirely by the custom `Dropdown` component (see Related), so no `data:` image CSP exception is needed.

## Consequences

Desktop themes track the OS light/dark setting immediately, including popovers, dialogs, and the Windows window chrome. Dark brand marks become monochrome white rather than navy. Future desktop UI changes must style through tokens to pass `styles.test.ts` and should be checked in both color schemes.

## Related

- [Electron Desktop Host](../architecture/2026-11-17-electron-desktop-host.md)
- [Desktop custom dropdowns](./2026-12-30-desktop-custom-dropdowns.md)
