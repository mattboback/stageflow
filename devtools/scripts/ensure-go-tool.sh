#!/usr/bin/env bash
# Ensures a pinned Go CLI tool is available in .cache/bin without mutating the
# user's global GOPATH/bin or hitting the network when the exact version exists.
#
# Usage: ensure-go-tool.sh <binary-name> <import-path>@<version>
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "usage: $0 <binary-name> <import-path>@<version>" >&2
  exit 2
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GO_BIN="${GO:-go}"
CACHE_BIN="${STAGEFLOW_TOOL_BIN_DIR:-$REPO_ROOT/.cache/bin}"

bin_name="$1"
spec="$2"
if [[ "$spec" != *@* ]]; then
  echo "ensure-go-tool: expected <import-path>@<version>, got: $spec" >&2
  exit 2
fi

want_path="${spec%@*}"
want_version="${spec##*@}"
if [[ -z "$bin_name" || -z "$want_path" || -z "$want_version" ]]; then
  echo "ensure-go-tool: empty binary name, import path, or version" >&2
  exit 2
fi

matches_pinned() {
  local candidate="$1"
  local meta got_path got_ver

  [[ -x "$candidate" ]] || return 1
  meta="$("$GO_BIN" version -m "$candidate" 2>/dev/null || true)"
  [[ -n "$meta" ]] || return 1

  got_path="$(awk '$1 == "path" { print $2; exit }' <<<"$meta")"
  got_ver="$(awk '$1 == "mod" { print $3; exit }' <<<"$meta")"

  [[ "$got_path" == "$want_path" && "$got_ver" == "$want_version" ]]
}

mkdir -p "$CACHE_BIN"
target="$CACHE_BIN/$bin_name"

if matches_pinned "$target"; then
  exit 0
fi

# Reuse an exact pinned binary already present on PATH or GOPATH/bin.
candidates=()
if resolved="$(command -v "$bin_name" 2>/dev/null)"; then
  candidates+=("$resolved")
fi
if gopath="$("$GO_BIN" env GOPATH 2>/dev/null)" && [[ -n "$gopath" ]]; then
  candidates+=("$gopath/bin/$bin_name")
fi

for candidate in "${candidates[@]}"; do
  if [[ "$candidate" != "$target" ]] && matches_pinned "$candidate"; then
    ln -sf "$candidate" "$target"
    exit 0
  fi
done

rm -f "$target"
GOBIN="$CACHE_BIN" "$GO_BIN" install "$spec"
