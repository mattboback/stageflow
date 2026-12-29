package render

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/spf13/cobra"

	"github.com/mattboback/stageflow/clients/cli/internal/apiclient"
	"github.com/mattboback/stageflow/clients/cli/internal/exitcode"
	"github.com/mattboback/stageflow/clients/cli/internal/testsupport"
	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
)

func TestRenderUnifiedReport_JSONEnvelope(t *testing.T) {
	createdAt := time.Date(2026, 3, 4, 12, 0, 0, 0, time.FixedZone("X", -5*60*60))
	updatedAt := createdAt.Add(90 * time.Second)

	status := apiclient.JobStatus{
		ID:        "job-123",
		State:     apiclient.JobStateDone,
		CreatedAt: createdAt,
		UpdatedAt: updatedAt,
	}

	doc := testsupport.SampleReport(status.ID)

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:    FormatJSON,
		MaxIssues: 1,
	})
	testsupport.RequireNoErr(t, err)

	var payload ReportEnvelope
	testsupport.RequireNoErr(t, json.NewDecoder(bytes.NewReader(buf.Bytes())).Decode(&payload))

	testsupport.RequireEqual(t, payload.Schema, "stageflow-cli/report@v1", "payload.Schema")
	testsupport.RequireEqual(t, payload.API.BaseURL, "http://localhost:8080", "payload.API.BaseURL")

	testsupport.RequireEqual(t, payload.Job.ID, status.ID, "payload.Job.ID")
	testsupport.RequireEqual(t, payload.Job.State, status.State, "payload.Job.State")
	testsupport.RequireEqual(
		t,
		payload.Job.CreatedAt,
		createdAt.UTC().Format(timeFormatRFC3339),
		"payload.Job.CreatedAt",
	)
	testsupport.RequireEqual(
		t,
		payload.Job.UpdatedAt,
		updatedAt.UTC().Format(timeFormatRFC3339),
		"payload.Job.UpdatedAt",
	)

	testsupport.RequireEqual(t, payload.Links.Job, "http://localhost:8080/api/v1/jobs/job-123", "payload.Links.Job")
	testsupport.RequireEqual(
		t,
		payload.Links.Results,
		"http://localhost:8080/api/v1/jobs/job-123/results",
		"payload.Links.Results",
	)

	testsupport.RequireEqual(t, payload.Filters.Sort, issueSortOrder, "payload.Filters.Sort")
	testsupport.RequireEqual(t, payload.Filters.MaxIssues, 1, "payload.Filters.MaxIssues")
	testsupport.RequireEqual(t, payload.Filters.IssuesTotal, 2, "payload.Filters.IssuesTotal")
	testsupport.RequireEqual(t, payload.Filters.IssuesReturned, 1, "payload.Filters.IssuesReturned")
	testsupport.RequireEqual(t, payload.Filters.Truncated, true, "payload.Filters.Truncated")

	testsupport.RequireEqual(t, len(payload.Report.Issues), 1, "len(payload.Report.Issues)")
	testsupport.RequireEqual(t, payload.Report.Issues[0].Id, "issue-critical", "payload.Report.Issues[0].Id")
}

func TestRenderUnifiedReport_Markdown(t *testing.T) {
	status := apiclient.JobStatus{
		ID:        "job-123",
		State:     apiclient.JobStateDone,
		CreatedAt: time.Date(2026, 3, 4, 12, 0, 0, 0, time.UTC),
		UpdatedAt: time.Date(2026, 3, 4, 12, 1, 0, 0, time.UTC),
	}

	doc := testsupport.SampleReport(status.ID)
	artifactPath := "screenshots/page-overview-page-1.webp"
	artifactMime := "image/webp"
	doc.Artifacts = []report.ReportArtifact{
		{
			Id:   "page-overview-axe-page-1",
			Type: "page-overview",
			Path: &artifactPath,
			Mime: &artifactMime,
		},
	}

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:    FormatMarkdown,
		MaxIssues: 10,
	})
	testsupport.RequireNoErr(t, err)

	output := buf.String()
	for _, want := range []string{
		"<!-- stageflow-report -->",
		"## Scan Summary",
		"### Domain Sub-Scores",
		"### Scanner Coverage",
		"### Findings",
		"**[Critical] Critical issue**",
		"<details>",
		"[View full report (24h)](http://localhost:8080/scan/job-123/report)",
	} {
		if !strings.Contains(output, want) {
			t.Fatalf("markdown output missing %q:\n%s", want, output)
		}
	}
}

