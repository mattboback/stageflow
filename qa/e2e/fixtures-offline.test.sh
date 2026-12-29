#!/usr/bin/env bash
# Offline QA fixture validation & multi-scanner CLI diff regression suite.
# Validates committed JSON report fixtures against UnifiedReportV2 JSON Schema
# and exercises `stageflow diff` against both v2.2.0 golden fixtures and v2.3.0
# multi-scanner reports without requiring a running Podman stack.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
GO_BIN="${GO:-go}"

for tool in "$GO_BIN" jq node; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "FATAL: ${tool} not found" >&2
    exit 2
  fi
done

export NODE_PATH="${REPO_ROOT}/services/scanner-runner/node_modules${NODE_PATH:+:${NODE_PATH}}"
if ! node -e 'require("ajv"); require("ajv-formats")' >/dev/null 2>&1; then
  echo "FATAL: report schema validation requires scanner dependencies; run (cd services/scanner-runner && bun install --frozen-lockfile)" >&2
  exit 2
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

validate_report() {
  local label="$1" file="$2"
  if ! node "${REPO_ROOT}/libs/contracts/report/schema/validate.js" "$file" >/dev/null; then
    echo "FAIL: schema/integrity validation failed for ${label}" >&2
    exit 1
  fi
}

validate_schema_only() {
  local label="$1" file="$2"
  if ! node -e '
    const fs = require("node:fs");
    const Ajv = require("ajv");
    const addFormats = require("ajv-formats");
    const schema = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const data = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    if (!validate(data)) {
      console.error(validate.errors);
      process.exit(1);
    }
  ' "${REPO_ROOT}/libs/contracts/report/schema/unified-report.v2.schema.json" "$file"; then
    echo "FAIL: schema validation failed for ${label}" >&2
    exit 1
  fi
}

# 1. Verify sample-site v1 & v2 expose the 4 HTML routes expected by scan-diff-golden.sh.
for version in v1 v2; do
  routes="$(find "${REPO_ROOT}/qa/fixtures/sample-site/${version}" -maxdepth 1 -name '*.html' -printf '%f\n' | sort | tr '\n' ' ')"
  if [[ "$routes" != "about.html index.html pricing.html signup.html " ]]; then
    echo "FAIL: sample-site/${version} HTML routes drifted: ${routes}" >&2
    exit 1
  fi
done

# 2. Schema-validate committed QA and specialist multi-scanner report fixtures.
jq '.report' "${REPO_ROOT}/qa/fixtures/scan-diff-golden/golden-baseline-report.json" >"$work/golden-base.report.json"
jq '.report' "${REPO_ROOT}/qa/fixtures/scan-diff-golden/golden-regression-report.json" >"$work/golden-reg.report.json"
jq '.baseline' "${REPO_ROOT}/qa/fixtures/comparison-certainty.json" >"$work/certainty-base.report.json"
jq '.seo' "${REPO_ROOT}/services/orchestrator/internal/aggregate/testdata/specialist-scanner-output.json" >"$work/specialist-seo.report.json"
jq '.["link-checker"]' "${REPO_ROOT}/services/orchestrator/internal/aggregate/testdata/specialist-scanner-output.json" >"$work/specialist-links.report.json"

validate_report "golden-baseline-report.json" "$work/golden-base.report.json"
validate_report "golden-regression-report.json" "$work/golden-reg.report.json"
validate_schema_only "comparison-certainty.json (.baseline)" "$work/certainty-base.report.json"
validate_report "specialist-scanner-output.json (.seo v2.3.0)" "$work/specialist-seo.report.json"
validate_report "specialist-scanner-output.json (.link-checker v2.3.0)" "$work/specialist-links.report.json"

# 3. Build stageflow CLI once and verify golden diff parity offline.
cli="$work/stageflow"
(cd "$REPO_ROOT" && "$GO_BIN" build -o "$cli" ./clients/cli/cmd/stageflow)

status=0
"$cli" diff \
  "${REPO_ROOT}/qa/fixtures/scan-diff-golden/golden-baseline-report.json" \
  "${REPO_ROOT}/qa/fixtures/scan-diff-golden/golden-regression-report.json" \
  --format json --fail-on-new=any >"$work/golden-diff.json" || status=$?
if [[ "$status" -ne 1 ]]; then
  echo "FAIL: offline golden diff must exit 1, got ${status}" >&2
  exit 1
fi

jq --sort-keys '
  .baseline.file = "v1.json"
  | .current.file = "v2.json"
  | .current.jobId = "NORMALIZED"
