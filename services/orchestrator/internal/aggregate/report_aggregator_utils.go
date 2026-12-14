package aggregate

import (
	"fmt"
	"math"
	"net/url"
	"path"
	"sort"
	"strings"
	"time"

	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
)

func flattenScannerStats(stats map[string]*report.ScannerSummary) []report.ScannerSummary {
	list := make([]report.ScannerSummary, 0, len(stats))
	for _, stat := range stats {
		if stat.Status == "" {
			stat.Status = report.ScannerStatusSkipped
		}

		list = append(list, *stat)
	}

	sort.Slice(list, func(i, j int) bool {
		return list[i].Id < list[j].Id
	})

	return list
}

func flattenArtifacts(artifacts map[string]report.ReportArtifact) []report.ReportArtifact {
	if len(artifacts) == 0 {
		return nil
	}

	list := make([]report.ReportArtifact, 0, len(artifacts))
	for _, artifact := range artifacts {
		list = append(list, artifact)
	}

	sort.Slice(list, func(i, j int) bool {
		return list[i].Id < list[j].Id
	})

	return list
}

func pageKey(scannerID string, index int, page report.PageSummary) string {
	if page.Id != "" {
		return "id:" + page.Id
	}

	if page.Url != "" {
		return "url:" + normalizeURL(page.Url)
	}

	if pagePath := stringValue(page.Path); pagePath != "" {
		return "path:" + pagePath
	}

	return fmt.Sprintf("scan:%s:%d", scannerID, index)
}

func derivePageID(page report.PageSummary) string {
	if page.Id != "" {
		return page.Id
	}

	if page.Url == "" {
		return ""
	}

	normalized := normalizeURL(page.Url)
	if normalized == "" {
		return ""
	}

	safe := strings.TrimPrefix(normalized, "http://")
	safe = strings.TrimPrefix(safe, "https://")
	safe = strings.ReplaceAll(safe, "/", "-")

	safe = strings.Trim(safe, "-")
	if safe == "" {
		return ""
	}

	return "url-" + safe
}

func normalizeURL(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return strings.TrimSpace(raw)
	}

	parsed.Fragment = ""

	parsed.Host = strings.ToLower(parsed.Host)
	if parsed.Path != "/" {
		parsed.Path = strings.TrimRight(parsed.Path, "/")
	}

	return parsed.String()
}

func derivePath(rawURL string) string {
	if rawURL == "" {
		return ""
	}

	parsed, err := url.Parse(rawURL)
	if err != nil {
		return rawURL
	}

	if parsed.Path != "" {
		return path.Clean(parsed.Path)
	}

	return "/"
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}

	return ""
}

func stringValue(value *string) string {
	if value == nil {
		return ""
	}

	return *value
}

func stringPtr(value string) *string {
	if strings.TrimSpace(value) == "" {
		return nil
	}

	v := value

	return &v
}

func intPtr(value int) *int {
	v := value

	return &v
}

func floatPtr(value float64) *float64 {
	v := value

	return &v
}

func pickEarlierTime(current, candidate *time.Time) *time.Time {
	if candidate == nil {
		return current
	}

	if current == nil || candidate.Before(*current) {
		return candidate
	}

	return current
}

func pickLaterTime(current, candidate *time.Time) *time.Time {
	if candidate == nil {
		return current
	}

	if current == nil || candidate.After(*current) {
		return candidate
	}

	return current
}

func addSeverity(counts *report.SeverityCounts, severity report.IssueSeverity) {
	switch severity {
	case report.IssueSeverityCritical:
		counts.Critical++
	case report.IssueSeveritySerious:
		counts.Serious++
	case report.IssueSeverityModerate:
		counts.Moderate++
	case report.IssueSeverityMinor:
		counts.Minor++
	case report.IssueSeverityInfo:
		addInfo(counts)
	default:
		addInfo(counts)
	}
}

func addInfo(counts *report.SeverityCounts) {
	if counts.Info == nil {
		counts.Info = intPtr(0)
	}

	*counts.Info++
}

