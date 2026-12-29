package aggregate

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
	"github.com/mattboback/stageflow/libs/go/models"
)

//nolint:gocyclo // Test function covers multiple aggregation scenarios
func TestBuildAggregatedReportSuccess(t *testing.T) {
	ctx := context.Background()
	mem := newMemoryFiles()

	aggregator := New(mem)

	now := time.Now().UTC()

	axeResults := report.UnifiedReportV2{
		Version: reportVersion,
		Meta: report.ReportMeta{
			JobId:       "job-1",
			BaseUrl:     stringPtr("https://example.com"),
			ScannedAt:   &now,
			CompletedAt: &now,
		},
		Summary: report.ReportSummary{
			TotalIssues: 2,
			BySeverity: report.SeverityCounts{
				Critical: 1,
				Serious:  1,
				Moderate: 0,
				Minor:    0,
			},
			PagesScanned:    1,
			PagesWithIssues: 1,
		},
		Pages: []report.PageSummary{
			{
				Id:         "page-1",
				Url:        "https://example.com/",
				Path:       stringPtr("/"),
				IssueCount: 2,
				BySeverity: &report.SeverityCounts{Critical: 1, Serious: 1, Moderate: 0, Minor: 0},
				DurationMs: 0,
			},
		},
		Issues: []report.IssueDetail{
			{
				Id:           "axe-1",
				Scanner:      "axe",
				RuleId:       "color-contrast",
				Severity:     report.IssueSeveritySerious,
				Title:        "Color contrast",
				Description:  "Insufficient color contrast",
				HelpUrl:      stringPtr("https://dequeuniversity.com/rules/axe/4.0/color-contrast"),
				PageId:       "page-1",
				PageUrl:      "https://example.com/",
				ElementCount: 1,
			},
			{
				Id:           "axe-2",
				Scanner:      "axe",
				RuleId:       "image-alt",
				Severity:     report.IssueSeverityCritical,
				Title:        "Images must have alt text",
				Description:  "Missing alt text",
				PageId:       "page-1",
				PageUrl:      "https://example.com/",
				ElementCount: 1,
				Occurrences: []report.IssueOccurrence{
					{Selector: stringPtr("img.hero")},
				},
			},
		},
		Scanners: []report.ScannerSummary{
			{
				Id:          "axe",
				Status:      report.ScannerStatusSuccess,
				IssueCount:  intPtr(2),
				Severity:    &report.SeverityCounts{Critical: 1, Serious: 1, Moderate: 0, Minor: 0},
				ToolVersion: stringPtr("test"),
				StartedAt:   &now,
				CompletedAt: &now,
				DurationMs:  floatPtr(100),
				ResultsPath: stringPtr("job-1/axe/results.json"),
			},
		},
		Artifacts: nil,
		Errors:    nil,
	}

	lighthouseResults := report.UnifiedReportV2{
		Version: reportVersion,
		Meta: report.ReportMeta{
			JobId:       "job-1",
			BaseUrl:     stringPtr("https://example.com"),
			ScannedAt:   &now,
			CompletedAt: &now,
		},
		Summary: report.ReportSummary{
			TotalIssues: 2,
			BySeverity: report.SeverityCounts{
				Critical: 0,
				Serious:  0,
				Moderate: 1,
				Minor:    1,
			},
			PagesScanned:    2,
			PagesWithIssues: 2,
		},
		Pages: []report.PageSummary{
			{
				Id:         "page-1",
				Url:        "https://example.com/",
				Path:       stringPtr("/"),
				IssueCount: 1,
				BySeverity: &report.SeverityCounts{Critical: 0, Serious: 0, Moderate: 1, Minor: 0},
				DurationMs: 0,
			},
			{
				Id:         "page-2",
				Url:        "https://example.com/about",
				Path:       stringPtr("/about"),
				IssueCount: 1,
				BySeverity: &report.SeverityCounts{Critical: 0, Serious: 0, Moderate: 0, Minor: 1},
				DurationMs: 0,
			},
		},
		Issues: []report.IssueDetail{
			{
				Id:           "lh-1",
				Scanner:      "lighthouse",
				RuleId:       "lh-performance",
				Severity:     report.IssueSeverityModerate,
				Title:        "Performance opportunity",
				Description:  "Improve performance",
				PageId:       "page-1",
				PageUrl:      "https://example.com/",
				ElementCount: 1,
			},
			{
				Id:           "lh-2",
				Scanner:      "lighthouse",
				RuleId:       "lh-seo",
				Severity:     report.IssueSeverityMinor,
				Title:        "SEO opportunity",
				Description:  "Improve SEO",
				PageId:       "page-2",
				PageUrl:      "https://example.com/about",
				ElementCount: 1,
			},
		},
		Scanners: []report.ScannerSummary{
			{
				Id:          "lighthouse",
				Status:      report.ScannerStatusSuccess,
				IssueCount:  intPtr(2),
				Severity:    &report.SeverityCounts{Critical: 0, Serious: 0, Moderate: 1, Minor: 1},
				ToolVersion: stringPtr("test"),
				StartedAt:   &now,
				CompletedAt: &now,
				DurationMs:  floatPtr(200),
				ResultsPath: stringPtr("job-1/lighthouse/results.json"),
			},
		},
		Artifacts: nil,
		Errors:    nil,
	}

	axeBytes, err := json.Marshal(axeResults)
	if err != nil {
		t.Fatalf("marshal axe results: %v", err)
	}

	lhBytes, err := json.Marshal(lighthouseResults)
	if err != nil {
		t.Fatalf("marshal lighthouse results: %v", err)
	}

	mem.files["job-1/axe/results.json"] = axeBytes
	mem.files["job-1/lighthouse/results.json"] = lhBytes

	job := &models.Job{
		ID:               "job-1",
		ExpectedScanners: []string{"axe", "lighthouse"},
		ScannerResults: map[string]*models.ScannerResult{
			"axe": {
				ScannerType: "axe",
				ResultsPath: "job-1/axe/results.json",
				Success:     true,
			},
			"lighthouse": {
				ScannerType: "lighthouse",
				ResultsPath: "job-1/lighthouse/results.json",
				Success:     true,
			},
		},
	}

	reportKey, totalIssues, err := aggregator.BuildAggregatedReport(ctx, job)
	if err != nil {
		t.Fatalf("buildAggregatedReport: %v", err)
	}

	if totalIssues != 4 {
		t.Fatalf("expected returned totalIssues=4, got %d", totalIssues)
	}

	if reportKey != "job-1/report.json" {
		t.Fatalf("expected report key job-1/report.json, got %s", reportKey)
	}

	reportBytes := mem.files[reportKey]

	var aggReport report.UnifiedReportV2
	if unmarshalErr := json.Unmarshal(reportBytes, &aggReport); unmarshalErr != nil {
		t.Fatalf("unmarshal report: %v", unmarshalErr)
	}

	if aggReport.Version != reportVersion {
		t.Fatalf("expected version %s, got %s", reportVersion, aggReport.Version)
	}

	if aggReport.Meta.JobId != "job-1" {
		t.Fatalf("expected job-1, got %s", aggReport.Meta.JobId)
	}

	if aggReport.Summary.TotalIssues != 4 {
		t.Fatalf("expected 4 total issues, got %d", aggReport.Summary.TotalIssues)
	}

	if aggReport.Summary.ByScanner["axe"] != 2 || aggReport.Summary.ByScanner["lighthouse"] != 2 {
		t.Fatalf("unexpected byScanner counts: %#v", aggReport.Summary.ByScanner)
	}

	if aggReport.Summary.PagesScanned != 2 {
		t.Fatalf("expected 2 pages, got %d", aggReport.Summary.PagesScanned)
	}

	page1 := aggReport.Pages[0]
	if page1.Id != "page-1" || page1.IssueCount != 3 {
		t.Fatalf("expected merged page-1 with 3 issues, got %#v", page1)
	}

	if aggReport.Summary.BySeverity.Critical != 1 || aggReport.Summary.BySeverity.Serious != 1 ||
		aggReport.Summary.BySeverity.Moderate != 1 ||
		aggReport.Summary.BySeverity.Minor != 1 {
		t.Fatalf("unexpected severity totals: %#v", aggReport.Summary.BySeverity)
	}
}

