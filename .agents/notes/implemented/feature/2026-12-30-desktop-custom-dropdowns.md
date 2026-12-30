# Agent Note: Desktop custom dropdowns

Status: implemented

## Problem

Even after styling the closed `<select>` control, Chromium's native `<select>` popup could not be styled: it opened as a square-cornered OS list with a solid bright-blue selected row, a heavy native focus outline, and a right edge jutting to the window boundary over surrounding content. The user rejected this look as unfinished.

## Decision

All four former `<select>` controls (`#mode`, `#model-tier`, `#send-shortcut`, `#setup-protocol`) are custom `Dropdown` instances (`apps/desktop/src/dropdown.ts`) built from a `<button type="button">` trigger and a `popover` listbox (`role="listbox"`, `role="option"` rows with a right checkmark for the selected value and soft `--accent-soft` highlight rather than solid fill). Menu styling uses the existing semantic surface, border, radius, and shadow tokens so both light and dark themes match the rest of the app.

Positioning uses `computeMenuPosition` in `menu-placement.ts` (pure function): composer dropdowns prefer opening above their trigger; dropdowns inside settings dialogs prefer below; every menu's left edge and width are clamped inside the viewport with an 8px margin so it never overflows the right window edge. The menu is a DOM descendant of any parent popover (e.g. `#send-shortcut-menu` inside `#send-options`), so choosing an option does not light-dismiss the parent popover. Outside clicks light-dismiss the popover and a `toggle` listener syncs `aria-expanded`, `.is-open`, and cleanup.

Keyboard and events: focus stays on the trigger (`role="combobox"`, `aria-controls`, `aria-activedescendant`); `ArrowUp`/`ArrowDown` open and move highlight, `Home`/`End` jump, `Enter`/`Space` commit, `Escape` closes and stops propagation so closing a dropdown never triggers run-stop. Committing dispatches bubbling `input` and `change` events like a native `<select>`, and programmatic `value` assignment does not fire events. Because `#setup-protocol` is no longer a required native select, `model-setup.ts` validates `protocol.value` explicitly before `form.reportValidity()` and closes the dropdown on dialog close. With no `<select>` and no data-URI chevron left, CSP `img-src` is tightened back to `'self'`; `markup.test.ts` asserts `<select` never returns to `index.html`.

## Alternatives considered

**Further CSS on native `<select>` and `<option>`.** Rejected: Chromium's native select popup ignores `border-radius`, item backgrounds, checkmarks, and padding beyond basic font colors.

**Keeping a visually hidden `<select>` synced via `MutationObserver` behind a custom button.** Rejected in favor of a self-contained `Dropdown` state API with `setOptions` and `change` callbacks/events: a hidden form control would stay in tab order unless carefully disabled and would require two-way DOM synchronization.

## Consequences

No native dropdown popups remain in Desktop UI. Consumers read `.value`, `.disabled`, `.hidden`, `.optionCount`, `.setOptions()`, and listen on `.trigger` for `change`. Pure placement math is unit-tested in `menu-placement.test.ts`.

## Related

- [Desktop semantic theme tokens](./2026-12-30-desktop-semantic-theme.md)