func severityInfo(counts report.SeverityCounts) int {
	if counts.Info == nil {
		return 0
	}

	return *counts.Info
}

func addSeverityTotals(total *report.SeverityCounts, add report.SeverityCounts) {
	total.Critical += add.Critical
	total.Serious += add.Serious
	total.Moderate += add.Moderate
	total.Minor += add.Minor

	info := severityInfo(*total) + severityInfo(add)
	if info > 0 {
		total.Info = intPtr(info)
	} else {
		total.Info = nil
	}
}

func addSeverityCounts(base, add *report.SeverityCounts) *report.SeverityCounts {
	if base == nil && add == nil {
		return nil
	}

	if base == nil {
		clone := *add

		return &clone
	}

	if add == nil {
		return base
	}

	base.Critical += add.Critical
	base.Serious += add.Serious
	base.Moderate += add.Moderate
	base.Minor += add.Minor

	info := severityInfo(*base) + severityInfo(*add)
	if info > 0 {
		base.Info = intPtr(info)
	} else {
		base.Info = nil
	}

	return base
}

// Severity penalty weights for the accessibility score heuristic.
// These reflect relative user impact: critical issues must dominate large
// counts of minor issues because they are more likely to block a user outright.
const (
	scorePenaltyCritical = 20.0
	scorePenaltySerious  = 6.0
	scorePenaltyModerate = 2.0
	scorePenaltyMinor    = 0.5
)

// Score curve coefficients. The logarithmic term compresses high issue counts
// while the linear term ensures each additional issue still has visible impact.
const (
	scoreLogCoefficient    = 20.0
	scoreLinearCoefficient = 0.25
)

// calculateAccessibilityScore computes a 0–100 score and letter grade from
// severity counts. This is a heuristic, not a WCAG-defined metric.
//
// The formula applies a weighted penalty per severity tier, then maps the
// total through a logarithmic curve to produce a score where:
//   - 0 issues → 100 (A+)
//   - A few critical issues drop the score sharply
//   - Many minor issues have diminishing marginal impact and do not outweigh
//     multiple critical issues
//
// Grade thresholds use standard academic grading (97+ = A+, 93+ = A, etc.).
//
// The penalty is averaged over the pages scanned, so the score describes a
// typical page. Without that, one template-level issue repeated on every page
// of a 22-page scan counted 22 times and drove any multi-page scan to 0.
//
// See https://www.w3.org/WAI/WCAG22/Understanding/ for WCAG severity context.
func severityPenalty(counts report.SeverityCounts) float64 {
	return float64(counts.Critical)*scorePenaltyCritical +
		float64(counts.Serious)*scorePenaltySerious +
		float64(counts.Moderate)*scorePenaltyModerate +
		float64(counts.Minor)*scorePenaltyMinor
}

func scoreFromNormalizedPenalty(penalty float64) (score int, grade string) {
	if penalty <= 0 {
		return 100, "A+"
	}

	scaled := scoreLogCoefficient*math.Log10(penalty+1) + penalty*scoreLinearCoefficient
	if scaled > 100 {
		scaled = 100
	}

	score = int(100 - scaled + 0.5)
	if score < 0 {
		score = 0
	}

	return score, scoreGrade(score)
}

func calculateAccessibilityScore(counts report.SeverityCounts, pagesScanned int) (score int, grade string) {
	penalty := severityPenalty(counts)
	if pagesScanned > 1 {
		penalty /= float64(pagesScanned)
	}

	return scoreFromNormalizedPenalty(penalty)
}

// calculateIssuesScore normalizes page/element issues by pagesScanned and
// origin-scoped issues by originCount so one server-wide missing header has the
// same severity on a 1-page scan and a 20-page scan.
func calculateIssuesScore(
	issues []report.IssueDetail,
	pagesScanned int,
	originCount int,
) (score int, grade string) {
	var (
		pageCounts   report.SeverityCounts
		originCounts report.SeverityCounts
		hasOrigin    bool
	)

	for _, issue := range issues {
		if issue.Scope != nil && *issue.Scope == report.IssueScopeOrigin {
			addSeverity(&originCounts, issue.Severity)

			hasOrigin = true
		} else {
			addSeverity(&pageCounts, issue.Severity)
		}
	}

	if !hasOrigin {
		return calculateAccessibilityScore(pageCounts, pagesScanned)
	}

	pagePenalty := severityPenalty(pageCounts)
	if pagesScanned > 1 {
		pagePenalty /= float64(pagesScanned)
	}

	originPenalty := severityPenalty(originCounts)
	if originCount > 1 {
		originPenalty /= float64(originCount)
	}

	return scoreFromNormalizedPenalty(pagePenalty + originPenalty)
}