func TestBuildAggregatedReportDedupByScanner(t *testing.T) {
	ctx := context.Background()
	mem := newMemoryFiles()

	aggregator := New(mem)

	now := time.Now().UTC()

	// Both scanners report the same image-alt issue on the same page.
	axeResults := report.UnifiedReportV2{
		Version: reportVersion,
		Meta: report.ReportMeta{
			JobId:       "job-dedup",
			BaseUrl:     stringPtr("https://example.com"),
			ScannedAt:   &now,
			CompletedAt: &now,
		},
		Summary: report.ReportSummary{
			TotalIssues: 1,
			BySeverity: report.SeverityCounts{
				Critical: 1,
			},
			PagesScanned:    1,
			PagesWithIssues: 1,
		},
		Pages: []report.PageSummary{
			{
				Id:         "page-1",
				Url:        "https://example.com/",
				IssueCount: 1,
				DurationMs: 0,
			},
		},
		Issues: []report.IssueDetail{
			{
				Id:           "axe-1",
				Scanner:      "axe",
				RuleId:       "image-alt",
				Severity:     report.IssueSeverityCritical,
				Title:        "Image alt",
				Description:  "Missing alt",
				PageId:       "page-1",
				PageUrl:      "https://example.com/",
				ElementCount: 1,
				Occurrences: []report.IssueOccurrence{
					{Selector: stringPtr("img.hero")},
				},
			},
		},
		Scanners: []report.ScannerSummary{
			{
				Id:          "axe",
				Status:      report.ScannerStatusSuccess,
				IssueCount:  intPtr(1),
				StartedAt:   &now,
				CompletedAt: &now,
				DurationMs:  floatPtr(100),
			},
		},
	}

	lighthouseResults := report.UnifiedReportV2{
		Version: reportVersion,
		Meta: report.ReportMeta{
			JobId:       "job-dedup",
			BaseUrl:     stringPtr("https://example.com"),
			ScannedAt:   &now,
			CompletedAt: &now,
		},
		Summary: report.ReportSummary{
			TotalIssues: 1,
			BySeverity: report.SeverityCounts{
				Critical: 1,
			},
			PagesScanned:    1,
			PagesWithIssues: 1,
		},
		Pages: []report.PageSummary{
			{
				Id:         "page-1",
				Url:        "https://example.com/",
				IssueCount: 1,
				DurationMs: 0,
			},
		},
		Issues: []report.IssueDetail{
			{
				Id:           "lh-1",
				Scanner:      "lighthouse",
				RuleId:       "image-alt",
				Severity:     report.IssueSeverityCritical,
				Title:        "Image alt",
				Description:  "Missing alt",
				PageId:       "page-1",
				PageUrl:      "https://example.com/",
				ElementCount: 1,
				Occurrences: []report.IssueOccurrence{
					{Selector: stringPtr("img.hero")},
				},
			},
		},
		Scanners: []report.ScannerSummary{
			{
				Id:          "lighthouse",
				Status:      report.ScannerStatusSuccess,
				IssueCount:  intPtr(1),
				StartedAt:   &now,
				CompletedAt: &now,
				DurationMs:  floatPtr(200),
			},
		},
	}

	axeBytes, _ := json.Marshal(axeResults)
	lhBytes, _ := json.Marshal(lighthouseResults)
	mem.files["job-dedup/axe/results.json"] = axeBytes
	mem.files["job-dedup/lighthouse/results.json"] = lhBytes

	job := &models.Job{
		ID:               "job-dedup",
		ExpectedScanners: []string{"axe", "lighthouse"},
		ScannerResults: map[string]*models.ScannerResult{
			"axe":        {ScannerType: "axe", ResultsPath: "job-dedup/axe/results.json", Success: true},
			"lighthouse": {ScannerType: "lighthouse", ResultsPath: "job-dedup/lighthouse/results.json", Success: true},
		},
	}

	reportKey, totalIssues, err := aggregator.BuildAggregatedReport(ctx, job)
	if err != nil {
		t.Fatalf("buildAggregatedReport: %v", err)
	}

	if totalIssues != 1 {
		t.Fatalf("expected returned totalIssues=1, got %d", totalIssues)
	}

	reportBytes := mem.files[reportKey]

	var aggReport report.UnifiedReportV2
	if unmarshalErr := json.Unmarshal(reportBytes, &aggReport); unmarshalErr != nil {
		t.Fatalf("unmarshal report: %v", unmarshalErr)
	}

	// After dedup: one issue remains (axe wins with higher priority).
	if aggReport.Summary.TotalIssues != 1 {
		t.Fatalf("expected 1 deduplicated issue, got %d", aggReport.Summary.TotalIssues)
	}

	if len(aggReport.Issues) != 1 {
		t.Fatalf("expected 1 issue in array, got %d", len(aggReport.Issues))
	}

	if aggReport.Issues[0].Scanner != "axe" {
		t.Fatalf("expected axe issue to win dedup, got scanner=%s", aggReport.Issues[0].Scanner)
	}

	// byScanner must reflect deduplicated counts: only axe=1, no lighthouse entry.
	byScannerSum := 0
	for _, count := range aggReport.Summary.ByScanner {
		byScannerSum += count
	}

	if byScannerSum != aggReport.Summary.TotalIssues {
		t.Fatalf(
			"byScanner sum=%d != totalIssues=%d (byScanner=%v)",
			byScannerSum,
			aggReport.Summary.TotalIssues,
			aggReport.Summary.ByScanner,
		)
	}

	if aggReport.Summary.ByScanner["axe"] != 1 {
		t.Fatalf("expected byScanner[axe]=1, got %d", aggReport.Summary.ByScanner["axe"])
	}

	// Page-level counts must also reflect deduplication.
	if len(aggReport.Pages) != 1 {
		t.Fatalf("expected 1 page, got %d", len(aggReport.Pages))
	}

	if aggReport.Pages[0].IssueCount != 1 {
		t.Fatalf("expected page issueCount=1 after dedup, got %d", aggReport.Pages[0].IssueCount)
	}

	if aggReport.Pages[0].BySeverity == nil {
		t.Fatal("expected page bySeverity to be set")
	}

	if aggReport.Pages[0].BySeverity.Critical != 1 {
		t.Fatalf("expected page critical=1, got %d", aggReport.Pages[0].BySeverity.Critical)
	}

	if aggReport.Summary.PagesWithIssues != 1 {
		t.Fatalf("expected pagesWithIssues=1, got %d", aggReport.Summary.PagesWithIssues)
	}
}