func TestRenderUnifiedReport_MarkdownNoFindingsNoArtifacts(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-456", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)
	doc.Issues = []report.IssueDetail{}
	doc.Artifacts = nil
	doc.Errors = nil
	doc.Summary.TotalIssues = 0
	doc.Summary.PagesWithIssues = 0
	doc.Summary.BySeverity = report.SeverityCounts{}

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:    FormatMarkdown,
		MaxIssues: 10,
	})
	testsupport.RequireNoErr(t, err)

	output := buf.String()
	if strings.Contains(output, "### Findings") {
		t.Fatalf("empty findings section should be omitted:\n%s", output)
	}

	if strings.Contains(output, "## Artifacts") {
		t.Fatalf("artifact plumbing should be omitted:\n%s", output)
	}
}

func TestRenderUnifiedReport_TextOccurrences(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-text-occ", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)

	selector := "#main > p"
	html := `<p>hello</p>`
	howToFix := "Fix the thing"
	category := "accessibility"

	doc.Issues = []report.IssueDetail{
		{
			Id:          "issue-1",
			Scanner:     "axe",
			RuleId:      "r1",
			Severity:    report.IssueSeverityCritical,
			Title:       "Test issue",
			Description: "Desc",
			HowToFix:    &howToFix,
			Category:    &category,
			WcagTags:    []string{"2.1.1"},
			PageId:      "page-1",
			PageUrl:     "https://example.com",
			Occurrences: []report.IssueOccurrence{
				{Selector: &selector, Html: &html},
			},
			ElementCount: 1,
		},
	}

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:         FormatText,
		MaxIssues:      10,
		MaxOccurrences: 3,
	})
	testsupport.RequireNoErr(t, err)

	output := buf.String()
	for _, want := range []string{
		"Category: accessibility",
		"How to fix: Fix the thing",
		"WCAG: 2.1.1",
		"Occurrences (1 of 1):",
		"`#main > p`",
	} {
		if !strings.Contains(output, want) {
			t.Fatalf("text output missing %q:\n%s", want, output)
		}
	}
}

func TestRenderUnifiedReport_TextScannerDataHighlights(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-text-scanner-data", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)

	doc.Issues = []report.IssueDetail{
		{
			Id:       "issue-seo",
			Scanner:  "seo",
			RuleId:   "seo-missing-og-tags",
			Severity: report.IssueSeverityModerate,
			Title:    "Missing Open Graph Tags",
			PageId:   "page-1",
			PageUrl:  "https://example.com",
			ScannerData: map[string]interface{}{
				"missing": []string{"og:title", "og:description"},
				"present": []string{},
			},
		},
		{
			Id:       "issue-contrast",
			Scanner:  "axe",
			RuleId:   "color-contrast",
			Severity: report.IssueSeveritySerious,
			Title:    "Low contrast",
			PageId:   "page-1",
			PageUrl:  "https://example.com",
			ScannerData: map[string]interface{}{
				"contrastData": map[string]interface{}{
					"contrastRatio":         2.07,
					"expectedContrastRatio": "4.5:1",
					"fgColor":               "#b4b4b4",
					"bgColor":               "#ffffff",
				},
			},
		},
		{
			Id:       "issue-sec",
			Scanner:  "security-headers",
			RuleId:   "missing-csp",
			Severity: report.IssueSeverityMinor,
			Title:    "Missing CSP",
			PageId:   "page-1",
			PageUrl:  "https://example.com",
			ScannerData: map[string]interface{}{
				"headerName": "content-security-policy",
			},
		},
		{
			Id:       "issue-link",
			Scanner:  "link-checker",
			RuleId:   "broken-link",
			Severity: report.IssueSeveritySerious,
			Title:    "Broken link",
			PageId:   "page-1",
			PageUrl:  "https://example.com",
			ScannerData: map[string]interface{}{
				"links": []interface{}{
					map[string]interface{}{
						"url":    "https://example.com/404",
						"status": 404,
					},
				},
			},
		},
	}

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:    FormatText,
		MaxIssues: 10,
	})
	testsupport.RequireNoErr(t, err)

	output := buf.String()
	if strings.Contains(output, `"missing": [`) || strings.Contains(output, `"contrastData"`) {
		t.Fatalf("Details should not dump raw indented JSON:\n%s", output)
	}

	for _, want := range []string{
		"Details: missing=og:title, og:description",
		"Details: contrast 2.07:1 (expected 4.5:1) · fg #b4b4b4 on bg #ffffff",
		"Details: header=content-security-policy",
		"Details: https://example.com/404 (HTTP 404)",
	} {
		if !strings.Contains(output, want) {
			t.Fatalf("text output missing %q:\n%s", want, output)
		}
	}
}

