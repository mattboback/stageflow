package render

import (
	"errors"
	"fmt"
	"net/url"
	"strings"

	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
)

var validSeverities = map[report.IssueSeverity]int{
	report.IssueSeverityInfo:     0,
	report.IssueSeverityMinor:    1,
	report.IssueSeverityModerate: 2,
	report.IssueSeveritySerious:  3,
	report.IssueSeverityCritical: 4,
}

var validCategories = map[string]struct{}{
	"accessibility":  {},
	"seo":            {},
	"security":       {},
	"links":          {},
	"best-practices": {},
	"performance":    {},
}

// FilterOptions configures issue filtering and truncation on a rendered report.
type FilterOptions struct {
	MaxIssues  int
	Severities []string
	Categories []string
	Scanners   []string
	Page       string
}

func severityRank(value report.IssueSeverity) int {
	return validSeverities[value]
}

func severityFromString(s string) report.IssueSeverity {
	return report.IssueSeverity(strings.ToLower(strings.TrimSpace(s)))
}

func isValidSeverity(severity report.IssueSeverity) bool {
	_, ok := validSeverities[severity]

	return ok
}

func normalizeSeverities(values []string) ([]report.IssueSeverity, error) {
	if len(values) == 0 {
		return nil, nil
	}

	normalized := make([]report.IssueSeverity, 0, len(values))
	for _, raw := range values {
		severity := severityFromString(raw)
		if !isValidSeverity(severity) {
			return nil, fmt.Errorf(
				"invalid severity %q (expected critical, serious, moderate, minor, or info)",
				strings.TrimSpace(raw),
			)
		}

		normalized = append(normalized, severity)
	}

	return normalized, nil
}

func normalizeCategories(values []string) ([]string, error) {
	if len(values) == 0 {
		return nil, nil
	}

	normalized := make([]string, 0, len(values))
	for _, raw := range values {
		category := strings.ToLower(strings.TrimSpace(raw))
		if _, ok := validCategories[category]; !ok {
			return nil, fmt.Errorf(
				"invalid category %q (expected accessibility, seo, security, links, best-practices, or performance)",
				strings.TrimSpace(raw),
			)
		}

		normalized = append(normalized, category)
	}

	return normalized, nil
}

func normalizeScanners(values []string) ([]string, error) {
	if len(values) == 0 {
		return nil, nil
	}

	seen := make(map[string]struct{}, len(values))
	normalized := make([]string, 0, len(values))

	for _, raw := range values {
		parts := strings.Split(raw, ",")
		for _, part := range parts {
			scanner := strings.ToLower(strings.TrimSpace(part))
			if scanner == "" {
				return nil, errors.New("scanner filter contains an empty scanner name")
			}

			if _, exists := seen[scanner]; exists {
				continue
			}

			seen[scanner] = struct{}{}
			normalized = append(normalized, scanner)
		}
	}

	return normalized, nil
}

// FilterReport validates filter options, filters issues in doc, and returns a
// shallow copy of doc with sorted/truncated issues alongside filter metadata.
func FilterReport(
	doc report.UnifiedReportV2,
	opts FilterOptions,
) (report.UnifiedReportV2, IssueFilters, error) {
	if _, err := normalizeSeverities(opts.Severities); err != nil {
		return report.UnifiedReportV2{}, IssueFilters{}, err
	}

	if _, err := normalizeCategories(opts.Categories); err != nil {
		return report.UnifiedReportV2{}, IssueFilters{}, err
	}

	scanners, err := normalizeScanners(opts.Scanners)
	if err != nil {
		return report.UnifiedReportV2{}, IssueFilters{}, err
	}

	pageFilter := strings.TrimSpace(opts.Page)

	filtered := doc.Issues
	if len(opts.Severities) > 0 {
		filtered = filterBySeverity(filtered, opts.Severities)
	}

	if len(opts.Categories) > 0 {
		filtered = filterByCategory(filtered, opts.Categories)
	}

	if len(scanners) > 0 {
		filtered = filterByScanner(filtered, scanners)
	}

	if pageFilter != "" {
		filtered = filterByPage(filtered, doc.Pages, pageFilter)
	}

	selectedIssues, filters := selectIssues(filtered, opts.MaxIssues)
	filters.Severities = opts.Severities
	filters.Categories = opts.Categories
	filters.Scanners = scanners
	filters.Page = pageFilter

	docFiltered := doc
	docFiltered.Issues = selectedIssues

	return docFiltered, filters, nil
}