func TestBuildAggregatedReportNoSuccess(t *testing.T) {
	ctx := context.Background()
	mem := newMemoryFiles()

	aggregator := New(mem)

	job := &models.Job{
		ID:               "job-2",
		ExpectedScanners: []string{"axe"},
		ScannerResults: map[string]*models.ScannerResult{
			"axe": {
				ScannerType: "axe",
				ResultsPath: "job-2/axe/results.json",
				Success:     false,
				Error:       "scanner failed",
			},
		},
	}

	if _, _, err := aggregator.BuildAggregatedReport(ctx, job); err == nil {
		t.Fatal("expected error when no successful scanners")
	}
}

func v23ScannerFixtureDocs(now time.Time) map[string]report.UnifiedReportV2 {
	originScope := report.IssueScopeOrigin
	title := "Home"
	statusCode := 200

	axeDoc := report.UnifiedReportV2{
		Version: reportVersion,
		Meta:    report.ReportMeta{JobId: "job-v23", ScannedAt: &now, CompletedAt: &now},
		Summary: report.ReportSummary{
			TotalIssues:     1,
			BySeverity:      report.SeverityCounts{Serious: 1},
			PagesScanned:    2,
			PagesWithIssues: 1,
		},
		Pages: []report.PageSummary{
			{
				Id:         "page-home",
				Url:        "https://example.com/",
				IssueCount: 1,
				PageOverview: &report.PageOverview{
					ScreenshotFilename: "axe-home.webp",
					PageWidth:          1000,
					PageHeight:         2000,
					Elements: []report.PageOverviewElement{
						{
							IssueId: "axe-contrast", RuleId: "color-contrast", Severity: report.IssueSeveritySerious,
							Selector: ".hero", NodeIndex: 0, X: 100, Y: 200, Width: 300, Height: 40,
							XPercent: 10, YPercent: 10, WidthPercent: 30, HeightPercent: 2,
						},
					},
				},
			},
			{Id: "page-about", Url: "https://example.com/about", IssueCount: 0},
		},
		Issues: []report.IssueDetail{
			{
				Id: "axe-contrast", Scanner: "axe", RuleId: "color-contrast", Severity: report.IssueSeveritySerious,
				Title: "Contrast", Description: "Low contrast", PageId: "page-home",
				PageUrl: "https://example.com/", ElementCount: 1,
			},
		},
		Scanners: []report.ScannerSummary{{
			Id: "axe", Status: report.ScannerStatusSuccess,
			Pages: []report.ScannerPageCoverage{{
				PageId: "page-home", Status: report.ScannerPageCoverageStatusSuccess,
				Rules: []report.RuleEvaluation{
					{RuleId: "color-contrast", Outcome: report.RuleEvaluationOutcomeFail},
					{RuleId: "image-alt", Outcome: report.RuleEvaluationOutcomePass},
				},
			}},
		}},
	}

	seoDoc := report.UnifiedReportV2{
		Version: reportVersion,
		Meta:    report.ReportMeta{JobId: "job-v23", ScannedAt: &now, CompletedAt: &now},
		Summary: report.ReportSummary{
			TotalIssues:     2,
			BySeverity:      report.SeverityCounts{Serious: 1, Moderate: 1},
			PagesScanned:    2,
			PagesWithIssues: 1,
		},
		Pages: []report.PageSummary{
			{
				Id:         "page-home",
				Url:        "https://example.com/",
				IssueCount: 2,
				Seo:        &report.PageSEOSnapshot{Title: &title},
				PageOverview: &report.PageOverview{
					ScreenshotFilename: "seo-placeholder.webp",
					PageWidth:          500,
					PageHeight:         1000,
					Elements: []report.PageOverviewElement{
						{
							IssueId:       "seo-empty-h",
							RuleId:        "seo-empty-headings",
							Severity:      report.IssueSeverityModerate,
							Selector:      "h2.empty",
							NodeIndex:     0,
							X:             50,
							Y:             100,
							Width:         100,
							Height:        20,
							XPercent:      10,
							YPercent:      10,
							WidthPercent:  20,
							HeightPercent: 2,
						},
						{
							IssueId:       "seo-desc",
							RuleId:        "seo-missing-description",
							Severity:      report.IssueSeveritySerious,
							Selector:      "head",
							NodeIndex:     0,
							X:             0,
							Y:             0,
							Width:         50,
							Height:        10,
							XPercent:      25,
							YPercent:      50,
							WidthPercent:  10,
							HeightPercent: 5,
						},
					},
				},
			},
			{Id: "page-about", Url: "https://example.com/about", IssueCount: 0},
		},
		Issues: []report.IssueDetail{
			{
				Id: "seo-empty-h", Scanner: "seo", RuleId: "seo-empty-headings", Severity: report.IssueSeverityModerate,
				Title: "Empty heading", Description: "Empty h2", PageId: "page-home",
				PageUrl: "https://example.com/", ElementCount: 1,
			},
			{
				Id:           "seo-desc",
				Scanner:      "seo",
				RuleId:       "seo-missing-description",
				Severity:     report.IssueSeveritySerious,
				Title:        "Missing description",
				Description:  "No meta desc",
				PageId:       "page-home",
				PageUrl:      "https://example.com/",
				ElementCount: 1,
			},
		},
		Scanners: []report.ScannerSummary{{
			Id: "seo", Status: report.ScannerStatusSuccess,
			Pages: []report.ScannerPageCoverage{{
				PageId: "page-home", Status: report.ScannerPageCoverageStatusSuccess,
				Rules: []report.RuleEvaluation{{RuleId: "seo-title-length", Outcome: report.RuleEvaluationOutcomePass}},
			}},
		}},
	}

	lhDoc := report.UnifiedReportV2{
		Version: reportVersion,
		Meta:    report.ReportMeta{JobId: "job-v23", ScannedAt: &now, CompletedAt: &now},
		Summary: report.ReportSummary{
			TotalIssues:     2,
			BySeverity:      report.SeverityCounts{Serious: 1, Moderate: 1},
			PagesScanned:    2,
			PagesWithIssues: 1,
		},
		Pages: []report.PageSummary{
			{
				Id:         "page-home",
				Url:        "https://example.com/",
				IssueCount: 2,
				LighthouseCategories: []report.LighthouseCategorySummary{
					{Id: report.LighthouseCategorySummaryIdSeo, Title: "SEO", AvgScore: 0.85},
				},
			},
			{Id: "page-about", Url: "https://example.com/about", IssueCount: 0},
		},
		Issues: []report.IssueDetail{
			{
				Id:           "lh-meta-desc",
				Scanner:      "lighthouse",
				RuleId:       "meta-description",
				Category:     stringPtr("seo"),
				Severity:     report.IssueSeveritySerious,
				Title:        "Document lacks meta description",
				Description:  "Replaced by seo",
				PageId:       "page-home",
				PageUrl:      "https://example.com/",
				ElementCount: 1,
			},
			{
				Id:           "lh-console",
				Scanner:      "lighthouse",
				RuleId:       "errors-in-console",
				Category:     stringPtr("best-practices"),
				Severity:     report.IssueSeverityModerate,
				Title:        "Console errors",
				Description:  "Logged errors",
				PageId:       "page-home",
				PageUrl:      "https://example.com/",
				ElementCount: 1,
			},
		},
		Scanners: []report.ScannerSummary{{Id: "lighthouse", Status: report.ScannerStatusSuccess}},
	}

	secDoc := report.UnifiedReportV2{
		Version: reportVersion,
		Meta:    report.ReportMeta{JobId: "job-v23", ScannedAt: &now, CompletedAt: &now},
		Summary: report.ReportSummary{
			TotalIssues:     2,
			BySeverity:      report.SeverityCounts{Serious: 2},
			PagesScanned:    2,
			PagesWithIssues: 2,
		},
		Pages: []report.PageSummary{
			{
				Id:         "page-about",
				Url:        "https://example.com/about",
				IssueCount: 1,
				SecurityHeaders: &report.PageSecuritySnapshot{
					StatusCode:     &statusCode,
					MissingHeaders: []string{"content-security-policy"},
				},
			},
			{
				Id:         "page-home",
				Url:        "https://example.com/",
				IssueCount: 1,
				SecurityHeaders: &report.PageSecuritySnapshot{
					StatusCode:     &statusCode,
					MissingHeaders: []string{"content-security-policy"},
				},
			},
		},
		Issues: []report.IssueDetail{
			{
				Id: "sec-about", Scanner: "security-headers", RuleId: "missing-csp", Scope: &originScope,
				Severity: report.IssueSeveritySerious, Title: "Missing CSP", Description: "No CSP header",
				PageId: "page-about", PageUrl: "https://example.com/about", ElementCount: 1,
			},
			{
				Id: "sec-home", Scanner: "security-headers", RuleId: "missing-csp", Scope: &originScope,
				Severity: report.IssueSeveritySerious, Title: "Missing CSP", Description: "No CSP header",
				PageId: "page-home", PageUrl: "https://example.com/", ElementCount: 1,
			},
		},
		Scanners: []report.ScannerSummary{{Id: "security-headers", Status: report.ScannerStatusSuccess}},
	}

	return map[string]report.UnifiedReportV2{
		"axe":              axeDoc,
		"seo":              seoDoc,
		"lighthouse":       lhDoc,
		"security-headers": secDoc,
	}
}