' "$work/golden-diff.json" >"$work/golden-diff.normalized.json"
diff -u "${REPO_ROOT}/qa/fixtures/scan-diff-golden/golden-regression-diff.json" "$work/golden-diff.normalized.json"

"$cli" diff \
  "${REPO_ROOT}/qa/fixtures/scan-diff-golden/golden-baseline-report.json" \
  "${REPO_ROOT}/qa/fixtures/scan-diff-golden/golden-baseline-report.json" \
  --format json --fail-on-new=any >"$work/unchanged-diff.json"
jq -e '
  .regressed == false and .delta.newIssues == 0
  and .delta.fixedIssues == 0 and .delta.unchangedIssues == 3
' "$work/unchanged-diff.json" >/dev/null

# 4. Schema-validated multi-scanner v2.3.0 diff regression (domain deltas, CWV, actionable policy).
cat >"$work/v23-baseline.report.json" <<'JSON'
{
  "version": "2.3.0",
  "meta": {
    "jobId": "job-v23-base",
    "baseUrl": "https://fixture.example",
    "profile": "staging",
    "policyVersion": "indexing-v1",
    "scannedAt": "2026-12-01T00:00:00.000Z",
    "completedAt": "2026-12-01T00:00:10.000Z",
    "durationMs": 10000,
    "scanContext": {
      "expectedPages": ["page-v2-home"],
      "identityScope": "path",
      "scannerConfigFingerprints": {"axe": "fp-1", "seo": "fp-1", "security-headers": "fp-1", "link-checker": "fp-1", "lighthouse": "fp-1"},
      "pageConfigFingerprints": {"page-v2-home": "pf-1"},
      "scannerConfigurations": {"axe": {}, "seo": {}, "security-headers": {}, "link-checker": {}, "lighthouse": {}},
      "verificationEligiblePages": {"page-v2-home": true},
      "viewport": {"width": 1280, "height": 720},
      "purpose": "full",
      "authenticated": false,
      "inputType": "urls"
    }
  },
  "summary": {
    "score": 88,
    "scoreGrade": "B",
    "totalIssues": 1,
    "passedRulesCount": 42,
    "bySeverity": {"critical": 0, "serious": 1, "moderate": 0, "minor": 0, "info": 0},
    "byScanner": {"axe": 1},
    "pagesScanned": 1,
    "pagesWithIssues": 1,
    "categoryScores": [
      {"category": "accessibility", "label": "Accessibility", "score": 92, "scoreGrade": "A", "issueCount": 1, "passCount": 15},
      {"category": "seo", "label": "SEO", "score": 100, "scoreGrade": "A", "issueCount": 0, "passCount": 12},
      {"category": "security", "label": "Security", "score": 100, "scoreGrade": "A", "issueCount": 0, "passCount": 8},
      {"category": "links", "label": "Links", "score": 100, "scoreGrade": "A", "issueCount": 0, "passCount": 7}
    ]
  },
  "assessment": {
    "profile": "staging",
    "policyVersion": "indexing-v1",
    "score": 88,
    "scoreGrade": "B",
    "actionable": 1,
    "expected": 0,
    "needsReview": 0,
    "dispositionByIssue": {"iss-a11y-1": "actionable"},
    "categoryScores": [
      {"category": "accessibility", "label": "Accessibility", "score": 92, "scoreGrade": "A", "issueCount": 1, "passCount": 15},
      {"category": "seo", "label": "SEO", "score": 100, "scoreGrade": "A", "issueCount": 0, "passCount": 12}
    ]
  },
  "scanners": [
    {"id": "axe", "name": "Axe", "status": "success", "pages": [{"pageId": "page-v2-home", "status": "success", "finalUrl": "https://fixture.example/", "rules": [{"ruleId": "image-alt", "outcome": "fail", "subjectIds": ["occ-v2-hero"]}]}]},
    {"id": "seo", "name": "SEO", "status": "success", "pages": [{"pageId": "page-v2-home", "status": "success", "finalUrl": "https://fixture.example/", "rules": [{"ruleId": "seo-meta-description", "outcome": "pass"}, {"ruleId": "seo-noindex-detected", "outcome": "pass"}]}]},
    {"id": "security-headers", "name": "Security Headers", "status": "success", "pages": [{"pageId": "page-v2-home", "status": "success", "finalUrl": "https://fixture.example/"}]},
    {"id": "link-checker", "name": "Link Checker", "status": "success", "pages": [{"pageId": "page-v2-home", "status": "success", "finalUrl": "https://fixture.example/"}]},
    {"id": "lighthouse", "name": "Lighthouse", "status": "success", "pages": [{"pageId": "page-v2-home", "status": "success", "finalUrl": "https://fixture.example/"}]}
  ],
  "pages": [
    {
      "id": "page-v2-home",
      "url": "https://fixture.example/",
      "path": "/",
      "issueCount": 1,
      "durationMs": 2500,
      "coreWebVitals": {"lcpMs": 420, "cls": 0.01, "tbtMs": 10, "fcpMs": 210, "ttfbMs": 60}
    }
  ],
  "issues": [
    {
      "id": "iss-a11y-1",
      "scanner": "axe",
      "ruleId": "image-alt",
      "title": "Images must have alternative text",
      "description": "Add alt text",
      "severity": "serious",
      "scope": "element",
      "pageId": "page-v2-home",
      "pageUrl": "https://fixture.example/",
      "elementCount": 1,
      "occurrences": [{"elementId": "occ-v2-hero", "selector": "#hero", "html": "<img id=\"hero\">"}]
    }
  ],
  "artifacts": [],
  "errors": []
}
JSON