func TestRenderUnifiedReport_TextOccurrences_FailureSummaryOnly(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-text-summary-only", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)

	failureSummary := "Element has no accessible name"
	doc.Issues = []report.IssueDetail{
		{
			Id:       "issue-1",
			Scanner:  "axe",
			RuleId:   "button-name",
			Severity: report.IssueSeveritySerious,
			Title:    "Button name missing",
			PageUrl:  "https://example.com",
			Occurrences: []report.IssueOccurrence{
				{FailureSummary: &failureSummary},
			},
		},
	}

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:         FormatText,
		MaxIssues:      10,
		MaxOccurrences: 3,
	})
	testsupport.RequireNoErr(t, err)

	output := buf.String()
	if !strings.Contains(output, "Occurrences (1 of 1):") {
		t.Fatalf("expected occurrences header:\n%s", output)
	}

	if !strings.Contains(output, "1. Element has no accessible name") {
		t.Fatalf("expected failure summary occurrence detail:\n%s", output)
	}
}

func TestRenderUnifiedReport_LighthouseScoresText(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-lh-text", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)
	doc.Summary.LighthouseCategories = []report.LighthouseCategorySummary{
		{Id: "performance", Title: "Performance", AvgScore: 0.85},
		{Id: "seo", Title: "SEO", AvgScore: 0.91},
	}

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:    FormatText,
		MaxIssues: 10,
	})
	testsupport.RequireNoErr(t, err)

	output := buf.String()
	if !strings.Contains(output, "Lighthouse: performance=0.85 seo=0.91") {
		t.Fatalf("text output missing Lighthouse line:\n%s", output)
	}
}

func TestRenderUnifiedReport_SummaryOnly(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-summ", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:      FormatMarkdown,
		MaxIssues:   10,
		SummaryOnly: true,
	})
	testsupport.RequireNoErr(t, err)

	output := buf.String()
	if strings.Contains(output, "## Findings") {
		t.Fatalf("summary-only should skip findings:\n%s", output)
	}

	if !strings.Contains(output, "## Scan Summary") {
		t.Fatalf("summary-only should include summary:\n%s", output)
	}

	if !strings.Contains(output, "| Critical | Serious |") {
		t.Fatalf("summary-only should include severity totals:\n%s", output)
	}
}

func TestRenderUnifiedReport_SummaryOnlyText(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-summ-text", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:      FormatText,
		MaxIssues:   10,
		SummaryOnly: true,
	})
	testsupport.RequireNoErr(t, err)

	output := buf.String()
	if strings.Contains(output, "\nIssues:\n") {
		t.Fatalf("summary-only text should skip issues section:\n%s", output)
	}

	if strings.Contains(output, "Critical issue") {
		t.Fatalf("summary-only text should not contain issue details:\n%s", output)
	}
}

func TestRenderUnifiedReport_FailSeverity(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-fail", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:       FormatText,
		MaxIssues:    10,
		FailSeverity: "critical",
	})

	var ece exitcode.Error
	if !errors.As(err, &ece) {
		t.Fatalf("expected exitcode.Error, got %v", err)
	}

	testsupport.RequireEqual(t, ece.Code, 1, "exit code")
}

