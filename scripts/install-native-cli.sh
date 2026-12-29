#!/bin/sh
# Linux counterpart of scripts/install-native-cli.ps1: assemble the managed
# launcher layout at <install-root>/{bin,versions,current.json} and expose
# bin/cooper through a ~/.local/bin symlink.
#
# Usage:
#   install-native-cli.sh --version <v> [--install-root <dir>] [--skip-path]
#   install-native-cli.sh --from <artifact-dir> [--version <v>] [...]
#
# Online mode requires an explicit --version and downloads the runtime tarball,
# the launcher binary, and SHA256SUMS from the GitHub release and refuses to
# install when any checksum is missing or mismatched. --from mode consumes
# prebuilt artifacts from a local directory (CI / development) and skips
# download and checksums.
set -eu

REPO_URL="https://github.com/CooperIntelligence/cooper"

fail() {
  echo "install-native-cli: $*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: install-native-cli.sh [options]

  --version <v>        release version to install (required for online install)
  --install-root <dir> installation root (default: ~/.local/share/cooper)
  --from <dir>         take tarball + launcher from <dir> instead of downloading
  --skip-path          do not create the ~/.local/bin/cooper symlink
  -h, --help           show this help
EOF
}

version=""
install_root=""
from_dir=""
skip_path=0

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || fail "--version needs a value"
      version=$2
      shift 2
      ;;
    --install-root)
      [ $# -ge 2 ] || fail "--install-root needs a value"
      install_root=$2
      shift 2
      ;;
    --from)
      [ $# -ge 2 ] || fail "--from needs a value"
      from_dir=$2
      shift 2
      ;;
    --skip-path)
      skip_path=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      fail "unknown option: $1 (try --help)"
      ;;
  esac
done

if [ -z "$version" ] && [ -z "$from_dir" ]; then
  fail "online install requires --version <version> (preview releases are not resolved via GitHub releases/latest)"
fi

if [ -z "${HOME:-}" ] && [ -z "$install_root" ]; then
  fail "HOME environment variable is not set; pass --install-root <dir>"
fi
[ -n "$install_root" ] || install_root="$HOME/.local/share/cooper"

[ "$(uname -s)" = "Linux" ] || fail "this installer supports Linux only"
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "unsupported architecture: $(uname -m)" ;;
esac
command -v tar >/dev/null || fail "tar is required"
command -v sha256sum >/dev/null || fail "sha256sum is required"

case "$install_root" in
  /*) ;;
  *) fail "--install-root must be an absolute path" ;;
esac

if [ "$skip_path" -eq 0 ]; then
  [ -n "${HOME:-}" ] || fail "HOME environment variable is not set (pass --skip-path to skip PATH symlink management)"
  link_dir="$HOME/.local/bin"
  link="$link_dir/cooper"
  if [ -e "$link_dir" ] && [ ! -d "$link_dir" ]; then
    fail "$link_dir exists and is not a directory; remove it or pass --skip-path"
  fi
  if [ -e "$link" ] && [ ! -L "$link" ]; then
    fail "$link exists and is not a symlink; remove it or pass --skip-path"
  fi
fi

stage=""
cleanup() {
  if [ -n "$stage" ] && [ -d "$stage" ]; then
    case "$stage" in
      */.cooper-install-*) rm -rf "$stage" ;;
    esac
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

download() {
  url=$1
  dest=$2
  if command -v curl >/dev/null; then
    curl -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null; then
    wget -qO "$dest" "$url"
  else
    fail "curl or wget is required to download release assets"
  fi
}

verify_checksum() {
  file=$1
  asset=$2
  sums=$3
  expected=$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1 }' "$sums")
  [ -n "$expected" ] || fail "SHA256SUMS has no entry for $asset"
  actual=$(sha256sum "$file" | awk '{ print $1 }')
  [ "$expected" = "$actual" ] || fail "checksum mismatch for $asset"
}

# ---------------------------------------------------------------------------
# Inspect the existing installation, if any. Refuse anything that is not a
# managed install (for example an unpacked runtime bundle) before touching it.
# ---------------------------------------------------------------------------
mode=fresh
if [ -e "$install_root" ]; then
  [ -d "$install_root" ] || fail "$install_root exists and is not a directory"
  [ -f "$install_root/current.json" ] ||
    fail "$install_root exists but has no current.json: refusing to overwrite a directory that is not a managed Cooper install (unpacked bundle?)"
  mode=upgrade
fi

# ---------------------------------------------------------------------------
# Resolve the release assets into a working directory.
# ---------------------------------------------------------------------------
assets=$(mktemp -d)
trap 'cleanup; rm -rf "$assets"' EXIT