func pageOrigin(rawURL string) string {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || parsed.Host == "" {
		return ""
	}

	return strings.ToLower(parsed.Scheme) + "://" + strings.ToLower(parsed.Host)
}

func distinctOriginsCount(pages []report.PageSummary, issues []report.IssueDetail) int {
	origins := make(map[string]bool)

	for _, page := range pages {
		if origin := pageOrigin(page.Url); origin != "" {
			origins[origin] = true
		}
	}

	for _, issue := range issues {
		if origin := pageOrigin(issue.PageUrl); origin != "" {
			origins[origin] = true
		}
	}

	if len(origins) == 0 {
		return 1
	}

	return len(origins)
}

type domainSpec struct {
	category report.DomainCategory
	label    string
}

var orderedDomains = []domainSpec{
	{category: report.DomainCategoryAccessibility, label: "Accessibility"},
	{category: report.DomainCategorySeo, label: "SEO"},
	{category: report.DomainCategorySecurity, label: "Security"},
	{category: report.DomainCategoryLinks, label: "Links"},
	{category: report.DomainCategoryBestPractices, label: "Best Practices"},
	{category: report.DomainCategoryPerformance, label: "Performance"},
}

func lighthouseIssueDomain(issue report.IssueDetail) report.DomainCategory {
	switch strings.ToLower(stringValue(issue.Category)) {
	case "accessibility":
		return report.DomainCategoryAccessibility
	case "seo":
		return report.DomainCategorySeo
	case "security":
		return report.DomainCategorySecurity
	case "links":
		return report.DomainCategoryLinks
	case "performance":
		return report.DomainCategoryPerformance
	case "best-practices", "quality":
		return report.DomainCategoryBestPractices
	}

	if axeReplacedLighthouseRules[issue.RuleId] {
		return report.DomainCategoryAccessibility
	}

	if lighthouseSEOAuditsReplacedBySEO[issue.RuleId] ||
		lighthouseAdditionalSEORules[issue.RuleId] ||
		strings.Contains(issue.RuleId, "seo") {
		return report.DomainCategorySeo
	}

	if lighthousePerformanceRules[issue.RuleId] || strings.Contains(issue.RuleId, "performance") {
		return report.DomainCategoryPerformance
	}

	return report.DomainCategoryBestPractices
}

func issueDomain(issue report.IssueDetail) (report.DomainCategory, bool) {
	switch issue.Scanner {
	case "axe":
		return report.DomainCategoryAccessibility, true
	case "seo", "content-seo", "marketing-seo", "schema-seo", "sitemap-seo":
		return report.DomainCategorySeo, true
	case "security-headers":
		return report.DomainCategorySecurity, true
	case "link-checker":
		return report.DomainCategoryLinks, true
	case "lighthouse":
		return lighthouseIssueDomain(issue), true
	}

	return "", false
}

func ruleDomain(scannerID, ruleID string) (report.DomainCategory, bool) {
	switch scannerID {
	case "axe":
		return report.DomainCategoryAccessibility, true
	case "seo", "content-seo", "marketing-seo", "schema-seo", "sitemap-seo":
		return report.DomainCategorySeo, true
	case "security-headers":
		return report.DomainCategorySecurity, true
	case "link-checker":
		return report.DomainCategoryLinks, true
	case "lighthouse":
		if axeReplacedLighthouseRules[ruleID] {
			return report.DomainCategoryAccessibility, true
		}

		if lighthouseSEOAuditsReplacedBySEO[ruleID] || lighthouseAdditionalSEORules[ruleID] {
			return report.DomainCategorySeo, true
		}

		if lighthousePerformanceRules[ruleID] || strings.Contains(ruleID, "performance") {
			return report.DomainCategoryPerformance, true
		}

		return report.DomainCategoryBestPractices, true
	}

	return "", false
}