func assertV23HomeOverviewAndSnapshots(t *testing.T, home report.PageSummary) {
	t.Helper()

	if home.PageOverview == nil || home.PageOverview.ScreenshotFilename != "axe-home.webp" ||
		len(home.PageOverview.Elements) != 2 {
		t.Fatalf("unexpected merged PageOverview: %+v", home.PageOverview)
	}

	if home.PageOverview.Elements[1].IssueId != "seo-desc" ||
		home.PageOverview.Elements[1].X != 250 ||
		home.PageOverview.Elements[1].Y != 1000 {
		t.Fatalf("expected rescaled seo-desc pin (X=250, Y=1000), got %+v", home.PageOverview.Elements[1])
	}

	if home.Seo == nil || stringValue(home.Seo.Title) != "Home" ||
		home.SecurityHeaders == nil ||
		len(home.LighthouseCategories) != 1 {
		t.Fatalf(
			"missing merged page snapshots: seo=%+v sec=%+v lh=%+v",
			home.Seo,
			home.SecurityHeaders,
			home.LighthouseCategories,
		)
	}
}

func assertV23OriginDedupAndScores(t *testing.T, total int, out report.UnifiedReportV2) {
	t.Helper()

	// Kept: axe-contrast, seo-desc, lh-console, sec-home (4 issues).
	// Suppressed: seo-empty-h (by axe), lh-meta-desc (by seo), sec-about (by origin dedup).
	if total != 4 || out.Summary.TotalIssues != 4 || len(out.Issues) != 4 {
		t.Fatalf("expected 4 deduplicated issues, got total=%d issues=%+v", total, out.Issues)
	}

	var secIssue *report.IssueDetail

	for i := range out.Issues {
		if out.Issues[i].Scanner == "security-headers" {
			secIssue = &out.Issues[i]
		}
	}

	if secIssue == nil || secIssue.PageUrl != "https://example.com/" ||
		secIssue.ScannerData["affectedPageCount"] != float64(2) {
		t.Fatalf("expected origin-scoped issue anchored to root page with affectedPageCount=2, got %+v", secIssue)
	}

	if out.Summary.PassedRulesCount == nil || *out.Summary.PassedRulesCount != 2 {
		t.Fatalf("expected PassedRulesCount=2, got %v", out.Summary.PassedRulesCount)
	}

	if len(out.Summary.CategoryScores) != 5 || out.Assessment == nil || len(out.Assessment.CategoryScores) != 5 {
		t.Fatalf(
			"expected 5 present domain categoryScores, got summary=%+v assessment=%+v",
			out.Summary.CategoryScores,
			out.Assessment,
		)
	}
}

func TestV23AggregationOriginDedupSEODedupOverviewMergeAndCategoryScores(t *testing.T) {
	ctx := context.Background()
	mem := newMemoryFiles()
	aggregator := New(mem)

	for id, doc := range v23ScannerFixtureDocs(time.Now().UTC()) {
		raw, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}

		mem.files["job-v23/"+id+"/results.json"] = raw
	}

	job := &models.Job{
		ID:               "job-v23",
		ExpectedScanners: []string{"axe", "lighthouse", "security-headers", "seo"},
		ScannerResults: map[string]*models.ScannerResult{
			"axe": {ScannerType: "axe", ResultsPath: "job-v23/axe/results.json", Success: true},
			"lighthouse": {
				ScannerType: "lighthouse",
				ResultsPath: "job-v23/lighthouse/results.json",
				Success:     true,
			},
			"security-headers": {
				ScannerType: "security-headers",
				ResultsPath: "job-v23/security-headers/results.json",
				Success:     true,
			},
			"seo": {ScannerType: "seo", ResultsPath: "job-v23/seo/results.json", Success: true},
		},
	}

	key, total, err := aggregator.BuildAggregatedReport(ctx, job)
	if err != nil {
		t.Fatal(err)
	}

	var out report.UnifiedReportV2
	if unmarshalErr := json.Unmarshal(mem.files[key], &out); unmarshalErr != nil {
		t.Fatal(unmarshalErr)
	}

	assertV23OriginDedupAndScores(t, total, out)
	assertV23HomeOverviewAndSnapshots(t, out.Pages[0])
}

func assertMergedCoreWebVitals(t *testing.T, pages []report.PageSummary) {
	t.Helper()

	if len(pages) != 1 || pages[0].CoreWebVitals == nil {
		t.Fatalf("missing merged CoreWebVitals: %+v", pages)
	}

	cwv := pages[0].CoreWebVitals
	want := map[string]struct {
		got  *float64
		want float64
	}{
		"lcpMs":        {cwv.LcpMs, 1850},
		"cls":          {cwv.Cls, 0.04},
		"tbtMs":        {cwv.TbtMs, 120},
		"fcpMs":        {cwv.FcpMs, 900},
		"ttfbMs":       {cwv.TtfbMs, 110},
		"speedIndexMs": {cwv.SpeedIndexMs, 1600},
	}

	for name, item := range want {
		if item.got == nil || *item.got != item.want {
			t.Fatalf("CoreWebVitals.%s = %v, want %v (cwv=%+v)", name, item.got, item.want, cwv)
		}
	}
}