func TestRenderUnifiedReport_FailSeverity_NoMatch(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-fail-no", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)
	doc.Issues = []report.IssueDetail{
		{Id: "a", Severity: report.IssueSeverityMinor},
	}

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:       FormatText,
		MaxIssues:    10,
		FailSeverity: "critical",
	})
	testsupport.RequireNoErr(t, err)
}

func TestRenderUnifiedReport_FailSeverity_UsesFilteredIssues(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-fail-filtered", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)

	a11y := "accessibility"
	seo := "seo"
	doc.Issues = []report.IssueDetail{
		{
			Id:       "a",
			Scanner:  "axe",
			RuleId:   "r1",
			Severity: report.IssueSeveritySerious,
			Title:    "A11y serious",
			Category: &a11y,
			PageUrl:  "https://example.com",
		},
		{
			Id:       "b",
			Scanner:  "seo",
			RuleId:   "r2",
			Severity: report.IssueSeverityMinor,
			Title:    "SEO minor",
			Category: &seo,
			PageUrl:  "https://example.com",
		},
	}

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:       FormatText,
		MaxIssues:    10,
		Categories:   []string{"seo"},
		FailSeverity: "serious",
	})
	testsupport.RequireNoErr(t, err)
}

func TestRenderUnifiedReport_FailSeverity_Invalid(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-fail-invalid", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:       FormatText,
		MaxIssues:    10,
		FailSeverity: "warning",
	})
	if err == nil {
		t.Fatal("expected invalid fail severity error")
	}
}

func TestRenderUnifiedReport_SeverityFilter(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-sev-filter", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:     FormatMarkdown,
		MaxIssues:  10,
		Severities: []string{"critical"},
	})
	testsupport.RequireNoErr(t, err)

	output := buf.String()
	if !strings.Contains(output, "Critical issue") {
		t.Fatalf("filtered output should contain critical issue:\n%s", output)
	}

	if strings.Contains(output, "Minor issue") {
		t.Fatalf("filtered output should not contain minor issue:\n%s", output)
	}

	if !strings.Contains(output, "after output limits and filters") {
		t.Fatalf("filtered output should show severity filter:\n%s", output)
	}
}

func TestRenderUnifiedReport_CategoryFilter(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-cat-filter", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)

	a11y := "accessibility"
	seo := "seo"
	doc.Issues = []report.IssueDetail{
		{
			Id:       "a",
			Scanner:  "axe",
			RuleId:   "r1",
			Severity: report.IssueSeverityCritical,
			Title:    "A11y issue",
			Category: &a11y,
			PageUrl:  "https://example.com",
		},
		{
			Id:       "b",
			Scanner:  "seo",
			RuleId:   "r2",
			Severity: report.IssueSeveritySerious,
			Title:    "SEO issue",
			Category: &seo,
			PageUrl:  "https://example.com",
		},
	}

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:     FormatMarkdown,
		MaxIssues:  10,
		Categories: []string{"accessibility"},
	})
	testsupport.RequireNoErr(t, err)

	output := buf.String()
	if !strings.Contains(output, "A11y issue") {
		t.Fatalf("filtered output should contain a11y issue:\n%s", output)
	}

	if strings.Contains(output, "SEO issue") {
		t.Fatalf("filtered output should not contain SEO issue:\n%s", output)
	}
}