if [ -n "$from_dir" ]; then
  [ -d "$from_dir" ] || fail "artifact directory not found: $from_dir"
  if [ -n "$version" ]; then
    version=${version#v}
    launcher_name="cooper-launcher-$version-linux-$arch"
    [ -f "$from_dir/$launcher_name" ] || fail "missing artifact: $from_dir/$launcher_name"
  else
    set -- "$from_dir"/cooper-launcher-*-linux-"$arch"
    if [ $# -ne 1 ] || [ ! -f "$1" ]; then
      fail "pass --version, or keep exactly one cooper-launcher-*-linux-$arch in $from_dir"
    fi
    launcher_name=$(basename "$1")
    version=$(printf '%s' "$launcher_name" | sed 's/^cooper-launcher-\(.*\)-linux-[^-]*$/\1/')
  fi
  tarball_name="cooper-$version-linux-$arch.tar.gz"
  [ -f "$from_dir/$tarball_name" ] || fail "missing artifact: $from_dir/$tarball_name"
  cp "$from_dir/$launcher_name" "$assets/$launcher_name"
  cp "$from_dir/$tarball_name" "$assets/$tarball_name"
else
  version=${version#v}
  tarball_name="cooper-$version-linux-$arch.tar.gz"
  launcher_name="cooper-launcher-$version-linux-$arch"
  base="$REPO_URL/releases/download/v$version"
  download "$base/$tarball_name" "$assets/$tarball_name"
  download "$base/$launcher_name" "$assets/$launcher_name"
  download "$base/SHA256SUMS" "$assets/SHA256SUMS"
  verify_checksum "$assets/$tarball_name" "$tarball_name" "$assets/SHA256SUMS"
  verify_checksum "$assets/$launcher_name" "$launcher_name" "$assets/SHA256SUMS"
fi

launcher_src="$assets/$launcher_name"
tarball_src="$assets/$tarball_name"
echo "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-(alpha|rc)\.[0-9]+)?$' ||
  fail "invalid release version: $version"

# ---------------------------------------------------------------------------
# Stage the payload (and, for a fresh install, the whole root) next to the
# install root so the final move is a same-volume rename.
# ---------------------------------------------------------------------------
parent=$(dirname "$install_root")
root_name=$(basename "$install_root")
mkdir -p "$parent"
parent=$(cd "$parent" && pwd)
install_root="$parent/$root_name"

stage=$(mktemp -d "$parent/.cooper-install-XXXXXX")
payload_dir="$stage/versions/$version"
mkdir -p "$payload_dir"
tar -xzf "$tarball_src" -C "$payload_dir" --strip-components=2 \
  "cooper-$version-linux-$arch/bin/cooper"
[ -f "$payload_dir/cooper" ] || fail "runtime tarball does not contain bin/cooper"
chmod +x "$payload_dir/cooper"

cp "$launcher_src" "$stage/.launcher"
chmod +x "$stage/.launcher"

staged_version=$("$payload_dir/cooper" --version 2>/dev/null || true)
[ "$staged_version" = "$version" ] ||
  fail "staged payload reports version '$staged_version', expected '$version'"
staged_launcher=$("$stage/.launcher" --launcher-version 2>/dev/null || true)
[ "$staged_launcher" = "$version" ] ||
  fail "staged launcher reports version '$staged_launcher', expected '$version' (build it with COOPER_LAUNCHER_BUILD_VERSION=$version)"

if [ "$mode" = upgrade ]; then
  # Mutually exclusive with running sessions: they hold run.lock shared for
  # their whole lifetime, exactly like Setup on Windows.
  command -v flock >/dev/null || fail "flock (util-linux) is required"
  exec 9>"$install_root/run.lock"
  flock -n 9 ||
    fail "Cooper is running or another installation is in progress; exit it and retry"

  mkdir -p "$install_root/bin" "$install_root/versions"
  rm -rf "$install_root/versions/$version"
  mv -T "$payload_dir" "$install_root/versions/$version"
  mv -T "$stage/.launcher" "$install_root/bin/cooper"
  "$install_root/bin/cooper" --launcher-setup "$version"
  # Release the exclusive lock before the boot smoke: the launcher takes it
  # shared, and the state is committed at this point.
  exec 9>&-
  "$install_root/bin/cooper" --help >/dev/null ||
    fail "the installed launcher did not start"
else
  mkdir -p "$stage/bin"
  mv -T "$stage/.launcher" "$stage/bin/cooper"
  "$stage/bin/cooper" --launcher-setup "$version"
  "$stage/bin/cooper" --help >/dev/null ||
    fail "the staged installation did not start"
  [ ! -e "$install_root" ] || fail "$install_root appeared during installation"
  mv -T "$stage" "$install_root"
  stage=""
fi

# ---------------------------------------------------------------------------
# PATH: a ~/.local/bin symlink keeps shell profiles untouched.
# ---------------------------------------------------------------------------
if [ "$skip_path" -eq 0 ]; then
  link_dir="$HOME/.local/bin"
  link="$link_dir/cooper"
  mkdir -p "$link_dir"
  if [ -e "$link" ] && [ ! -L "$link" ]; then
    fail "$link exists and is not a symlink; remove it or pass --skip-path"
  fi
  ln -sfn "$install_root/bin/cooper" "$link"
  echo "Installed Cooper CLI $version at $install_root/bin/cooper"
  echo "Open a new shell, or run: export PATH=\"$link_dir:\$PATH\""
else
  echo "Installed Cooper CLI $version at $install_root/bin/cooper"
fi