cat >"$work/v23-current.report.json" <<'JSON'
{
  "version": "2.3.0",
  "meta": {
    "jobId": "job-v23-cur",
    "baseUrl": "https://fixture.example",
    "profile": "staging",
    "policyVersion": "indexing-v1",
    "scannedAt": "2026-12-02T00:00:00.000Z",
    "completedAt": "2026-12-02T00:00:10.000Z",
    "durationMs": 10000,
    "scanContext": {
      "expectedPages": ["page-v2-home"],
      "identityScope": "path",
      "scannerConfigFingerprints": {"axe": "fp-1", "seo": "fp-1", "security-headers": "fp-1", "link-checker": "fp-1", "lighthouse": "fp-1"},
      "pageConfigFingerprints": {"page-v2-home": "pf-1"},
      "scannerConfigurations": {"axe": {}, "seo": {}, "security-headers": {}, "link-checker": {}, "lighthouse": {}},
      "verificationEligiblePages": {"page-v2-home": true},
      "viewport": {"width": 1280, "height": 720},
      "purpose": "full",
      "authenticated": false,
      "inputType": "urls"
    }
  },
  "summary": {
    "score": 84,
    "scoreGrade": "B",
    "totalIssues": 2,
    "passedRulesCount": 42,
    "bySeverity": {"critical": 0, "serious": 1, "moderate": 1, "minor": 0, "info": 0},
    "byScanner": {"seo": 2},
    "pagesScanned": 1,
    "pagesWithIssues": 1,
    "categoryScores": [
      {"category": "accessibility", "label": "Accessibility", "score": 100, "scoreGrade": "A", "issueCount": 0, "passCount": 16},
      {"category": "seo", "label": "SEO", "score": 84, "scoreGrade": "B", "issueCount": 2, "passCount": 10},
      {"category": "security", "label": "Security", "score": 100, "scoreGrade": "A", "issueCount": 0, "passCount": 8},
      {"category": "links", "label": "Links", "score": 100, "scoreGrade": "A", "issueCount": 0, "passCount": 7}
    ]
  },
  "assessment": {
    "profile": "staging",
    "policyVersion": "indexing-v1",
    "score": 96,
    "scoreGrade": "A",
    "actionable": 1,
    "expected": 1,
    "needsReview": 0,
    "dispositionByIssue": {"iss-seo-desc": "actionable", "iss-seo-noindex": "expected"},
    "categoryScores": [
      {"category": "accessibility", "label": "Accessibility", "score": 100, "scoreGrade": "A", "issueCount": 0, "passCount": 16},
      {"category": "seo", "label": "SEO", "score": 96, "scoreGrade": "A", "issueCount": 1, "passCount": 10}
    ]
  },
  "scanners": [
    {"id": "axe", "name": "Axe", "status": "success", "pages": [{"pageId": "page-v2-home", "status": "success", "finalUrl": "https://fixture.example/", "rules": [{"ruleId": "image-alt", "outcome": "pass"}]}]},
    {"id": "seo", "name": "SEO", "status": "success", "pages": [{"pageId": "page-v2-home", "status": "success", "finalUrl": "https://fixture.example/", "rules": [{"ruleId": "seo-meta-description", "outcome": "fail", "subjectIds": ["occ-v2-meta"]}, {"ruleId": "seo-noindex-detected", "outcome": "fail", "subjectIds": ["occ-v2-noindex"]}]}]},
    {"id": "security-headers", "name": "Security Headers", "status": "success", "pages": [{"pageId": "page-v2-home", "status": "success", "finalUrl": "https://fixture.example/"}]},
    {"id": "link-checker", "name": "Link Checker", "status": "success", "pages": [{"pageId": "page-v2-home", "status": "success", "finalUrl": "https://fixture.example/"}]},
    {"id": "lighthouse", "name": "Lighthouse", "status": "success", "pages": [{"pageId": "page-v2-home", "status": "success", "finalUrl": "https://fixture.example/"}]}
  ],
  "pages": [
    {
      "id": "page-v2-home",
      "url": "https://fixture.example/",
      "path": "/",
      "issueCount": 2,
      "durationMs": 2400,
      "coreWebVitals": {"lcpMs": 410, "cls": 0.01, "tbtMs": 8, "fcpMs": 200, "ttfbMs": 55}
    }
  ],
  "issues": [
    {
      "id": "iss-seo-desc",
      "scanner": "seo",
      "ruleId": "seo-meta-description",
      "title": "Missing meta description",
      "description": "Add a unique meta description",
      "severity": "moderate",
      "scope": "page",
      "pageId": "page-v2-home",
      "pageUrl": "https://fixture.example/",
      "elementCount": 1,
      "occurrences": [{"elementId": "occ-v2-meta", "selector": "head", "html": "<head></head>"}]
    },
    {
      "id": "iss-seo-noindex",
      "scanner": "seo",
      "ruleId": "seo-noindex-detected",
      "title": "Page has noindex directive",
      "description": "Expected on staging preview",
      "severity": "serious",
      "scope": "page",
      "pageId": "page-v2-home",
      "pageUrl": "https://fixture.example/",
      "elementCount": 1,
      "occurrences": [{"elementId": "occ-v2-noindex", "selector": "meta[name=robots]", "html": "<meta name=\"robots\" content=\"noindex\">"}]
    }
  ],
  "artifacts": [],
  "errors": []
}
JSON