func filterBySeverity(issues []report.IssueDetail, severities []string) []report.IssueDetail {
	if len(severities) == 0 {
		return issues
	}

	normalized, err := normalizeSeverities(severities)
	if err != nil {
		return nil
	}

	allowed := make(map[report.IssueSeverity]bool, len(normalized))
	for _, severity := range normalized {
		allowed[severity] = true
	}

	filtered := make([]report.IssueDetail, 0, len(issues))
	for _, issue := range issues {
		if allowed[issue.Severity] {
			filtered = append(filtered, issue)
		}
	}

	return filtered
}

func filterByCategory(issues []report.IssueDetail, categories []string) []report.IssueDetail {
	if len(categories) == 0 {
		return issues
	}

	normalized, err := normalizeCategories(categories)
	if err != nil {
		return nil
	}

	filtered := make([]report.IssueDetail, 0, len(issues))
	for _, issue := range issues {
		if matchesAnyCategory(issue, normalized) {
			filtered = append(filtered, issue)
		}
	}

	return filtered
}

func matchesAnyCategory(issue report.IssueDetail, categories []string) bool {
	for _, category := range categories {
		if issueMatchesCategory(issue, category) {
			return true
		}
	}

	return false
}

func issueMatchesCategory(issue report.IssueDetail, target string) bool {
	rawCat := ""
	if issue.Category != nil {
		rawCat = strings.ToLower(strings.TrimSpace(*issue.Category))
	}

	scanner := strings.ToLower(strings.TrimSpace(issue.Scanner))

	if rawCat != "" && rawCat == target {
		return true
	}

	switch target {
	case "accessibility":
		return matchesAccessibilityCategory(rawCat, scanner)
	case "seo":
		return matchesSEOCategory(rawCat, scanner)
	case "security":
		return matchesSecurityCategory(rawCat, scanner)
	case "links":
		return rawCat == "links" || scanner == "link-checker"
	case "best-practices":
		return rawCat == "best-practices" || rawCat == "best-practice"
	case "performance":
		return rawCat == "performance"
	default:
		return false
	}
}

func matchesAccessibilityCategory(rawCat, scanner string) bool {
	if rawCat == "accessibility" || strings.HasPrefix(rawCat, "wcag") {
		return true
	}

	return scanner == "axe" && (rawCat == "best-practice" || rawCat == "best-practices")
}

func isSEOScanner(scanner string) bool {
	switch scanner {
	case "seo", "content-seo", "marketing-seo", "schema-seo", "sitemap-seo":
		return true
	default:
		return false
	}
}

func matchesSEOCategory(rawCat, scanner string) bool {
	if isSEOScanner(scanner) {
		return true
	}

	switch rawCat {
	case "seo",
		"meta",
		"headings",
		"social",
		"technical",
		"content",
		"content-seo",
		"link-graph",
		"eeat",
		"authority",
		"images",
		"structured-data",
		"indexing",
		"i18n",
		"crawler-files",
		"local-seo",
		"serp",
		"marketing",
		"rich-results",
		"json-ld",
		"schema-org",
		"sitemap",
		"image-sitemap":
		return true
	default:
		return false
	}
}