func TestRenderUnifiedReport_TerminalGroupingSubScoresAndANSI(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-grouped", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)
	passed := 42
	doc.Summary.PassedRulesCount = &passed
	doc.Summary.CategoryScores = []report.CategoryScoreSummary{
		{
			Category:   report.DomainCategoryAccessibility,
			Label:      "Accessibility",
			Score:      92,
			ScoreGrade: "A",
			IssueCount: 0,
		},
		{
			Category:   report.DomainCategorySecurity,
			Label:      "Security",
			Score:      68,
			ScoreGrade: "D",
			IssueCount: 4,
		},
	}

	originScope := report.IssueScopeOrigin
	fixText := "Add a Content-Security-Policy response header."
	doc.Issues = []report.IssueDetail{
		{
			Id:          "csp-1",
			Scanner:     "security-headers",
			RuleId:      "missing-csp",
			Severity:    report.IssueSeverityModerate,
			Title:       "Missing Content-Security-Policy",
			Description: "CSP mitigates XSS.",
			HowToFix:    &fixText,
			Scope:       &originScope,
			PageUrl:     "https://example.com/a",
		},
		{
			Id:          "csp-2",
			Scanner:     "security-headers",
			RuleId:      "missing-csp",
			Severity:    report.IssueSeverityModerate,
			Title:       "Missing Content-Security-Policy",
			Description: "CSP mitigates XSS.",
			HowToFix:    &fixText,
			Scope:       &originScope,
			PageUrl:     "https://example.com/b",
		},
		{
			Id:          "csp-3",
			Scanner:     "security-headers",
			RuleId:      "missing-csp",
			Severity:    report.IssueSeverityModerate,
			Title:       "Missing Content-Security-Policy",
			Description: "CSP mitigates XSS.",
			HowToFix:    &fixText,
			Scope:       &originScope,
			PageUrl:     "https://example.com/c",
		},
		{
			Id:          "csp-4",
			Scanner:     "security-headers",
			RuleId:      "missing-csp",
			Severity:    report.IssueSeverityModerate,
			Title:       "Missing Content-Security-Policy",
			Description: "CSP mitigates XSS.",
			HowToFix:    &fixText,
			Scope:       &originScope,
			PageUrl:     "https://example.com/d",
		},
	}

	var plainBuf bytes.Buffer
	testsupport.RequireNoErr(t, UnifiedReport(&plainBuf, "http://localhost:8080", status, doc, Options{
		Format:         FormatText,
		MaxIssues:      10,
		MaxOccurrences: 2,
	}))

	plain := plainBuf.String()
	if strings.Contains(plain, "\x1b[") {
		t.Fatalf("non-TTY buffer must not contain ANSI sequences:\n%s", plain)
	}

	if strings.Count(plain, "Missing Content-Security-Policy") != 1 {
		t.Fatalf("expected multi-page rule to be grouped once:\n%s", plain)
	}

	for _, want := range []string{
		"Domain scores: Accessibility 92 (A) · Security 68 (D)",
		"Passed checks: 42",
		"— 4 issues across 4 pages",
		"[origin-wide]",
		"Fix: Add a Content-Security-Policy response header.",
		"Affected pages (3 of 4):",
		"... and 1 more page(s)",
	} {
		if !strings.Contains(plain, want) {
			t.Fatalf("grouped terminal output missing %q:\n%s", want, plain)
		}
	}

	var ansiBuf bytes.Buffer

	_, _, filters, err := validatedFilteredIssues(doc, Options{MaxIssues: 10})
	testsupport.RequireNoErr(t, err)
	testsupport.RequireNoErr(
		t,
		writeSummaryReportWithStyler(
			&ansiBuf,
			"http://localhost:8080",
			status,
			doc,
			filters,
			2,
			false,
			newANSIStyler(true),
		),
	)

	if !strings.Contains(ansiBuf.String(), "\x1b[") {
		t.Fatalf("expected ANSI escape sequences when styler enabled:\n%s", ansiBuf.String())
	}
}

func TestRenderUnifiedReport_MarkdownDispositionsAndRemediation(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-md-disp", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)
	afterCode := `<meta name="description" content="Acme Ledger billing">`
	lang := "html"

	doc.Assessment = &report.ReportAssessment{
		Profile:       report.ScanProfileStaging,
		Actionable:    1,
		NeedsReview:   1,
		Expected:      1,
		PolicyVersion: "1.0",
		DispositionByIssue: map[string]report.FindingDisposition{
			"act-1": report.FindingDispositionActionable,
			"rev-1": report.FindingDispositionNeedsReview,
			"exp-1": report.FindingDispositionExpected,
		},
	}

	doc.Issues = []report.IssueDetail{
		{
			Id:       "act-1",
			Scanner:  "seo",
			RuleId:   "seo-meta-description",
			Severity: report.IssueSeveritySerious,
			Title:    "Missing meta description",
			PageUrl:  "https://staging.example.com",
			Remediation: &report.IssueRemediation{
				AfterCode: &afterCode,
				Language:  &lang,
			},
		},
		{
			Id:       "rev-1",
			Scanner:  "axe",
			RuleId:   "color-contrast",
			Severity: report.IssueSeverityModerate,
			Title:    "Contrast needs review",
			PageUrl:  "https://staging.example.com",
		},
		{
			Id:       "exp-1",
			Scanner:  "seo",
			RuleId:   "seo-noindex-detected",
			Severity: report.IssueSeveritySerious,
			Title:    "Noindex detected on staging",
			PageUrl:  "https://staging.example.com",
		},
	}

	var buf bytes.Buffer
	testsupport.RequireNoErr(t, UnifiedReport(&buf, "https://stageflow.org", status, doc, Options{
		Format: FormatMarkdown,
	}))

	md := buf.String()
	for _, want := range []string{
		"<!-- stageflow-report -->",
		"### Actionable Findings",
		"### Needs Manual Review",
		"### Expected (Staging)",
		"**[Serious] Missing meta description**",
		"```html",
		afterCode,
	} {
		if !strings.Contains(md, want) {
			t.Fatalf("markdown missing %q:\n%s", want, md)
		}
	}
}

