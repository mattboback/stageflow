#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUTPUT_ROOT="${OUTPUT_ROOT:-$ROOT_DIR}"
GO_JSONSCHEMA="github.com/atombender/go-jsonschema@v0.20.0"
JSON_SCHEMA_TO_TYPESCRIPT="json-schema-to-typescript@16.0.0"
LOCK_DIR="$OUTPUT_ROOT/.cache/generate-contracts.lock"

MODE="${1:-all}"
if [[ "$MODE" != "all" && "$MODE" != "ts" && "$MODE" != "go" ]]; then
  echo "Error: Unknown mode '$MODE'. Allowed modes: all, ts, go" >&2
  exit 1
fi

acquire_generation_lock() {
  mkdir -p "$(dirname "$LOCK_DIR")"

  local attempts=0
  until mkdir "$LOCK_DIR" 2>/dev/null; do
    attempts=$((attempts + 1))
    if (( attempts > 3000 )); then
      echo "Error: timed out waiting for contract generation lock: $LOCK_DIR" >&2
      exit 1
    fi
    sleep 0.1
  done

  trap 'rm -rf "$LOCK_DIR"' EXIT
}

atomic_temp_for() {
  local out="$1"
  mkdir -p "$(dirname "$out")"
  mktemp "${out}.tmp.XXXXXX"
}

write_atomic() {
  local out="$1"
  local temp
  temp="$(atomic_temp_for "$out")"
  cat > "$temp"
  chmod 0644 "$temp"
  mv -f "$temp" "$out"
}

acquire_generation_lock

json2ts() {
  local schema="$1"
  local out="$2"
  local temp

  temp="$(atomic_temp_for "$out")"
  (cd "$ROOT_DIR" && bun x "$JSON_SCHEMA_TO_TYPESCRIPT" "$schema" -o "$temp" --unreachableDefinitions)
  chmod 0644 "$temp"
  mv -f "$temp" "$out"
}

generate_report() {
  local src_dir="$ROOT_DIR/libs/contracts/report"
  local out_dir="$OUTPUT_ROOT/libs/contracts/report"

  if [[ "$MODE" == "all" || "$MODE" == "ts" ]]; then
    json2ts "$src_dir/schema/unified-report.v2.schema.json" "$out_dir/generated/typescript/unified-report.v2.ts"
    write_atomic "$out_dir/generated/typescript/index.ts" <<'EOF'
export * from './unified-report.v2';
export type { UnifiedReportV2 as UnifiedReport } from './unified-report.v2';
EOF
  fi

  if [[ "$MODE" == "all" || "$MODE" == "go" ]]; then
    local report_go_temp
    report_go_temp="$(atomic_temp_for "$out_dir/generated/go/report_schema.go")"
    (cd "$ROOT_DIR" && go run "$GO_JSONSCHEMA" --package report --tags json --struct-name-from-title \
      "$src_dir/schema/unified-report.v2.schema.json") > "$report_go_temp"
    gofmt -w "$report_go_temp"
    chmod 0644 "$report_go_temp"
    mv -f "$report_go_temp" "$out_dir/generated/go/report_schema.go"
    # This used to write a go.mod here. One left over in an older checkout makes
    # the directory its own module, so the root module cannot build the package.
    rm -f "$out_dir/generated/go/go.mod" "$out_dir/generated/go/go.sum"
  fi
}

generate_provenance() {
  local src_dir="$ROOT_DIR/libs/contracts/provenance"
  local out_dir="$OUTPUT_ROOT/libs/contracts/provenance"

  if [[ "$MODE" == "all" || "$MODE" == "ts" ]]; then
    json2ts "$src_dir/schema/provenance.schema.json" "$out_dir/generated/typescript/provenance.ts"
    write_atomic "$out_dir/generated/typescript/index.ts" <<'EOF'
export * from './provenance';
EOF
  fi

  # No Go output. This used to emit a full module at
  # libs/contracts/provenance/generated/go, but no build ever included it and no
  # Go file ever imported it -- 18 generated types that were never compiled,
  # linted, or tested, regenerated in every job that runs this script. Go services
  # read provenance through the hand-written libs/go/models/provenance.go instead.
  #
  # Compare the two siblings that do earn their generation:
  # report/generated/go has 38 importers, and scanner-manifest is consumed by
  # libs/go/scannercatalog.
  #
  # Removing it loses no drift protection, because an unbuilt package provides
  # none. Getting that protection means making libs/go/models use these types --
  # a deliberate change, not a side effect of a generator nobody reads.
}

generate_scanner_manifest() {
  local src_dir="$ROOT_DIR/libs/contracts/scanner-manifest"
  local out_dir="$OUTPUT_ROOT/libs/contracts/scanner-manifest"

  if [[ "$MODE" == "all" || "$MODE" == "ts" ]]; then
    json2ts "$src_dir/schema/scanner-manifest.schema.json" \
      "$out_dir/generated/typescript/scanner-manifest.ts"
    write_atomic "$out_dir/generated/typescript/index.ts" <<'EOF'
export * from './scanner-manifest';
EOF
  fi

  if [[ "$MODE" == "all" || "$MODE" == "go" ]]; then
    local manifest_go_temp
    manifest_go_temp="$(atomic_temp_for "$out_dir/scanner_manifest.go")"
    (cd "$ROOT_DIR" && go run "$GO_JSONSCHEMA" --package scannermanifest --tags json --struct-name-from-title \
      "$src_dir/schema/scanner-manifest.schema.json") > "$manifest_go_temp"
    python3 - "$manifest_go_temp" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
text = path.read_text(encoding="utf-8")
replacements = [
    (
        "type ManifestConfigSchema interface{}",
        "// JSON Schema for SCANNER_OPTIONS validation (see ManifestConfigSchema definition\n"
        "// in schema/scanner-manifest.schema.json). Carried as json.RawMessage so the\n"
        "// Go side can forward the original bytes to the runtime validator.\n"
        "type ManifestConfigSchema = json.RawMessage",
    ),
    (
        "type ScannerManifestConfigSchema interface{}",
        "// Embedded JSON Schema for the scanner-level configSchema field. Same\n"
        "// rationale as ManifestConfigSchema: round-tripped as raw JSON.\n"
        "type ScannerManifestConfigSchema = json.RawMessage",
    ),
]
for old, new in replacements:
    text = text.replace(old, new)
path.write_text(text, encoding="utf-8")
PY
    gofmt -w "$manifest_go_temp"
    chmod 0644 "$manifest_go_temp"
    mv -f "$manifest_go_temp" "$out_dir/scanner_manifest.go"
  fi
}

generate_report
# Serve the exact source contract as a static frontend asset.
write_atomic "$OUTPUT_ROOT/clients/web/public/schemas/unified-report.v2.json" < "$ROOT_DIR/libs/contracts/report/schema/unified-report.v2.schema.json"
chmod 0755 "$OUTPUT_ROOT/clients/web/public/schemas"
chmod 0644 "$OUTPUT_ROOT/clients/web/public/schemas/unified-report.v2.json"
generate_provenance
generate_scanner_manifest