func TestCoreWebVitalsMergePrefersLighthouse(t *testing.T) {
	ctx := context.Background()
	mem := newMemoryFiles()
	aggregator := New(mem)
	now := time.Now().UTC()

	fallbackDoc := report.UnifiedReportV2{
		Version: reportVersion,
		Meta:    report.ReportMeta{JobId: "job-cwv", ScannedAt: &now, CompletedAt: &now},
		Pages: []report.PageSummary{{
			Id:  "page-1",
			Url: "https://example.com/",
			CoreWebVitals: &report.PageCoreWebVitals{
				LcpMs: floatPtr(4200),
				Cls:   floatPtr(0.35),
			},
		}},
		Scanners: []report.ScannerSummary{{Id: "seo", Status: report.ScannerStatusSuccess}},
	}

	lhDoc := report.UnifiedReportV2{
		Version: reportVersion,
		Meta:    report.ReportMeta{JobId: "job-cwv", ScannedAt: &now, CompletedAt: &now},
		Pages: []report.PageSummary{{
			Id:  "page-1",
			Url: "https://example.com/",
			CoreWebVitals: &report.PageCoreWebVitals{
				LcpMs:        floatPtr(1850),
				Cls:          floatPtr(0.04),
				TbtMs:        floatPtr(120),
				FcpMs:        floatPtr(900),
				TtfbMs:       floatPtr(110),
				SpeedIndexMs: floatPtr(1600),
			},
		}},
		Scanners: []report.ScannerSummary{{Id: "lighthouse", Status: report.ScannerStatusSuccess}},
	}

	for id, doc := range map[string]report.UnifiedReportV2{"lighthouse": lhDoc, "seo": fallbackDoc} {
		raw, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}

		mem.files["job-cwv/"+id+"/results.json"] = raw
	}

	job := &models.Job{
		ID:               "job-cwv",
		ExpectedScanners: []string{"lighthouse", "seo"},
		ScannerResults: map[string]*models.ScannerResult{
			"lighthouse": {ScannerType: "lighthouse", ResultsPath: "job-cwv/lighthouse/results.json", Success: true},
			"seo":        {ScannerType: "seo", ResultsPath: "job-cwv/seo/results.json", Success: true},
		},
	}

	key, _, err := aggregator.BuildAggregatedReport(ctx, job)
	if err != nil {
		t.Fatal(err)
	}

	var out report.UnifiedReportV2
	if unmarshalErr := json.Unmarshal(mem.files[key], &out); unmarshalErr != nil {
		t.Fatal(unmarshalErr)
	}

	assertMergedCoreWebVitals(t, out.Pages)
}

func specialistSEODocs(now time.Time) map[string]report.UnifiedReportV2 {
	page := []report.PageSummary{{Id: "page-1", Url: "https://example.com/", IssueCount: 1}}

	return map[string]report.UnifiedReportV2{
		"seo": {
			Version: reportVersion,
			Meta:    report.ReportMeta{JobId: "job-seo-spec", ScannedAt: &now, CompletedAt: &now},
			Pages:   page,
			Issues: []report.IssueDetail{
				{
					Id: "seo-sd-1", Scanner: "seo", RuleId: "seo-invalid-structured-data",
					Severity: report.IssueSeveritySerious, Title: "Invalid JSON-LD", Description: "Bad JSON",
					PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
				},
				{
					Id: "seo-sd-2", Scanner: "seo", RuleId: "seo-malformed-schema-org",
					Severity: report.IssueSeverityModerate, Title: "Malformed Schema", Description: "Missing @type",
					PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
				},
				{
					Id: "seo-sm-1", Scanner: "seo", RuleId: "seo-sitemap-invalid",
					Severity: report.IssueSeverityModerate, Title: "Invalid Sitemap", Description: "Bad XML",
					PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
				},
				{
					Id: "seo-sm-2", Scanner: "seo", RuleId: "seo-sitemap-dirty-urls",
					Severity: report.IssueSeverityMinor, Title: "Dirty Sitemap", Description: "Missing page",
					PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
				},
				{
					Id: "seo-keep", Scanner: "seo", RuleId: "seo-missing-description",
					Severity: report.IssueSeverityModerate, Title: "Missing Description", Description: "No meta desc",
					PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
				},
			},
			Scanners: []report.ScannerSummary{{
				Id: "seo", Status: report.ScannerStatusSuccess,
				Pages: []report.ScannerPageCoverage{
					{
						PageId: "page-1",
						Status: report.ScannerPageCoverageStatusSuccess,
						Rules: []report.RuleEvaluation{
							{RuleId: "seo-title-length", Outcome: report.RuleEvaluationOutcomePass},
						},
					},
				},
			}},
		},
		"schema-seo": {
			Version: reportVersion,
			Meta:    report.ReportMeta{JobId: "job-seo-spec", ScannedAt: &now, CompletedAt: &now},
			Pages:   page,
			Issues: []report.IssueDetail{{
				Id: "schema-1", Scanner: "schema-seo", RuleId: "schema-seo-local-business-fields",
				Severity: report.IssueSeveritySerious, Title: "Missing LocalBusiness fields",
				Description: "Missing address", PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
			}},
			Scanners: []report.ScannerSummary{{
				Id: "schema-seo", Status: report.ScannerStatusSuccess,
				Pages: []report.ScannerPageCoverage{
					{
						PageId: "page-1",
						Status: report.ScannerPageCoverageStatusSuccess,
						Rules: []report.RuleEvaluation{
							{RuleId: "schema-seo-jsonld-syntax", Outcome: report.RuleEvaluationOutcomePass},
						},
					},
				},
			}},
		},
		"sitemap-seo": {
			Version: reportVersion,
			Meta:    report.ReportMeta{JobId: "job-seo-spec", ScannedAt: &now, CompletedAt: &now},
			Pages:   page,
			Issues: []report.IssueDetail{{
				Id: "sitemap-1", Scanner: "sitemap-seo", RuleId: "sitemap-seo-broken-image-loc",
				Severity: report.IssueSeverityModerate, Title: "Broken image:loc",
				Description: "HTTP 404", PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
			}},
			Scanners: []report.ScannerSummary{{
				Id: "sitemap-seo", Status: report.ScannerStatusSuccess,
				Pages: []report.ScannerPageCoverage{
					{
						PageId: "page-1",
						Status: report.ScannerPageCoverageStatusSuccess,
						Rules: []report.RuleEvaluation{
							{RuleId: "sitemap-seo-valid-xml", Outcome: report.RuleEvaluationOutcomePass},
						},
					},
				},
			}},
		},
		"marketing-seo": {
			Version: reportVersion,
			Meta:    report.ReportMeta{JobId: "job-seo-spec", ScannedAt: &now, CompletedAt: &now},
			Pages:   page,
			Issues: []report.IssueDetail{{
				Id: "mkt-1", Scanner: "marketing-seo", RuleId: "marketing-seo-title-pixel-truncation",
				Severity: report.IssueSeverityMinor, Title: "SERP Title Truncated",
				Description: "640px > 580px", PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
			}},
			Scanners: []report.ScannerSummary{{
				Id: "marketing-seo", Status: report.ScannerStatusSuccess,
				Pages: []report.ScannerPageCoverage{
					{
						PageId: "page-1",
						Status: report.ScannerPageCoverageStatusSuccess,
						Rules: []report.RuleEvaluation{
							{RuleId: "marketing-seo-nap-present", Outcome: report.RuleEvaluationOutcomePass},
						},
					},
				},
			}},
		},
		"lighthouse": {
			Version: reportVersion,
			Meta:    report.ReportMeta{JobId: "job-seo-spec", ScannedAt: &now, CompletedAt: &now},
			Pages:   page,
			Issues: []report.IssueDetail{{
				Id: "lh-perf-1", Scanner: "lighthouse", RuleId: "largest-contentful-paint",
				Category: stringPtr("performance"), Severity: report.IssueSeveritySerious,
				Title: "Largest Contentful Paint", Description: "Slow LCP",
				PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
			}},
			Scanners: []report.ScannerSummary{{
				Id: "lighthouse", Status: report.ScannerStatusSuccess,
				Pages: []report.ScannerPageCoverage{{
					PageId: "page-1", Status: report.ScannerPageCoverageStatusSuccess,
					Rules: []report.RuleEvaluation{
						{RuleId: "unused-javascript", Outcome: report.RuleEvaluationOutcomePass},
						{RuleId: "first-contentful-paint", Outcome: report.RuleEvaluationOutcomePass},
					},
				}},
			}},
		},
	}
}