func TestRenderUnifiedReport_CoreWebVitalsAndSEOSpecialistHighlights(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-cwv-seo", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)

	lcp := 1800.0
	cls := 0.05
	tbt := 150.0
	fcp := 950.0
	ttfb := 120.0
	doc.Pages = []report.PageSummary{
		{
			Id:  "page-1",
			Url: "https://example.com/",
			CoreWebVitals: &report.PageCoreWebVitals{
				LcpMs:  &lcp,
				Cls:    &cls,
				TbtMs:  &tbt,
				FcpMs:  &fcp,
				TtfbMs: &ttfb,
			},
		},
	}

	doc.Issues = []report.IssueDetail{
		{
			Id:       "mkt-1",
			Scanner:  "marketing-seo",
			RuleId:   "marketing-seo-title-pixel-truncation",
			Severity: report.IssueSeverityModerate,
			Title:    "SERP Title Truncated",
			PageId:   "page-1",
			PageUrl:  "https://example.com/",
			ScannerData: map[string]any{
				"pixelWidth":       642,
				"maxRecommendedPx": 580,
			},
		},
		{
			Id:       "schema-1",
			Scanner:  "schema-seo",
			RuleId:   "schema-seo-local-business",
			Severity: report.IssueSeveritySerious,
			Title:    "Missing Rich Results fields",
			PageId:   "page-1",
			PageUrl:  "https://example.com/",
			ScannerData: map[string]any{
				"schemaType":      "LocalBusiness",
				"missingRequired": []string{"address", "telephone"},
			},
		},
		{
			Id:       "sitemap-1",
			Scanner:  "sitemap-seo",
			RuleId:   "sitemap-seo-broken-image-loc",
			Severity: report.IssueSeverityModerate,
			Title:    "Broken image sitemap entry",
			PageId:   "page-1",
			PageUrl:  "https://example.com/",
			ScannerData: map[string]any{
				"sitemapUrl":   "https://example.com/sitemap.xml",
				"status":       404,
				"brokenImages": []string{"https://example.com/missing.jpg"},
			},
		},
	}

	var textBuf bytes.Buffer
	testsupport.RequireNoErr(t, UnifiedReport(&textBuf, "http://localhost:8080", status, doc, Options{
		Format:    FormatText,
		MaxIssues: 10,
	}))

	textOut := textBuf.String()
	for _, want := range []string{
		"Core Web Vitals: LCP=1800ms · CLS=0.05 · TBT=150ms · FCP=950ms · TTFB=120ms",
		"Details: width=642px (max 580px)",
		"Details: type=LocalBusiness · missingRequired=address, telephone",
		"Details: sitemap=https://example.com/sitemap.xml · HTTP 404 · brokenImages=https://example.com/missing.jpg",
	} {
		if !strings.Contains(textOut, want) {
			t.Fatalf("text output missing %q:\n%s", want, textOut)
		}
	}

	var mdBuf bytes.Buffer
	testsupport.RequireNoErr(t, UnifiedReport(&mdBuf, "http://localhost:8080", status, doc, Options{
		Format:    FormatMarkdown,
		MaxIssues: 10,
	}))

	mdOut := mdBuf.String()
	for _, want := range []string{
		"### Core Web Vitals",
		"| LCP | 1800ms |",
		"| CLS | 0.05 |",
		"| TBT | 150ms |",
		"| FCP | 950ms |",
		"| TTFB | 120ms |",
	} {
		if !strings.Contains(mdOut, want) {
			t.Fatalf("markdown output missing %q:\n%s", want, mdOut)
		}
	}
}

