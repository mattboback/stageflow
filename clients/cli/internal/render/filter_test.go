package render

import (
	"testing"

	"github.com/mattboback/stageflow/clients/cli/internal/testsupport"
	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
)

func TestParseMinimumSeverity(t *testing.T) {
	ranks := []struct {
		sev  report.IssueSeverity
		rank int
	}{
		{report.IssueSeverityInfo, 0},
		{report.IssueSeverityMinor, 1},
		{report.IssueSeverityModerate, 2},
		{report.IssueSeveritySerious, 3},
		{report.IssueSeverityCritical, 4},
	}

	for _, item := range ranks {
		if got := severityRank(item.sev); got != item.rank {
			t.Fatalf("severityRank(%q) = %d, want %d", item.sev, got, item.rank)
		}
	}
}

func TestSelectIssues_SortsAndTruncates(t *testing.T) {
	issues := []report.IssueDetail{
		{Id: "b", Severity: report.IssueSeveritySerious, Scanner: "seo", RuleId: "r2", PageUrl: "https://b"},
		{Id: "a", Severity: report.IssueSeverityCritical, Scanner: "axe", RuleId: "r1", PageUrl: "https://a"},
		{Id: "c", Severity: report.IssueSeveritySerious, Scanner: "axe", RuleId: "r1", PageUrl: "https://c"},
		{Id: "d", Severity: report.IssueSeveritySerious, Scanner: "axe", RuleId: "r1", PageUrl: "https://b"},
		{Id: "e", Severity: report.IssueSeverityMinor, Scanner: "axe", RuleId: "r9", PageUrl: "https://e"},
	}

	selected, filters := selectIssues(issues, 3)

	if !filters.Truncated {
		t.Fatalf("filters.Truncated = %v, want true", filters.Truncated)
	}

	if filters.IssuesTotal != len(issues) {
		t.Fatalf("filters.IssuesTotal = %d, want %d", filters.IssuesTotal, len(issues))
	}

	if len(selected) != 3 {
		t.Fatalf("len(selected) = %d, want 3", len(selected))
	}

	// Critical comes first, then serious sorted by scanner/rule/page/id.
	if selected[0].Id != "a" {
		t.Fatalf("selected[0].Id = %q, want %q", selected[0].Id, "a")
	}

	if selected[1].Id != "d" {
		t.Fatalf("selected[1].Id = %q, want %q", selected[1].Id, "d")
	}

	if selected[2].Id != "c" {
		t.Fatalf("selected[2].Id = %q, want %q", selected[2].Id, "c")
	}
}

func TestFilterBySeverity(t *testing.T) {
	issues := []report.IssueDetail{
		{Id: "a", Severity: report.IssueSeverityCritical},
		{Id: "b", Severity: report.IssueSeveritySerious},
		{Id: "c", Severity: report.IssueSeverityMinor},
		{Id: "d", Severity: report.IssueSeverityCritical},
	}

	filtered := filterBySeverity(issues, []string{"critical"})
	testsupport.RequireEqual(t, len(filtered), 2, "len(filtered)")
	testsupport.RequireEqual(t, filtered[0].Id, "a", "filtered[0].Id")
	testsupport.RequireEqual(t, filtered[1].Id, "d", "filtered[1].Id")
}

func TestFilterBySeverity_MultipleLevels(t *testing.T) {
	issues := []report.IssueDetail{
		{Id: "a", Severity: report.IssueSeverityCritical},
		{Id: "b", Severity: report.IssueSeveritySerious},
		{Id: "c", Severity: report.IssueSeverityMinor},
	}

	filtered := filterBySeverity(issues, []string{"critical", "serious"})
	testsupport.RequireEqual(t, len(filtered), 2, "len(filtered)")
	testsupport.RequireEqual(t, filtered[0].Id, "a", "filtered[0].Id")
	testsupport.RequireEqual(t, filtered[1].Id, "b", "filtered[1].Id")
}

func TestFilterBySeverity_Empty(t *testing.T) {
	issues := []report.IssueDetail{
		{Id: "a", Severity: report.IssueSeverityCritical},
	}

	filtered := filterBySeverity(issues, nil)
	testsupport.RequireEqual(t, len(filtered), 1, "len(filtered)")
}

func TestFilterByCategory(t *testing.T) {
	a11y := "accessibility"
	seo := "seo"

	issues := []report.IssueDetail{
		{Id: "a", Category: &a11y},
		{Id: "b", Category: &seo},
		{Id: "c", Category: &a11y},
		{Id: "d"},
	}

	filtered := filterByCategory(issues, []string{"accessibility"})
	testsupport.RequireEqual(t, len(filtered), 2, "len(filtered)")
	testsupport.RequireEqual(t, filtered[0].Id, "a", "filtered[0].Id")
	testsupport.RequireEqual(t, filtered[1].Id, "c", "filtered[1].Id")
}

