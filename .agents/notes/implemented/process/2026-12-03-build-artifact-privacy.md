# Agent Note: Build Artifact Privacy

Status: implemented

## Problem

Rust keeps source locations in panic and debug strings. On Windows, a default
`cargo` build embedded the builder's profile path (`\.cargo`, `\.rustup`) and
the checkout path in the launcher binary even with `strip = true`. The Inno
Setup installer compresses that binary but still carries the payload, so a
shared or extracted installer could disclose the builder's username and project
location. The installer's setup log also wrote the expanded per-user install
path.

## Decision

Build scripts remap builder paths before compiling Rust and fail closed if a
local path remains in a shipped artifact.

- `scripts/build-native-setup.ps1` sets
  `RUSTFLAGS=--remap-path-prefix=<user profile>=home
  --remap-path-prefix=<repository>=repo` for the launcher build. It appends to
  any existing `RUSTFLAGS` and restores them in `finally`.
- After the launcher and SEA builds, the script scans both binaries for the
  user profile and repository paths. A match aborts the build before Inno Setup
  runs. The error message does not echo the path.
- `scripts/build-linux-sandbox.mjs` applies the same remapping for the shipped
  Linux helper, using `$HOME` and the checkout path.
- `scripts/windows/cooper-setup.iss` logs only the PATH action, not the
  expanded install location. The PATH helper receives
  `%LOCALAPPDATA%\...` instead of an expanded `{app}` path when the install is
  under local app data; PowerShell expands the placeholder in its own process.
- Debug symbols and Cargo target files are not installer inputs; only the
  launcher, SEA payload, PowerShell runtime, and icon are staged.

## Alternatives considered

**Post-build binary scrubbing.** Rewriting strings in a finished executable is
fragile: replacement lengths, signatures, and future binary formats make it
easy to corrupt a shipped artifact. Remapping at compile time is deterministic.

**Build only in a clean container with generic paths.** This remains the best
long-term release practice, but a maintainer can still build locally. The
compile-time remap and artifact guard protect both paths.

**Rely on `strip = true`.** Stripping symbols does not remove source-location
strings kept in read-only data for panic messages; the launcher still contained
the builder profile path.

**Leave the paths and document the build environment.** A public installer is
not an appropriate carrier for a maintainer's username or checkout path.

## Consequences

- Panic/debug locations now read as `home\...` or `repo\...` instead of the
  real build path. This trades a small amount of diagnostic detail for not
  shipping local paths.
- Changing `RUSTFLAGS` invalidates the launcher's Cargo build cache and can add
  a rebuild, but the launcher is small.
- A future remap change can silently miss a path prefix; the artifact guard is
  intentionally fail-closed.

## Verification

- Built the Windows CLI installer through
  `scripts/build-native-setup.ps1` with Inno Setup 7.
- Scanned the launcher and SEA payload for the builder profile, repository
  path, and username; none were present.
- The installer is compressed, so a raw scan is not sufficient; the guard checks
  the decompressed inputs that Inno packages.
