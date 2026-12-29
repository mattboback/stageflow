#!/usr/bin/env bash
# Fails when the committed contract code under libs/contracts or the public
# schema differs from what generate-contracts.sh produces from the schemas.
# Runs read-only into a temporary directory without mutating the working tree.
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root_dir"

tmp_root="$(mktemp -d)"
trap 'rm -rf "$tmp_root"' EXIT

OUTPUT_ROOT="$tmp_root" ./devtools/scripts/generate-contracts.sh

drift=0
while IFS= read -r -d '' generated_file; do
	rel="${generated_file#"$tmp_root"/}"
	target="$root_dir/$rel"
	if [[ ! -f "$target" ]]; then
		echo "missing generated contract file: $rel" >&2
		drift=1
		continue
	fi
	if ! diff -u --label "committed/$rel" --label "generated/$rel" "$target" "$generated_file" >&2; then
		drift=1
	fi
done < <(find "$tmp_root" -type f -not -path "$tmp_root/.cache/*" -print0 | sort -z)

if (( drift != 0 )); then
	echo "Generated contracts are stale. Run: just generate-contracts, then review and commit the result." >&2
	exit 1
fi