func TestRenderUnifiedReport_ContentSEOHighlightsAndDomainFallback(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-content-seo", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)
	doc.Summary.CategoryScores = nil
	doc.Assessment = nil
	doc.Scanners = []report.ScannerSummary{{Id: "content-seo", Status: report.ScannerStatusSuccess}}
	doc.Issues = []report.IssueDetail{
		{
			Id:       "content-1",
			Scanner:  "content-seo",
			RuleId:   "content-seo-thin-main-copy",
			Severity: report.IssueSeverityModerate,
			Title:    "Thin editorial copy",
			PageId:   "page-1",
			PageUrl:  "https://example.com/services",
			ScannerData: map[string]any{
				"editorialWordCount":      112,
				"minRecommendedWords":     250,
				"maxSimilarityPct":        86,
				"sharedKeywordStems":      []string{"plumb", "drain"},
				"crawlDepth":              4,
				"incomingContextualLinks": 0,
			},
		},
		{
			Id:       "content-2",
			Scanner:  "content-seo",
			RuleId:   "content-seo-eeat-nap",
			Severity: report.IssueSeveritySerious,
			Title:    "Heavy images and E-E-A-T gaps",
			PageId:   "page-1",
			PageUrl:  "https://example.com/services",
			ScannerData: map[string]any{
				"flaggedImages": []any{
					map[string]any{"src": "https://example.com/hero.png", "sizeKB": 1480, "format": "png"},
				},
				"missingTrustSignals": []string{"privacy-policy", "author-byline"},
				"phoneDiscrepancies": []any{
					map[string]any{"pageUrl": "/contact", "phone": "+1-555-0100"},
				},
			},
		},
		{
			Id:       "content-fallback",
			Scanner:  "content-seo",
			RuleId:   "content-seo-duplicate",
			Severity: report.IssueSeverityMinor,
			Title:    "Duplicate doorway page",
			PageId:   "page-1",
			PageUrl:  "https://example.com/services",
			ScannerData: map[string]any{
				"peerUrls": []string{"https://example.com/services-2"},
			},
		},
	}

	var buf bytes.Buffer
	testsupport.RequireNoErr(t, UnifiedReport(&buf, "http://localhost:8080", status, doc, Options{
		Format:    FormatText,
		MaxIssues: 10,
	}))

	out := buf.String()
	for _, want := range []string{
		"Domain scores: SEO 87 (B)",
		"Details: editorialWordCount=112 (min 250) · maxSimilarityPct=86% · sharedKeywordStems=plumb, drain · crawlDepth=4 · incomingContextualLinks=0",
		"Details: flaggedImages=https://example.com/hero.png (1480 KB, png) · missingTrustSignals=privacy-policy, author-byline · phoneDiscrepancies=/contact (+1-555-0100)",
		"Details: peerUrls=https://example.com/services-2",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("content-seo text output missing %q:\n%s", want, out)
		}
	}
}