func assertSEOSpecialistRuleFiltering(t *testing.T, issues []report.IssueDetail) {
	t.Helper()

	kept := make(map[string]bool, len(issues))
	for _, issue := range issues {
		kept[issue.RuleId] = true
	}

	for _, suppressed := range []string{
		"seo-invalid-structured-data",
		"seo-malformed-schema-org",
		"seo-sitemap-invalid",
		"seo-sitemap-dirty-urls",
	} {
		if kept[suppressed] {
			t.Fatalf("expected %s to be suppressed by specialist scanner, kept=%v", suppressed, kept)
		}
	}

	for _, expected := range []string{
		"seo-missing-description",
		"schema-seo-local-business-fields",
		"sitemap-seo-broken-image-loc",
		"marketing-seo-title-pixel-truncation",
		"largest-contentful-paint",
	} {
		if !kept[expected] {
			t.Fatalf("expected %s to be retained, kept=%v", expected, kept)
		}
	}
}

func assertSEOSpecialistDomainScores(t *testing.T, scores []report.CategoryScoreSummary) {
	t.Helper()

	byCat := make(map[report.DomainCategory]report.CategoryScoreSummary, len(scores))
	for _, cs := range scores {
		byCat[cs.Category] = cs
	}

	seoScore, ok := byCat[report.DomainCategorySeo]
	if !ok || seoScore.IssueCount != 4 || seoScore.PassCount == nil || *seoScore.PassCount != 4 ||
		seoScore.Score >= 100 {
		t.Fatalf("unexpected SEO CategoryScoreSummary: %+v", seoScore)
	}

	perfScore, ok := byCat[report.DomainCategoryPerformance]
	if !ok || perfScore.Label != "Performance" || perfScore.IssueCount != 1 ||
		perfScore.PassCount == nil || *perfScore.PassCount != 2 || perfScore.Score >= 100 {
		t.Fatalf("unexpected Performance CategoryScoreSummary: %+v", perfScore)
	}
}

func TestSEOSpecialistDeduplicationAndPerformanceDomainScores(t *testing.T) {
	ctx := context.Background()
	mem := newMemoryFiles()
	aggregator := New(mem)
	docs := specialistSEODocs(time.Now().UTC())

	expected := make([]string, 0, len(docs))
	results := make(map[string]*models.ScannerResult, len(docs))

	for id, doc := range docs {
		raw, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}

		path := "job-seo-spec/" + id + "/results.json"
		mem.files[path] = raw
		results[id] = &models.ScannerResult{ScannerType: id, ResultsPath: path, Success: true}

		expected = append(expected, id)
	}

	job := &models.Job{ID: "job-seo-spec", ExpectedScanners: expected, ScannerResults: results}

	key, total, err := aggregator.BuildAggregatedReport(ctx, job)
	if err != nil {
		t.Fatal(err)
	}

	if total != 5 {
		t.Fatalf("expected 5 deduplicated issues, got %d", total)
	}

	var out report.UnifiedReportV2
	if unmarshalErr := json.Unmarshal(mem.files[key], &out); unmarshalErr != nil {
		t.Fatal(unmarshalErr)
	}

	assertSEOSpecialistRuleFiltering(t, out.Issues)
	assertSEOSpecialistDomainScores(t, out.Summary.CategoryScores)

	// When schema-seo or sitemap-seo has disabledRules configured, seo fallbacks must remain.
	restrictedJob := &models.Job{
		ID:               "job-seo-spec",
		ExpectedScanners: expected,
		ScannerResults:   results,
		Config: models.JobConfig{
			ScannerConfigs: map[string]map[string]any{
				"schema-seo":  {"disabledRules": []string{"schema-seo-local-business-fields"}},
				"sitemap-seo": {"disabledRules": []string{"sitemap-seo-broken-image-loc"}},
			},
		},
	}

	_, restrictedTotal, err := aggregator.BuildAggregatedReport(ctx, restrictedJob)
	if err != nil {
		t.Fatal(err)
	}

	if restrictedTotal != 9 {
		t.Fatalf("expected all 9 issues retained when specialists are restricted, got %d", restrictedTotal)
	}
}

func contentAndMarketingSuppressionDocs(now time.Time) map[string]report.UnifiedReportV2 {
	pages := []report.PageSummary{
		{Id: "page-1", Url: "https://example.com/", IssueCount: 1},
		{Id: "page-2", Url: "https://example.com/services", IssueCount: 1},
	}

	return map[string]report.UnifiedReportV2{
		"seo": {
			Version: reportVersion,
			Meta:    report.ReportMeta{JobId: "job-content-mkt", ScannedAt: &now, CompletedAt: &now},
			Pages:   pages,
			Issues: []report.IssueDetail{
				{
					Id: "seo-tl-1", Scanner: "seo", RuleId: "seo-title-length",
					Severity: report.IssueSeverityMinor, Title: "Title too long", Description: "72 chars",
					PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
				},
				{
					Id: "seo-dl-1", Scanner: "seo", RuleId: "seo-description-length",
					Severity: report.IssueSeverityMinor, Title: "Description too long", Description: "170 chars",
					PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
				},
				{
					Id: "seo-thin-1", Scanner: "seo", RuleId: "seo-thin-content",
					Severity: report.IssueSeverityModerate, Title: "Thin content", Description: "180 words",
					PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
				},
				{
					Id: "seo-thin-2", Scanner: "seo", RuleId: "seo-thin-content",
					Severity: report.IssueSeverityModerate, Title: "Thin content", Description: "90 words",
					PageId: "page-2", PageUrl: "https://example.com/services", ElementCount: 1,
				},
				{
					Id: "seo-keep-1", Scanner: "seo", RuleId: "seo-missing-h1",
					Severity: report.IssueSeveritySerious, Title: "Missing H1", Description: "No H1",
					PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
				},
			},
			Scanners: []report.ScannerSummary{{Id: "seo", Status: report.ScannerStatusSuccess}},
		},
		"marketing-seo": {
			Version: reportVersion,
			Meta:    report.ReportMeta{JobId: "job-content-mkt", ScannedAt: &now, CompletedAt: &now},
			Pages:   pages,
			Issues: []report.IssueDetail{{
				Id: "mkt-px-1", Scanner: "marketing-seo", RuleId: "marketing-seo-title-pixel-width",
				Severity: report.IssueSeverityModerate, Title: "SERP title pixel truncation",
				Description: "612px > 580px", PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
			}},
			Scanners: []report.ScannerSummary{{
				Id: "marketing-seo", Status: report.ScannerStatusSuccess,
				Pages: []report.ScannerPageCoverage{
					{PageId: "page-1", Status: report.ScannerPageCoverageStatusSuccess},
					{PageId: "page-2", Status: report.ScannerPageCoverageStatusSuccess},
				},
			}},
		},
		"content-seo": {
			Version: reportVersion,
			Meta:    report.ReportMeta{JobId: "job-content-mkt", ScannedAt: &now, CompletedAt: &now},
			Pages:   pages,
			Issues: []report.IssueDetail{{
				Id: "content-thin-1", Scanner: "content-seo", RuleId: "content-seo-thin-main-copy",
				Severity: report.IssueSeveritySerious, Title: "Thin editorial main copy",
				Description: "88 editorial words", PageId: "page-1", PageUrl: "https://example.com/", ElementCount: 1,
			}},
			Scanners: []report.ScannerSummary{{
				Id: "content-seo", Status: report.ScannerStatusSuccess,
				Pages: []report.ScannerPageCoverage{
					{
						PageId: "page-1",
						Status: report.ScannerPageCoverageStatusSuccess,
						Rules: []report.RuleEvaluation{
							{RuleId: "content-seo-crawl-depth", Outcome: report.RuleEvaluationOutcomePass},
						},
					},
					{PageId: "page-2", Status: report.ScannerPageCoverageStatusSuccess},
				},
			}},
		},
	}
}