func TestFilterByCategory_NormalizedSubcategories(t *testing.T) {
	issues := []report.IssueDetail{
		{Id: "wcag-a", Scanner: "axe", Category: testsupport.StringPtr("wcag2a")},
		{Id: "wcag-22aa", Scanner: "axe", Category: testsupport.StringPtr("wcag22aa")},
		{Id: "axe-bp", Scanner: "axe", Category: testsupport.StringPtr("best-practice")},
		{Id: "lh-bp", Scanner: "lighthouse", Category: testsupport.StringPtr("best-practices")},
		{Id: "seo-meta", Scanner: "seo", Category: testsupport.StringPtr("meta")},
		{Id: "seo-schema", Scanner: "seo", Category: testsupport.StringPtr("structured-data")},
		{Id: "seo-crawl", Scanner: "seo", Category: testsupport.StringPtr("crawler-files")},
		{Id: "seo-i18n", Scanner: "seo", Category: testsupport.StringPtr("i18n")},
		{Id: "sec-hdr", Scanner: "security-headers", Category: testsupport.StringPtr("security-headers")},
		{Id: "sec-cookie", Scanner: "security-headers", Category: testsupport.StringPtr("cookies")},
		{Id: "sec-mixed", Scanner: "security-headers", Category: testsupport.StringPtr("mixed-content")},
		{Id: "links-scanner", Scanner: "link-checker"},
		{Id: "links-cat", Scanner: "custom", Category: testsupport.StringPtr("links")},
	}

	a11y := filterByCategory(issues, []string{"accessibility"})
	testsupport.RequireEqual(t, len(a11y), 3, "accessibility matches wcag* and axe best-practice")

	seo := filterByCategory(issues, []string{"seo"})
	testsupport.RequireEqual(t, len(seo), 4, "seo matches normalized seo subcategories")

	sec := filterByCategory(issues, []string{"security"})
	testsupport.RequireEqual(t, len(sec), 3, "security matches security subcategories")

	links := filterByCategory(issues, []string{"links"})
	testsupport.RequireEqual(t, len(links), 2, "links matches links category and link-checker scanner")

	bp := filterByCategory(issues, []string{"best-practices"})
	testsupport.RequireEqual(t, len(bp), 2, "best-practices matches best-practice and best-practices")
}

func TestFilterByCategory_PerformanceAndNewSEOScanners(t *testing.T) {
	issues := []report.IssueDetail{
		{Id: "lh-perf", Scanner: "lighthouse", Category: testsupport.StringPtr("performance")},
		{Id: "lh-seo", Scanner: "lighthouse", Category: testsupport.StringPtr("seo")},
		{Id: "seo-base", Scanner: "seo"},
		{Id: "content-seo", Scanner: "content-seo"},
		{Id: "mkt-seo", Scanner: "marketing-seo", Category: testsupport.StringPtr("local-seo")},
		{Id: "schema-seo", Scanner: "schema-seo", Category: testsupport.StringPtr("rich-results")},
		{Id: "sitemap-seo", Scanner: "sitemap-seo"},
		{Id: "cat-content-seo", Scanner: "custom", Category: testsupport.StringPtr("content-seo")},
		{Id: "cat-link-graph", Scanner: "custom", Category: testsupport.StringPtr("link-graph")},
		{Id: "cat-eeat", Scanner: "custom", Category: testsupport.StringPtr("eeat")},
		{Id: "cat-authority", Scanner: "custom", Category: testsupport.StringPtr("authority")},
		{Id: "axe-a11y", Scanner: "axe", Category: testsupport.StringPtr("accessibility")},
	}

	perf := filterByCategory(issues, []string{"performance"})
	testsupport.RequireEqual(t, len(perf), 1, "performance category count")
	testsupport.RequireEqual(t, perf[0].Id, "lh-perf", "performance issue id")

	seo := filterByCategory(issues, []string{"seo"})
	testsupport.RequireEqual(
		t,
		len(seo),
		10,
		"seo matches lighthouse seo + all 5 seo scanners + content-seo subcategories",
	)
}

func TestFilterByCategory_Empty(t *testing.T) {
	issues := []report.IssueDetail{
		{Id: "a"},
	}

	filtered := filterByCategory(issues, nil)
	testsupport.RequireEqual(t, len(filtered), 1, "len(filtered)")
}

