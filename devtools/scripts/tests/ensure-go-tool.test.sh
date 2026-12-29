#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${script_dir}/../../.." && pwd)"
helper="${repo_root}/devtools/scripts/ensure-go-tool.sh"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/fake-bin" "$work/cache-bin" "$work/gopath/bin" "$work/other-bin"
export TOOL_TEST_LOG="$work/go.log"
export TOOL_TEST_GOPATH="$work/gopath"
: >"$TOOL_TEST_LOG"

cat >"$work/fake-bin/go" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf 'go %s (GOBIN=%s)\n' "$*" "${GOBIN:-}" >>"$TOOL_TEST_LOG"
case "${1:-}" in
  env)
    printf '%s\n' "$TOOL_TEST_GOPATH"
    ;;
  version)
    if [[ "${2:-}" == "-m" ]]; then
      cat "$3"
    fi
    ;;
  install)
    spec="$2"
    pkg="${spec%@*}"
    ver="${spec##*@}"
    name="${pkg##*/}"
    cat >"${GOBIN:?}/$name" <<EOF
	path	${pkg}
	mod	${pkg}	${ver}	h1:fake
EOF
    chmod +x "${GOBIN}/$name"
    ;;
  *)
    exit 99
    ;;
esac
MOCK
chmod +x "$work/fake-bin/go"

# Case 1: Exact pinned binary in GOPATH/bin is reused via symlink without `go install`.
cat >"$work/gopath/bin/demo-tool" <<'EOF'
	path	example.com/demo/cmd/demo-tool
	mod	example.com/demo	v1.2.3	h1:fake
EOF
chmod +x "$work/gopath/bin/demo-tool"

GO="$work/fake-bin/go" STAGEFLOW_TOOL_BIN_DIR="$work/cache-bin" \
  bash "$helper" demo-tool example.com/demo/cmd/demo-tool@v1.2.3

[[ -L "$work/cache-bin/demo-tool" ]]
if grep -Fq 'go install' "$TOOL_TEST_LOG"; then
  echo 'ensure-go-tool: ran go install despite exact match in GOPATH/bin' >&2
  exit 1
fi

# Case 2: Subsequent invocation hits .cache/bin directly without `go install`.
: >"$TOOL_TEST_LOG"
GO="$work/fake-bin/go" STAGEFLOW_TOOL_BIN_DIR="$work/cache-bin" \
  bash "$helper" demo-tool example.com/demo/cmd/demo-tool@v1.2.3
if grep -Fq 'go install' "$TOOL_TEST_LOG"; then
  echo 'ensure-go-tool: ran go install despite exact match in cache-bin' >&2
  exit 1
fi

# Case 3: Stale version triggers `go install` into .cache/bin without mutating GOPATH/bin.
: >"$TOOL_TEST_LOG"
GO="$work/fake-bin/go" STAGEFLOW_TOOL_BIN_DIR="$work/cache-bin" \
  bash "$helper" demo-tool example.com/demo/cmd/demo-tool@v1.3.0
grep -Fq "go install example.com/demo/cmd/demo-tool@v1.3.0 (GOBIN=$work/cache-bin)" "$TOOL_TEST_LOG"
[[ ! -L "$work/cache-bin/demo-tool" && -x "$work/cache-bin/demo-tool" ]]
grep -Fq 'v1.2.3' "$work/gopath/bin/demo-tool"
grep -Fq 'v1.3.0' "$work/cache-bin/demo-tool"

echo 'ensure-go-tool tests passed.'