func matchesSecurityCategory(rawCat, scanner string) bool {
	switch rawCat {
	case "security", "security-headers", "cookies", "mixed-content":
		return true
	default:
		if strings.HasPrefix(rawCat, "security") {
			return true
		}

		return rawCat == "" && scanner == "security-headers"
	}
}

func issuePrimaryDomain(issue report.IssueDetail) (report.DomainCategory, bool) {
	switch {
	case issueMatchesCategory(issue, "accessibility"):
		return report.DomainCategoryAccessibility, true
	case issueMatchesCategory(issue, "seo"):
		return report.DomainCategorySeo, true
	case issueMatchesCategory(issue, "security"):
		return report.DomainCategorySecurity, true
	case issueMatchesCategory(issue, "links"):
		return report.DomainCategoryLinks, true
	case issueMatchesCategory(issue, "performance"):
		return report.DomainCategoryPerformance, true
	case issueMatchesCategory(issue, "best-practices"):
		return report.DomainCategoryBestPractices, true
	default:
		return "", false
	}
}

func filterByScanner(issues []report.IssueDetail, scanners []string) []report.IssueDetail {
	if len(scanners) == 0 {
		return issues
	}

	allowed := make(map[string]bool, len(scanners))
	for _, scanner := range scanners {
		allowed[strings.ToLower(strings.TrimSpace(scanner))] = true
	}

	filtered := make([]report.IssueDetail, 0, len(issues))
	for _, issue := range issues {
		if allowed[strings.ToLower(strings.TrimSpace(issue.Scanner))] {
			filtered = append(filtered, issue)
		}
	}

	return filtered
}

func filterByPage(
	issues []report.IssueDetail,
	pages []report.PageSummary,
	pageQuery string,
) []report.IssueDetail {
	query := strings.TrimSpace(pageQuery)
	if query == "" {
		return issues
	}

	pagePaths := make(map[string]string, len(pages))
	for _, page := range pages {
		if page.Path != nil && *page.Path != "" {
			pagePaths[page.Id] = *page.Path
		}
	}

	filtered := make([]report.IssueDetail, 0, len(issues))
	for _, issue := range issues {
		if issueMatchesPage(issue, pagePaths[issue.PageId], query) {
			filtered = append(filtered, issue)
		}
	}

	return filtered
}

func issueMatchesPage(issue report.IssueDetail, recordedPath, query string) bool {
	pageURL := strings.TrimSpace(issue.PageUrl)
	pagePath := extractPagePath(pageURL, recordedPath)

	if query == "/" {
		return pagePath == "/" || pageURL == "/"
	}

	lowerQuery := strings.ToLower(query)
	lowerURL := strings.ToLower(pageURL)
	lowerPath := strings.ToLower(pagePath)

	if lowerURL == lowerQuery || lowerPath == lowerQuery {
		return true
	}

	return strings.Contains(lowerURL, lowerQuery) ||
		(lowerPath != "" && strings.Contains(lowerPath, lowerQuery))
}

func extractPagePath(pageURL, recordedPath string) string {
	if recordedPath != "" {
		return recordedPath
	}

	parsed, err := url.Parse(pageURL)
	if err != nil {
		return ""
	}

	if parsed.Path != "" {
		return parsed.Path
	}

	if parsed.Host != "" {
		return "/"
	}

	return ""
}

func HasIssuesAtOrAbove(issues []report.IssueDetail, threshold string) (bool, error) {
	normalized, err := normalizeSeverities([]string{threshold})
	if err != nil {
		return false, err
	}

	thresholdRank := severityRank(normalized[0])

	for _, issue := range issues {
		if severityRank(issue.Severity) >= thresholdRank {
			return true, nil
		}
	}

	return false, nil
}

func splitCSV(s string) []string {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}

	parts := strings.Split(s, ",")
	result := make([]string, 0, len(parts))

	for _, p := range parts {
		trimmed := strings.TrimSpace(p)
		if trimmed != "" {
			result = append(result, trimmed)
		}
	}

	return result
}