func countRulePasses(scanners []report.ScannerSummary) (int, map[report.DomainCategory]int) {
	totalPasses := 0
	domainPasses := make(map[report.DomainCategory]int)

	for _, scanner := range scanners {
		for _, page := range scanner.Pages {
			for _, rule := range page.Rules {
				if rule.Outcome != report.RuleEvaluationOutcomePass {
					continue
				}

				totalPasses++

				if dom, ok := ruleDomain(scanner.Id, rule.RuleId); ok {
					domainPasses[dom]++
				}
			}
		}
	}

	return totalPasses, domainPasses
}

func buildCategoryScores(
	scanners []report.ScannerSummary,
	issues []report.IssueDetail,
	domainPasses map[report.DomainCategory]int,
	pagesScanned int,
	originCount int,
	alreadyFilteredForScoring bool,
) []report.CategoryScoreSummary {
	present := make(map[report.DomainCategory]bool)

	for _, scanner := range scanners {
		switch scanner.Id {
		case "axe":
			present[report.DomainCategoryAccessibility] = true
		case "seo", "content-seo", "marketing-seo", "schema-seo", "sitemap-seo":
			present[report.DomainCategorySeo] = true
		case "security-headers":
			present[report.DomainCategorySecurity] = true
		case "link-checker":
			present[report.DomainCategoryLinks] = true
		case "lighthouse":
			present[report.DomainCategoryAccessibility] = true
			present[report.DomainCategorySeo] = true
			present[report.DomainCategoryBestPractices] = true
			present[report.DomainCategoryPerformance] = true
		}
	}

	allByDomain := make(map[report.DomainCategory]int)
	scoredByDomain := make(map[report.DomainCategory][]report.IssueDetail)

	for _, issue := range issues {
		dom, ok := issueDomain(issue)
		if !ok {
			continue
		}

		present[dom] = true
		allByDomain[dom]++

		if alreadyFilteredForScoring || !needsHumanReview(issue) {
			scoredByDomain[dom] = append(scoredByDomain[dom], issue)
		}
	}

	var scores []report.CategoryScoreSummary

	for _, spec := range orderedDomains {
		if !present[spec.category] {
			continue
		}

		score, grade := calculateIssuesScore(scoredByDomain[spec.category], pagesScanned, originCount)
		passCount := domainPasses[spec.category]
		scores = append(scores, report.CategoryScoreSummary{
			Category:   spec.category,
			Label:      spec.label,
			Score:      score,
			ScoreGrade: grade,
			IssueCount: allByDomain[spec.category],
			PassCount:  intPtr(passCount),
		})
	}

	return scores
}

// needsHumanReview reports whether a finding is an unverified observation
// rather than a confirmed defect (axe "incomplete" contrast checks). Those stay
// in the report for review but must not lower the score.
func needsHumanReview(issue report.IssueDetail) bool {
	incomplete, ok := issue.ScannerData["axeIncomplete"].(bool)

	return ok && incomplete
}

func scoreGrade(score int) string {
	switch {
	case score >= 97:
		return "A+"
	case score >= 93:
		return "A"
	case score >= 90:
		return "A-"
	case score >= 87:
		return "B+"
	case score >= 83:
		return "B"
	case score >= 80:
		return "B-"
	case score >= 77:
		return "C+"
	case score >= 73:
		return "C"
	case score >= 70:
		return "C-"
	case score >= 67:
		return "D+"
	case score >= 63:
		return "D"
	case score >= 60:
		return "D-"
	default:
		return "F"
	}
}

func durationMs(scannedAt, completedAt *time.Time) float64 {
	if scannedAt == nil || completedAt == nil {
		return 0
	}

	delta := completedAt.Sub(*scannedAt)

	return float64(delta.Milliseconds())
}
