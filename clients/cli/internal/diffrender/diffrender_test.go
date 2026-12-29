package diffrender

import (
	"bytes"
	"errors"
	"strings"
	"testing"

	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
	"github.com/mattboback/stageflow/libs/go/diff"
)

func intPtr(i int) *int { return &i }

func TestIsRegressed(t *testing.T) {
	drop := intPtr(-5)
	up := intPtr(2)

	cases := []struct {
		name string
		env  Envelope
		want bool
	}{
		{"score drop", Envelope{Delta: Delta{ScoreDelta: drop}}, true},
		{"new issues", Envelope{Delta: Delta{NewIssues: 1}}, true},
		{"score up no new", Envelope{Delta: Delta{ScoreDelta: up}}, false},
		{"no change", Envelope{Delta: Delta{}}, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := IsRegressed(tc.env); got != tc.want {
				t.Fatalf("IsRegressed = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestIsRemoteTarget(t *testing.T) {
	tests := []struct {
		name   string
		target string
		want   bool
	}{
		{name: "http url", target: "http://example.com", want: true},
		{name: "https url", target: "https://x/y", want: true},
		{name: "bare hostname", target: "example.com", want: true},
		{name: "bare hostname with path", target: "example.com/docs", want: true},
		{name: "localhost port", target: "localhost:3000", want: true},
		{name: "ipv4 port", target: "127.0.0.1:5173", want: true},
		{name: "absolute path", target: "/path/to/file.json", want: false},
		{name: "json file", target: "file.json", want: false},
		{name: "relative path", target: "reports/current", want: false},
		{name: "unsupported scheme", target: "ftp://example.com", want: false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := IsRemoteTarget(tt.target); got != tt.want {
				t.Fatalf("IsRemoteTarget(%q) = %v, want %v", tt.target, got, tt.want)
			}
		})
	}
}

func TestEvaluateRegression(t *testing.T) {
	oneNew := Envelope{New: []report.IssueDetail{{Severity: "critical"}}, Delta: Delta{NewIssues: 1}}

	t.Run("fail-on-new any with new issues", func(t *testing.T) {
		got, err := EvaluateRegression(oneNew, false, "any", nil)
		if err != nil || !got {
			t.Fatalf("got %v, err %v", got, err)
		}
	})

	t.Run("no flags, no fail", func(t *testing.T) {
		got, err := EvaluateRegression(oneNew, false, "", nil)
		if err != nil || got {
			t.Fatalf("got %v, err %v", got, err)
		}
	})

	t.Run("fail-on-regression with regression", func(t *testing.T) {
		got, err := EvaluateRegression(Envelope{Delta: Delta{NewIssues: 1}}, true, "", nil)
		if err != nil || !got {
			t.Fatalf("got %v err %v", got, err)
		}
	})

	t.Run("fail-on-new severity via checker", func(t *testing.T) {
		called := false
		checker := func(_ []report.IssueDetail, minSeverity string) (bool, error) {
			called = true

			if minSeverity != "serious" {
				t.Fatalf("min = %q", minSeverity)
			}

			return true, nil
		}

		got, err := EvaluateRegression(oneNew, false, "serious", checker)
		if err != nil || !got || !called {
			t.Fatalf("got %v err %v called=%v", got, err, called)
		}
	})

	t.Run("fail-on-new severity without checker errors", func(t *testing.T) {
		_, err := EvaluateRegression(oneNew, false, "serious", nil)
		if err == nil {
			t.Fatal("expected error when checker is nil")
		}
	})

	t.Run("fail-on-new severity checker error propagates", func(t *testing.T) {
		checker := func(_ []report.IssueDetail, _ string) (bool, error) {
			return false, errors.New("bad severity")
		}

		if _, err := EvaluateRegression(oneNew, false, "bogus", checker); err == nil {
			t.Fatal("expected propagated error")
		}
	})
}

func TestRender_JSONAndText(t *testing.T) {
	env := Envelope{
		Schema: "x",
		Delta:  Delta{NewIssues: 1, FixedIssues: 0, UnchangedIssues: 2},
		New: []report.IssueDetail{
			{Severity: "critical", Title: "T", Scanner: "axe", RuleId: "r1", PageUrl: "http://a"},
		},
	}

	var buf bytes.Buffer
	if err := Render(&buf, env, FormatJSON); err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(buf.String(), `"schema": "x"`) {
		t.Fatalf("json output missing schema: %s", buf.String())
	}

	buf.Reset()

	if err := Render(&buf, env, FormatText); err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(buf.String(), "New issues: 1") {
		t.Fatalf("text missing summary: %s", buf.String())
	}

	if !strings.Contains(buf.String(), "New Issues (Regressions):") {
		t.Fatalf("text missing section header: %s", buf.String())
	}

	buf.Reset()

	if err := Render(&buf, env, FormatMarkdown); err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(buf.String(), "## Regression Diff") {
		t.Fatalf("markdown missing heading: %s", buf.String())
	}

	if !strings.Contains(buf.String(), "<!-- stageflow-diff -->") {
		t.Fatalf("markdown missing marker: %s", buf.String())
	}
}

func TestRender_FixedIssuesCategoryDeltasAndReportLink(t *testing.T) {
	fixNote := "Provide an alt attribute describing the image."
	selector := "#hero-img"
	baseDoc := report.UnifiedReportV2{
		Summary: report.ReportSummary{
			CategoryScores: []report.CategoryScoreSummary{
				{Category: report.DomainCategoryAccessibility, Label: "Accessibility", Score: 80},
				{Category: report.DomainCategorySeo, Label: "SEO", Score: 70},
			},
		},
	}
	curDoc := report.UnifiedReportV2{
		Summary: report.ReportSummary{
			CategoryScores: []report.CategoryScoreSummary{
				{Category: report.DomainCategoryAccessibility, Label: "Accessibility", Score: 75},
				{Category: report.DomainCategorySeo, Label: "SEO", Score: 82},
			},
		},
	}

	env := WithReportMetadata(
		Envelope{
			Schema:   "stageflow/diff@v1",
			Baseline: BaselineMeta{Score: intPtr(85)},
			Current:  CurrentMeta{Score: intPtr(80)},
			Delta:    Delta{ScoreDelta: intPtr(-5), NewIssues: 1, FixedIssues: 1, UnchangedIssues: 4},
			New: []report.IssueDetail{
				{
					Severity:    report.IssueSeverityCritical,
					Title:       "Missing alt text",
					Scanner:     "axe",
					RuleId:      "image-alt",
					PageUrl:     "https://example.com/new",
					HowToFix:    &fixNote,
					Occurrences: []report.IssueOccurrence{{Selector: &selector}},
				},
			},
			Fixed: []report.IssueDetail{
				{
					Severity: report.IssueSeveritySerious,
					Title:    "Missing page title",
					Scanner:  "seo",
					RuleId:   "seo-title",
					PageUrl:  "https://example.com/old",
				},
			},
		},
		baseDoc,
		curDoc,
		"https://stageflow.org",
		"job-live-99",
	)

	var textBuf bytes.Buffer
	if err := Render(&textBuf, env, FormatText); err != nil {
		t.Fatal(err)
	}

	textOut := textBuf.String()
	for _, want := range []string{
		"Domain scores: Accessibility 80 → 75 (-5) · SEO 70 → 82 (+12)",
		"New Issues (Regressions):",
		"Fixed Issues:",
		"Missing page title (seo/seo-title)",
	} {
		if !strings.Contains(textOut, want) {
			t.Fatalf("text diff missing %q:\n%s", want, textOut)
		}
	}

	var mdBuf bytes.Buffer
	if err := Render(&mdBuf, env, FormatMarkdown); err != nil {
		t.Fatal(err)
	}

	mdOut := mdBuf.String()
	for _, want := range []string{
		"<!-- stageflow-diff -->",
		"| Domain | Baseline | Current | Delta |",
		"| Accessibility | 80 | 75 | -5 |",
		"| SEO | 70 | 82 | +12 |",
		"### New Issues (Regressions)",
		"Fix: Provide an alt attribute describing the image.",
		"### Fixed Issues",
		"**[Serious] Missing page title**",
		"[View full report (24h)](https://stageflow.org/scan/job-live-99/report)",
	} {
		if !strings.Contains(mdOut, want) {
			t.Fatalf("markdown diff missing %q:\n%s", want, mdOut)
		}
	}
}

func TestRender_ScoreFormat(t *testing.T) {
	env := Envelope{
		Baseline: BaselineMeta{Score: intPtr(90)},
		Current:  CurrentMeta{Score: intPtr(85)},
		Delta:    Delta{ScoreDelta: intPtr(-5)},
	}

	var buf bytes.Buffer
	if err := Render(&buf, env, FormatText); err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(buf.String(), "90 → 85 (-5)") {
		t.Fatalf("missing score format: %s", buf.String())
	}
}

func TestRender_SkippedScanners(t *testing.T) {
	env := Envelope{Schema: "x", SkippedScanners: []string{"axe"}}

	var buf bytes.Buffer
	if err := Render(&buf, env, FormatText); err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(buf.String(), "Not compared: axe did not finish") {
		t.Fatalf("text missing skipped scanners: %s", buf.String())
	}

	buf.Reset()

	if err := Render(&buf, env, FormatMarkdown); err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(buf.String(), "> Not compared: axe") {
		t.Fatalf("markdown missing skipped scanners: %s", buf.String())
	}

	buf.Reset()

	if err := Render(&buf, Envelope{Schema: "x"}, FormatText); err != nil {
		t.Fatal(err)
	}

	if strings.Contains(buf.String(), "Not compared") {
		t.Fatalf("text mentions skipped scanners when there are none: %s", buf.String())
	}
}

func TestRenderDoesNotInferScoreAcrossIncompleteCoverage(t *testing.T) {
	for _, format := range []Format{FormatText, FormatMarkdown} {
		env := Envelope{
			Baseline:        BaselineMeta{Score: intPtr(90)},
			Current:         CurrentMeta{Score: intPtr(85)},
			SkippedScanners: []string{"axe"},
			Delta:           Delta{ScoreDelta: intPtr(-5)},
		}

		var buf bytes.Buffer
		if err := Render(&buf, env, format); err != nil {
			t.Fatal(err)
		}

		if !strings.Contains(buf.String(), "N/A") || strings.Contains(buf.String(), "(-5)") {
			t.Fatalf("incomplete score comparison rendered: %s", buf.String())
		}
	}
}

func TestIncompatibleIdentityPropagatesAndRenders(t *testing.T) {
	env := FromResult(diff.Result{IncompatibleIdentity: true}, "baseline.json", "current.json")
	if !env.IncompatibleIdentity {
		t.Fatal("identity incompatibility lost in envelope")
	}

	for _, format := range []Format{FormatText, FormatMarkdown, FormatJSON} {
		var buf bytes.Buffer
		if err := Render(&buf, env, format); err != nil {
			t.Fatal(err)
		}

		if format == FormatJSON {
			if !strings.Contains(buf.String(), `"incompatibleIdentity": true`) {
				t.Fatalf("JSON missing incompatibility: %s", buf.String())
			}
		} else if !strings.Contains(buf.String(), "replacement baseline") || strings.Contains(buf.String(), "No new issues detected") {
			t.Fatalf("misleading incompatible comparison: %s", buf.String())
		}
	}
}

func TestBuildReportURLPreservesBasePathPrefix(t *testing.T) {
	cases := []struct {
		name    string
		baseURL string
		jobID   string
		want    string
	}{
		{
			name:    "bare host",
			baseURL: "https://stageflow.org",
			jobID:   "job-1",
			want:    "https://stageflow.org/scan/job-1/report",
		},
		{
			name:    "trailing slash",
			baseURL: "https://stageflow.org/",
			jobID:   "job-1",
			want:    "https://stageflow.org/scan/job-1/report",
		},
		{
			name:    "subpath prefix without trailing slash",
			baseURL: "https://example.com/stageflow",
			jobID:   "job-1",
			want:    "https://example.com/stageflow/scan/job-1/report",
		},
		{
			name:    "subpath prefix with trailing slash and escaped job id",
			baseURL: "https://example.com/stageflow/",
			jobID:   "a/b",
			want:    "https://example.com/stageflow/scan/a%2Fb/report",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := BuildReportURL(tc.baseURL, tc.jobID); got != tc.want {
				t.Fatalf("BuildReportURL(%q, %q) = %q, want %q", tc.baseURL, tc.jobID, got, tc.want)
			}
		})
	}
}