validate_report "v23-baseline.report.json" "$work/v23-baseline.report.json"
validate_report "v23-current.report.json" "$work/v23-current.report.json"

jq '{schema: "stageflow-cli/report@v1", job: {id: .meta.jobId, state: "DONE"}, report: .}' "$work/v23-baseline.report.json" >"$work/v23-baseline.env.json"
jq '{schema: "stageflow-cli/report@v1", job: {id: .meta.jobId, state: "DONE"}, report: .}' "$work/v23-current.report.json" >"$work/v23-current.env.json"

status=0
"$cli" diff "$work/v23-baseline.env.json" "$work/v23-current.env.json" \
  --format json --fail-on-new=any >"$work/v23-diff.json" || status=$?
if [[ "$status" -ne 1 ]]; then
  echo "FAIL: v2.3.0 multi-scanner diff must exit 1, got ${status}" >&2
  exit 1
fi
jq -e '
  .regressed == true
  and .delta.newIssues == 2 and .delta.fixedIssues == 1 and .delta.unchangedIssues == 0
  and ((.delta.categoryDeltas | map(select(.category == "seo")) | .[0].delta) == -16)
  and ((.delta.categoryDeltas | map(select(.category == "accessibility")) | .[0].delta) == 8)
' "$work/v23-diff.json" >/dev/null

# Markdown diff includes domain sub-score table and both new and fixed sections.
status=0
"$cli" diff "$work/v23-baseline.env.json" "$work/v23-current.env.json" \
  --format markdown --fail-on-new=any >"$work/v23-diff.md" || status=$?
if [[ "$status" -ne 1 ]]; then
  echo "FAIL: v2.3.0 markdown diff must exit 1, got ${status}" >&2
  exit 1
fi
grep -Fq '<!-- stageflow-diff -->' "$work/v23-diff.md"
grep -Fq '| Domain | Baseline | Current | Delta |' "$work/v23-diff.md"
grep -Fq '### New Issues (Regressions)' "$work/v23-diff.md"
grep -Fq '### Fixed Issues' "$work/v23-diff.md"

# Actionable staging gate ignores expected noindex when no actionable regressions remain.
jq '
  .report.issues |= map(select(.id != "iss-seo-desc"))
  | .report.summary.totalIssues = 1
  | .report.assessment.actionable = 0
  | .report.assessment.score = 100
' "$work/v23-current.env.json" >"$work/v23-expected-only.env.json"

"$cli" diff "$work/v23-baseline.env.json" "$work/v23-expected-only.env.json" \
  --gate-policy actionable --format json --fail-on-new=any >"$work/v23-actionable-diff.json"
jq -e '.regressed == false' "$work/v23-actionable-diff.json" >/dev/null

echo 'Offline QA fixture validation and multi-scanner diff tests passed.'