func assertContentAndMarketingSuppressionReport(t *testing.T, out report.UnifiedReportV2) {
	t.Helper()

	kept := make(map[string]bool, len(out.Issues))
	for _, issue := range out.Issues {
		kept[issue.RuleId] = true
	}

	for _, suppressed := range []string{"seo-title-length", "seo-description-length", "seo-thin-content"} {
		if kept[suppressed] {
			t.Fatalf("expected %s to be suppressed, kept=%v", suppressed, kept)
		}
	}

	if len(out.Summary.CategoryScores) != 1 ||
		out.Summary.CategoryScores[0].Category != report.DomainCategorySeo ||
		out.Summary.CategoryScores[0].IssueCount != 3 ||
		out.Summary.CategoryScores[0].PassCount == nil ||
		*out.Summary.CategoryScores[0].PassCount != 1 {
		t.Fatalf("expected content-seo attributed to SEO CategoryScoreSummary, got %+v", out.Summary.CategoryScores)
	}
}

func TestContentSEODomainAttributionAndSpecialistSuppression(t *testing.T) {
	ctx := context.Background()
	mem := newMemoryFiles()
	aggregator := New(mem)
	docs := contentAndMarketingSuppressionDocs(time.Now().UTC())

	expected := []string{"content-seo", "marketing-seo", "seo"}
	results := make(map[string]*models.ScannerResult, len(docs))

	for id, doc := range docs {
		raw, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}

		path := "job-content-mkt/" + id + "/results.json"
		mem.files[path] = raw
		results[id] = &models.ScannerResult{ScannerType: id, ResultsPath: path, Success: true}
	}

	job := &models.Job{ID: "job-content-mkt", ExpectedScanners: expected, ScannerResults: results}

	key, total, err := aggregator.BuildAggregatedReport(ctx, job)
	if err != nil {
		t.Fatal(err)
	}

	// Kept: seo-missing-h1, marketing-seo-title-pixel-width, content-seo-thin-main-copy (3 issues).
	// Suppressed: seo-title-length, seo-description-length (by marketing-seo), seo-thin-content x2 (by content-seo).
	if total != 3 {
		t.Fatalf("expected 3 deduplicated issues, got %d", total)
	}

	var out report.UnifiedReportV2
	if unmarshalErr := json.Unmarshal(mem.files[key], &out); unmarshalErr != nil {
		t.Fatal(unmarshalErr)
	}

	assertContentAndMarketingSuppressionReport(t, out)

	// Restricted options on marketing-seo and content-seo preserve base seo fallbacks.
	restrictedJob := &models.Job{
		ID:               "job-content-mkt",
		ExpectedScanners: expected,
		ScannerResults:   results,
		Config: models.JobConfig{
			ScannerConfigs: map[string]map[string]any{
				"marketing-seo": {"disabledRules": []string{"marketing-seo-title-pixel-width"}},
				"content-seo":   {"disabledRules": []string{"content-seo-thin-main-copy"}},
			},
		},
	}

	_, restrictedTotal, err := aggregator.BuildAggregatedReport(ctx, restrictedJob)
	if err != nil {
		t.Fatal(err)
	}

	if restrictedTotal != 7 {
		t.Fatalf(
			"expected all 7 issues retained when marketing-seo and content-seo are restricted, got %d",
			restrictedTotal,
		)
	}
}

func authWallTestDocs(now time.Time) map[string]report.UnifiedReportV2 {
	pages := []report.PageSummary{
		{Id: "page-dashboard", Url: "https://example.com/dashboard", IssueCount: 1},
		{Id: "page-billing", Url: "https://example.com/billing", IssueCount: 1},
	}

	scanners := []string{"axe", "content-seo", "marketing-seo", "seo"}
	docs := make(map[string]report.UnifiedReportV2, len(scanners))

	for _, s := range scanners {
		sev := report.IssueSeverityInfo
		if s == "content-seo" {
			sev = report.IssueSeveritySerious
		}

		issues := []report.IssueDetail{
			{
				Id:          s + "-aw-dash",
				Scanner:     s,
				RuleId:      "auth-wall-detected",
				Severity:    sev,
				Title:       "Scan landed on a login page",
				Description: "Login wall detected",
				PageId:      "page-dashboard",
				PageUrl:     "https://example.com/dashboard",
				ScannerData: map[string]any{"final_url": "https://example.com/login"},
			},
		}
		if s == "axe" || s == "seo" {
			issues = append(issues, report.IssueDetail{
				Id:          s + "-aw-bill",
				Scanner:     s,
				RuleId:      "auth-wall-detected",
				Severity:    report.IssueSeverityInfo,
				Title:       "Scan landed on a login page",
				Description: "Login wall detected",
				PageId:      "page-billing",
				PageUrl:     "https://example.com/billing",
			})
		}

		docs[s] = report.UnifiedReportV2{
			Version:  reportVersion,
			Meta:     report.ReportMeta{JobId: "job-authwall", ScannedAt: &now, CompletedAt: &now},
			Pages:    pages,
			Issues:   issues,
			Scanners: []report.ScannerSummary{{Id: s, Status: report.ScannerStatusSuccess}},
		}
	}

	return docs
}

func assertDeduplicatedAuthWallReport(t *testing.T, out report.UnifiedReportV2) {
	t.Helper()

	byPage := make(map[string]report.IssueDetail, len(out.Issues))
	for _, issue := range out.Issues {
		byPage[issue.PageId] = issue
	}

	dash, ok := byPage["page-dashboard"]
	if !ok || dash.Severity != report.IssueSeveritySerious || dash.Scanner != "content-seo" {
		t.Fatalf("expected highest-severity serious representative on page-dashboard, got %+v", dash)
	}

	rawDetected, ok := dash.ScannerData["detected_by_scanners"].([]any)
	if !ok || len(rawDetected) != 4 {
		t.Fatalf("expected 4 detected_by_scanners on page-dashboard, got %#v", dash.ScannerData["detected_by_scanners"])
	}

	for i, want := range []string{"axe", "content-seo", "marketing-seo", "seo"} {
		if rawDetected[i] != want {
			t.Fatalf("detected_by_scanners[%d] = %v, want %s", i, rawDetected[i], want)
		}
	}

	bill, ok := byPage["page-billing"]
	if !ok || bill.Severity != report.IssueSeverityInfo {
		t.Fatalf("expected info auth-wall issue on page-billing, got %+v", bill)
	}

	billDetected, ok := bill.ScannerData["detected_by_scanners"].([]any)
	if !ok || len(billDetected) != 2 || billDetected[0] != "axe" || billDetected[1] != "seo" {
		t.Fatalf("expected [axe, seo] on page-billing, got %#v", bill.ScannerData["detected_by_scanners"])
	}
}