func TestFilterReport_ScannerAndPage(t *testing.T) {
	doc := testsupport.SampleReport("filter-job")
	rootPath := "/"
	aboutPath := "/about"
	doc.Pages = []report.PageSummary{
		{Id: "p1", Url: "https://example.com/", Path: &rootPath},
		{Id: "p2", Url: "https://example.com/about", Path: &aboutPath},
	}
	doc.Issues = []report.IssueDetail{
		{
			Id:       "i1",
			Scanner:  "axe",
			RuleId:   "color-contrast",
			Severity: report.IssueSeveritySerious,
			PageId:   "p1",
			PageUrl:  "https://example.com/",
		},
		{
			Id:       "i2",
			Scanner:  "seo",
			RuleId:   "seo-missing-title",
			Severity: report.IssueSeveritySerious,
			PageId:   "p2",
			PageUrl:  "https://example.com/about",
		},
		{
			Id:       "i3",
			Scanner:  "security-headers",
			RuleId:   "csp",
			Severity: report.IssueSeverityModerate,
			PageId:   "p2",
			PageUrl:  "https://example.com/about",
		},
	}

	byScanner, filters, err := FilterReport(doc, FilterOptions{
		Scanners: []string{"seo, security-headers"},
	})
	testsupport.RequireNoErr(t, err)
	testsupport.RequireEqual(t, len(byScanner.Issues), 2, "scanner filter count")
	testsupport.RequireDeepEqual(t, filters.Scanners, []string{"seo", "security-headers"}, "filters.Scanners")

	byRoot, _, err := FilterReport(doc, FilterOptions{Page: "/"})
	testsupport.RequireNoErr(t, err)
	testsupport.RequireEqual(t, len(byRoot.Issues), 1, "root page filter count")
	testsupport.RequireEqual(t, byRoot.Issues[0].Id, "i1", "root page issue")

	bySubpath, pageFilters, err := FilterReport(doc, FilterOptions{Page: "/about"})
	testsupport.RequireNoErr(t, err)
	testsupport.RequireEqual(t, len(bySubpath.Issues), 2, "about page filter count")
	testsupport.RequireEqual(t, pageFilters.Page, "/about", "filters.Page")
}

func TestHasIssuesAtOrAbove(t *testing.T) {
	issues := []report.IssueDetail{
		{Severity: report.IssueSeverityMinor},
		{Severity: report.IssueSeveritySerious},
	}

	matched, err := HasIssuesAtOrAbove(issues, "critical")
	testsupport.RequireNoErr(t, err)
	testsupport.RequireEqual(t, matched, false, "critical threshold")

	matched, err = HasIssuesAtOrAbove(issues, "serious")
	testsupport.RequireNoErr(t, err)
	testsupport.RequireEqual(t, matched, true, "serious threshold")

	matched, err = HasIssuesAtOrAbove(issues, "minor")
	testsupport.RequireNoErr(t, err)
	testsupport.RequireEqual(t, matched, true, "minor threshold")

	matched, err = HasIssuesAtOrAbove(issues, "info")
	testsupport.RequireNoErr(t, err)
	testsupport.RequireEqual(t, matched, true, "info threshold")
}

func TestHasIssuesAtOrAbove_NoIssues(t *testing.T) {
	matched, err := HasIssuesAtOrAbove(nil, "critical")
	testsupport.RequireNoErr(t, err)
	testsupport.RequireEqual(t, matched, false, "nil issues")
}

func TestHasIssuesAtOrAbove_InvalidSeverity(t *testing.T) {
	_, err := HasIssuesAtOrAbove(nil, "warning")
	if err == nil {
		t.Fatal("expected invalid severity error")
	}
}

func TestNormalizeSeverities_Invalid(t *testing.T) {
	_, err := normalizeSeverities([]string{"critical", "warning"})
	if err == nil {
		t.Fatal("expected invalid severity error")
	}
}

func TestNormalizeCategories_Invalid(t *testing.T) {
	_, err := normalizeCategories([]string{"accessibility", "ops"})
	if err == nil {
		t.Fatal("expected invalid category error")
	}
}

func TestSplitCSV(t *testing.T) {
	testsupport.RequireDeepEqual(t, splitCSV("critical,serious"), []string{"critical", "serious"}, "basic")
	testsupport.RequireDeepEqual(t, splitCSV(" critical , serious "), []string{"critical", "serious"}, "with spaces")
	testsupport.RequireDeepEqual(t, splitCSV(""), []string(nil), "empty")
	testsupport.RequireDeepEqual(t, splitCSV("  "), []string(nil), "whitespace")
	testsupport.RequireDeepEqual(t, splitCSV("single"), []string{"single"}, "single value")
}