func TestRenderUnifiedReport_JSONNotTruncatedByDefaultOver200Issues(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-250-issues", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)

	const issueCount = 250

	doc.Issues = make([]report.IssueDetail, issueCount)
	for i := range issueCount {
		doc.Issues[i] = report.IssueDetail{
			Id:           fmt.Sprintf("issue-%03d", i),
			Scanner:      "axe",
			RuleId:       "color-contrast",
			Severity:     report.IssueSeverityModerate,
			Title:        "Contrast finding",
			Description:  "Insufficient contrast",
			PageId:       "page-1",
			PageUrl:      fmt.Sprintf("https://example.com/page-%03d", i),
			ElementCount: 1,
		}
	}

	doc.Summary.TotalIssues = issueCount

	var flags ReportFlags

	cmd := &cobra.Command{Use: "scan"}
	BindReportFlags(cmd, &flags, true)

	var jsonBuf bytes.Buffer
	testsupport.RequireNoErr(
		t,
		UnifiedReport(&jsonBuf, "http://localhost:8080", status, doc, flags.RenderOptions(FormatJSON)),
	)

	var payload ReportEnvelope
	testsupport.RequireNoErr(t, json.Unmarshal(jsonBuf.Bytes(), &payload))
	testsupport.RequireEqual(t, len(payload.Report.Issues), issueCount, "all 250 JSON issues emitted")
	testsupport.RequireEqual(t, payload.Filters.Truncated, false, "JSON report not truncated by default")
	testsupport.RequireEqual(t, payload.Filters.MaxIssues, 0, "JSON max_issues=0 unlimited by default")

	var textBuf bytes.Buffer
	testsupport.RequireNoErr(
		t,
		UnifiedReport(&textBuf, "http://localhost:8080", status, doc, flags.RenderOptions(FormatText)),
	)

	if !strings.Contains(textBuf.String(), "Issues: 200 returned (truncated from 250; max=200)") {
		t.Fatalf("expected human text format to retain DefaultMaxIssues=200:\n%s", textBuf.String())
	}
}

func TestRenderUnifiedReport_ActionableFailOnEvaluatedBeforeMaxIssuesTruncation(t *testing.T) {
	status := apiclient.JobStatus{ID: "job-actionable-trunc", State: apiclient.JobStateDone}
	doc := testsupport.SampleReport(status.ID)

	seo := "seo"
	a11y := "accessibility"
	doc.Assessment = &report.ReportAssessment{
		Profile:       report.ScanProfileStaging,
		Actionable:    2,
		Expected:      1,
		PolicyVersion: "1.0",
		DispositionByIssue: map[string]report.FindingDisposition{
			"seo-expected":   report.FindingDispositionExpected,
			"seo-actionable": report.FindingDispositionActionable,
			"a11y-critical":  report.FindingDispositionActionable,
		},
	}
	doc.Issues = []report.IssueDetail{
		{
			Id:           "seo-expected",
			Scanner:      "seo",
			RuleId:       "seo-noindex",
			Severity:     report.IssueSeverityCritical,
			Title:        "Expected staging noindex",
			Description:  "Noindex directive detected on staging.",
			Category:     &seo,
			PageId:       "page-1",
			PageUrl:      "https://staging.example.com/",
			ElementCount: 1,
		},
		{
			Id:           "seo-actionable",
			Scanner:      "seo",
			RuleId:       "seo-meta-description",
			Severity:     report.IssueSeverityModerate,
			Title:        "Missing meta description",
			Description:  "Page is missing a meta description.",
			Category:     &seo,
			PageId:       "page-1",
			PageUrl:      "https://staging.example.com/",
			ElementCount: 1,
		},
		{
			Id:           "a11y-critical",
			Scanner:      "axe",
			RuleId:       "image-alt",
			Severity:     report.IssueSeverityCritical,
			Title:        "Missing alt text",
			Description:  "Image is missing an alt attribute.",
			Category:     &a11y,
			PageId:       "page-1",
			PageUrl:      "https://staging.example.com/",
			ElementCount: 1,
		},
	}

	var buf bytes.Buffer

	err := UnifiedReport(&buf, "https://stageflow.org/prefix/", status, doc, Options{
		Format:       FormatJSON,
		MaxIssues:    1,
		Categories:   []string{"seo"},
		GatePolicy:   "actionable",
		FailSeverity: "moderate",
	})

	var ece exitcode.Error
	if !errors.As(err, &ece) || ece.Code != 1 {
		t.Fatalf("expected exitcode.Error(1) even when truncated to max-issues=1, got %v", err)
	}

	var payload ReportEnvelope
	testsupport.RequireNoErr(t, json.Unmarshal(buf.Bytes(), &payload))
	testsupport.RequireEqual(t, len(payload.Report.Issues), 1, "rendered output still truncated to 1")
	testsupport.RequireEqual(t, payload.Report.Issues[0].Id, "seo-expected", "highest severity rendered first")
	testsupport.RequireEqual(
		t,
		payload.Links.Job,
		"https://stageflow.org/prefix/api/v1/jobs/job-actionable-trunc",
		"job link preserves base path prefix",
	)
}