func TestDeduplicateAuthWallIssuesPerPage(t *testing.T) {
	ctx := context.Background()
	mem := newMemoryFiles()
	aggregator := New(mem)
	docs := authWallTestDocs(time.Now().UTC())

	expected := make([]string, 0, len(docs))
	results := make(map[string]*models.ScannerResult, len(docs))

	for id, doc := range docs {
		raw, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}

		path := "job-authwall/" + id + "/results.json"
		mem.files[path] = raw
		results[id] = &models.ScannerResult{ScannerType: id, ResultsPath: path, Success: true}
		expected = append(expected, id)
	}

	job := &models.Job{ID: "job-authwall", ExpectedScanners: expected, ScannerResults: results}

	key, total, err := aggregator.BuildAggregatedReport(ctx, job)
	if err != nil {
		t.Fatal(err)
	}

	if total != 2 {
		t.Fatalf("expected 1 auth-wall issue per page (2 total), got %d", total)
	}

	var out report.UnifiedReportV2
	if unmarshalErr := json.Unmarshal(mem.files[key], &out); unmarshalErr != nil {
		t.Fatal(unmarshalErr)
	}

	assertDeduplicatedAuthWallReport(t, out)
}

func TestSEOSnapshotMergePreservesFalseEvidenceInBothOrders(t *testing.T) {
	no := false
	code := 200
	tech := report.PageSummary{
		Seo: &report.PageSEOSnapshot{StatusCode: &code, GooglebotAllowed: &no, CoverageNotes: []string{"headers"}},
	}
	sitemap := report.PageSummary{Seo: &report.PageSEOSnapshot{InSitemap: &no, CoverageNotes: []string{"sitemap"}}}

	for _, first := range []bool{true, false} {
		var agg aggregatedPage

		if first {
			mergePageSnapshots(&agg, "seo", tech)
			mergePageSnapshots(&agg, "sitemap-seo", sitemap)
		} else {
			mergePageSnapshots(&agg, "sitemap-seo", sitemap)
			mergePageSnapshots(&agg, "seo", tech)
		}

		s := agg.page.Seo
		if s == nil || s.StatusCode == nil || *s.StatusCode != 200 || s.GooglebotAllowed == nil ||
			*s.GooglebotAllowed ||
			s.InSitemap == nil ||
			*s.InSitemap ||
			len(s.CoverageNotes) != 2 {
			t.Fatalf("lost SEO evidence: %+v", s)
		}
	}
}

func TestSEOSnapshotMergeIsolatesThirdScannerDeduplicatesNotesAndClones(t *testing.T) {
	yes := true
	no := false
	code := 200
	title := "Home"
	tech := report.PageSummary{
		Seo: &report.PageSEOSnapshot{
			Title:         &title,
			StatusCode:    &code,
			InSitemap:     &no,
			SitemapGap:    &yes,
			OgTags:        map[string]string{"og:title": "Home"},
			CoverageNotes: []string{"shared-note", "tech-note"},
		},
	}
	sitemap := report.PageSummary{
		Seo: &report.PageSEOSnapshot{
			InSitemap:     &yes,
			SitemapGap:    &no,
			CoverageNotes: []string{"shared-note", "sitemap-note"},
		},
	}
	third := report.PageSummary{
		Seo: &report.PageSEOSnapshot{
			CoverageNotes: []string{"other-scanner-note"},
		},
	}

	var agg aggregatedPage
	mergePageSnapshots(&agg, "seo", tech)
	mergePageSnapshots(&agg, "sitemap-seo", sitemap)
	mergePageSnapshots(&agg, "content-seo", third)

	s := agg.page.Seo
	if s == nil || s.InSitemap == nil || !*s.InSitemap || s.SitemapGap == nil || *s.SitemapGap {
		t.Fatalf("third scanner clobbered sitemap evidence: %+v", s)
	}

	if len(s.CoverageNotes) != 3 ||
		s.CoverageNotes[0] != "shared-note" ||
		s.CoverageNotes[1] != "tech-note" ||
		s.CoverageNotes[2] != "sitemap-note" {
		t.Fatalf("unexpected CoverageNotes: %v", s.CoverageNotes)
	}

	tech.Seo.OgTags["og:title"] = "Mutated"
	if s.OgTags["og:title"] != "Home" {
		t.Fatalf("merged OgTags aliased source map: %v", s.OgTags)
	}
}

func TestBuildAggregatedReportWritesReportSummarySidecar(t *testing.T) {
	mem := newMemoryFiles()
	path := "screenshots/overview.webp"
	doc := report.UnifiedReportV2{
		Version: "2.3.0",
		Meta:    report.ReportMeta{JobId: "job-sidecar"},
		Summary: report.ReportSummary{TotalIssues: 1, PagesScanned: 1, PagesWithIssues: 1},
		Scanners: []report.ScannerSummary{
			{Id: "axe", Status: report.ScannerStatusSuccess},
		},
		Pages: []report.PageSummary{
			{
				Id:         "page-1",
				Url:        "https://example.com/",
				IssueCount: 1,
				PageOverview: &report.PageOverview{
					ScreenshotFilename: "overview.webp",
				},
			},
		},
		Issues: []report.IssueDetail{
			{
				Id:           "issue-1",
				Scanner:      "axe",
				RuleId:       "color-contrast",
				Severity:     report.IssueSeveritySerious,
				Title:        "Contrast",
				Description:  "Low contrast",
				PageId:       "page-1",
				PageUrl:      "https://example.com/",
				ElementCount: 1,
			},
		},
		Artifacts: []report.ReportArtifact{
			{Id: "page-overview-axe-page-1", Type: "page-overview", Path: &path},
		},
	}

	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}

	mem.files["job-sidecar/axe/results.json"] = raw

	job := &models.Job{
		ID:               "job-sidecar",
		ExpectedScanners: []string{"axe"},
		ScannerResults: map[string]*models.ScannerResult{
			"axe": {ScannerType: "axe", ResultsPath: "job-sidecar/axe/results.json", Success: true},
		},
	}

	if _, total, buildErr := New(mem).BuildAggregatedReport(context.Background(), job); buildErr != nil || total != 1 {
		t.Fatalf("BuildAggregatedReport() total=%d err=%v", total, buildErr)
	}

	sidecarRaw, ok := mem.files["job-sidecar/report-summary.json"]
	if !ok {
		t.Fatal("expected report-summary.json sidecar to be written")
	}

	var sidecar struct {
		JobID       string `json:"job_id"`
		TotalIssues int    `json:"total_issues"`
		Screenshots []struct {
			ScannerID    string `json:"scanner_id"`
			PageID       string `json:"page_id"`
			OverviewPath string `json:"overview_path"`
		} `json:"screenshots"`
	}
	if unmarshalErr := json.Unmarshal(sidecarRaw, &sidecar); unmarshalErr != nil {
		t.Fatalf("unmarshal sidecar: %v", unmarshalErr)
	}

	if sidecar.JobID != "job-sidecar" || sidecar.TotalIssues != 1 || len(sidecar.Screenshots) != 1 ||
		sidecar.Screenshots[0].ScannerID != "axe" || sidecar.Screenshots[0].OverviewPath != path {
		t.Fatalf("unexpected sidecar: %+v", sidecar)
	}
}
