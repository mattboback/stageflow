package render

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"

	"github.com/mattboback/stageflow/clients/cli/internal/apiclient"
	"github.com/mattboback/stageflow/clients/cli/internal/exitcode"
	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
	"github.com/mattboback/stageflow/libs/go/diff"
)

type Options struct {
	GatePolicy     string
	Format         Format
	MaxIssues      int
	MaxOccurrences int
	Severities     []string
	Categories     []string
	Scanners       []string
	Page           string
	FailSeverity   string
	SummaryOnly    bool
	NoColor        bool
}

func UnifiedReport(
	out io.Writer,
	apiBaseURL string,
	status apiclient.JobStatus,
	doc report.UnifiedReportV2,
	opts Options,
) error {
	if opts.GatePolicy != "" && opts.GatePolicy != "raw" && opts.GatePolicy != "actionable" {
		return errors.New("--gate-policy must be raw or actionable")
	}

	selectedIssues, filters, err := ValidatedIssueSelection(doc, opts)
	if err != nil {
		return err
	}

	docFiltered := doc
	docFiltered.Issues = selectedIssues

	if renderErr := writeRenderedReport(out, apiBaseURL, status, docFiltered, filters, opts); renderErr != nil {
		return renderErr
	}

	gateIssues := selectedIssues

	if opts.GatePolicy == "actionable" {
		if hasDisplayFilters(opts) {
			gateIssues = ActionableIssues(doc, selectedIssues)
		} else {
			gateIssues = ActionableIssues(doc, doc.Issues)
		}
	}

	fail, err := ShouldFailForSeverity(gateIssues, opts.FailSeverity)
	if err != nil {
		return err
	}

	if fail {
		return exitcode.Error{Code: 1}
	}

	return nil
}

func hasDisplayFilters(opts Options) bool {
	return len(opts.Severities) > 0 ||
		len(opts.Categories) > 0 ||
		len(opts.Scanners) > 0 ||
		strings.TrimSpace(opts.Page) != ""
}

func writeRenderedReport(
	out io.Writer,
	apiBaseURL string,
	status apiclient.JobStatus,
	doc report.UnifiedReportV2,
	filters IssueFilters,
	opts Options,
) error {
	switch opts.Format {
	case FormatText:
		styler := newANSIStyler(shouldEnableColor(out, opts.NoColor))

		return writeSummaryReportWithStyler(
			out,
			apiBaseURL,
			status,
			doc,
			filters,
			opts.MaxOccurrences,
			opts.SummaryOnly,
			styler,
		)
	case FormatJSON:
		return writeJSONReport(out, apiBaseURL, status, doc, filters, opts.SummaryOnly)
	case FormatMarkdown:
		return writeMarkdownReport(out, apiBaseURL, status, doc, filters, markdownRenderOptions{
			SummaryOnly:    opts.SummaryOnly,
			MaxOccurrences: opts.MaxOccurrences,
		})
	case FormatSARIF:
		return writeSARIFReport(out, status, doc, opts.MaxOccurrences, opts.SummaryOnly)
	default:
		return fmt.Errorf("unsupported output format %q", opts.Format)
	}
}

func writeJSONReport(
	out io.Writer,
	apiBaseURL string,
	status apiclient.JobStatus,
	doc report.UnifiedReportV2,
	filters IssueFilters,
	summaryOnly bool,
) error {
	if summaryOnly {
		doc.Issues = nil
	}

	payload, err := BuildReportEnvelope(apiBaseURL, status, doc, filters)
	if err != nil {
		return err
	}

	encoder := json.NewEncoder(out)
	encoder.SetIndent("", "  ")
	encoder.SetEscapeHTML(false)

	return encoder.Encode(payload)
}

func writeSummaryReportWithStyler(
	out io.Writer,
	apiBaseURL string,
	status apiclient.JobStatus,
	doc report.UnifiedReportV2,
	filters IssueFilters,
	maxOccurrences int,
	summaryOnly bool,
	styler ansiStyler,
) error {
	lines := buildSummaryLines(apiBaseURL, status, doc, filters, styler)

	for _, line := range lines {
		if _, writeErr := fmt.Fprintln(out, line); writeErr != nil {
			return writeErr
		}
	}

	if summaryOnly {
		return nil
	}

	return writeSummaryIssues(out, doc, maxOccurrences, styler)
}

func buildSummaryLines(
	_ string,
	status apiclient.JobStatus,
	doc report.UnifiedReportV2,
	filters IssueFilters,
	styler ansiStyler,
) []string {
	lines := []string{
		styler.bold("Job:") + " " + status.ID,
	}

	if status.State != apiclient.JobStateDone {
		lines = append(lines, styler.bold("State:")+" "+status.State)
	}

	if doc.Assessment != nil {
		lines = append(
			lines,
			fmt.Sprintf(
				"%s %s · %d actionable · %d expected · %d need review",
				styler.bold("Profile:"),
				doc.Assessment.Profile,
				doc.Assessment.Actionable,
				doc.Assessment.Expected,
				doc.Assessment.NeedsReview,
			),
		)
	}

	urls := collectReportURLs(doc)
	if len(urls) > 0 {
		lines = append(lines, styler.bold("URLs:")+" "+strings.Join(urls, ", "))
	}

	duration := formatDuration(doc)
	if duration != "" {
		lines = append(lines, styler.bold("Duration:")+" "+duration)
	}

	score := formatScore(doc)
	if score != "" && doc.Summary.Score != nil {
		lines = append(lines, styler.bold("Score:")+" "+styler.scoreValue(*doc.Summary.Score, score))
	}

	if domainLine := formatDomainScoresLine(doc, styler); domainLine != "" {
		lines = append(lines, styler.bold("Domain scores:")+" "+domainLine)
	}

	if passed := passedChecksCount(doc); passed > 0 {
		lines = append(lines, styler.bold("Passed checks:")+" "+styler.green(strconv.Itoa(passed)))
	}

	lines = append(lines, fmt.Sprintf(
		"%s %d scanned, %d with issues",
		styler.bold("Pages:"),
		doc.Summary.PagesScanned,
		doc.Summary.PagesWithIssues,
	))

	if sevLine := formatSeveritySummary(doc.Summary.BySeverity, doc.Summary.TotalIssues); sevLine != "" {
		lines = append(lines, styler.bold("Severity:")+" "+sevLine)
	}

	if lh := doc.Summary.LighthouseCategories; len(lh) > 0 {
		var parts []string
		for _, cat := range lh {
			parts = append(parts, fmt.Sprintf("%s=%.2f", string(cat.Id), cat.AvgScore))
		}

		lines = append(lines, styler.bold("Lighthouse:")+" "+strings.Join(parts, " "))
	}

	if cwvLine := formatCoreWebVitalsLine(doc.Pages); cwvLine != "" {
		lines = append(lines, styler.bold("Core Web Vitals:")+" "+cwvLine)
	}

	lines = appendFilterSummaryLines(lines, doc, filters, styler)

	return lines
}

func formatSeveritySummary(bySev report.SeverityCounts, totalIssues int) string {
	var severityParts []string

	if bySev.Critical > 0 {
		severityParts = append(severityParts, fmt.Sprintf("critical=%d", bySev.Critical))
	}

	if bySev.Serious > 0 {
		severityParts = append(severityParts, fmt.Sprintf("serious=%d", bySev.Serious))
	}

	if bySev.Moderate > 0 {
		severityParts = append(severityParts, fmt.Sprintf("moderate=%d", bySev.Moderate))
	}

	if bySev.Minor > 0 {
		severityParts = append(severityParts, fmt.Sprintf("minor=%d", bySev.Minor))
	}

	if infoCount(bySev) > 0 {
		severityParts = append(severityParts, fmt.Sprintf("info=%d", infoCount(bySev)))
	}

	if len(severityParts) == 0 {
		return ""
	}

	severityParts = append(severityParts, fmt.Sprintf("total=%d", totalIssues))

	return strings.Join(severityParts, " ")
}

func appendFilterSummaryLines(
	lines []string,
	doc report.UnifiedReportV2,
	filters IssueFilters,
	styler ansiStyler,
) []string {
	if filters.Truncated {
		lines = append(lines, fmt.Sprintf(
			"%s %d returned (truncated from %d; max=%d)",
			styler.bold("Issues:"),
			filters.IssuesReturned,
			filters.IssuesTotal,
			filters.MaxIssues,
		))
	} else {
		lines = append(lines, fmt.Sprintf("%s %d", styler.bold("Issues:"), filters.IssuesReturned))
	}

	if len(filters.Severities) > 0 {
		lines = append(lines, styler.bold("Severity filter:")+" "+strings.Join(filters.Severities, ", "))
	}

	if len(filters.Categories) > 0 {
		lines = append(lines, styler.bold("Category filter:")+" "+strings.Join(filters.Categories, ", "))
	}

	if len(filters.Scanners) > 0 {
		lines = append(lines, styler.bold("Scanner filter:")+" "+strings.Join(filters.Scanners, ", "))
	}

	if filters.Page != "" {
		lines = append(lines, styler.bold("Page filter:")+" "+filters.Page)
	}

	if len(doc.Errors) > 0 {
		lines = append(lines, fmt.Sprintf("%s %d", styler.bold("Report Errors:"), len(doc.Errors)))
	}

	return lines
}

func formatDomainScoresLine(doc report.UnifiedReportV2, styler ansiStyler) string {
	scores := resolveCategoryScores(doc)
	if len(scores) == 0 {
		return ""
	}

	parts := make([]string, 0, len(scores))
	for _, cat := range scores {
		label := strings.TrimSpace(cat.Label)
		if label == "" {
			label = domainCategoryLabel(cat.Category)
		}

		val := strconv.Itoa(cat.Score)
		if cat.ScoreGrade != "" {
			val = fmt.Sprintf("%d (%s)", cat.Score, cat.ScoreGrade)
		}

		parts = append(parts, fmt.Sprintf("%s %s", label, styler.scoreValue(cat.Score, val)))
	}

	return strings.Join(parts, " · ")
}

func resolveCategoryScores(doc report.UnifiedReportV2) []report.CategoryScoreSummary {
	if len(diff.IncompleteScanners(doc.Scanners)) > 0 {
		return nil
	}

	if doc.Assessment != nil && len(doc.Assessment.CategoryScores) > 0 {
		return doc.Assessment.CategoryScores
	}

	if len(doc.Summary.CategoryScores) > 0 {
		return doc.Summary.CategoryScores
	}

	return computeFallbackCategoryScores(doc)
}

func computeFallbackCategoryScores(doc report.UnifiedReportV2) []report.CategoryScoreSummary {
	active := activeReportDomains(doc)
	if len(active) == 0 {
		return nil
	}

	order := []report.DomainCategory{
		report.DomainCategoryAccessibility,
		report.DomainCategorySeo,
		report.DomainCategorySecurity,
		report.DomainCategoryLinks,
		report.DomainCategoryBestPractices,
		report.DomainCategoryPerformance,
	}

	penalties := make(map[report.DomainCategory]int)
	counts := make(map[report.DomainCategory]int)

	for _, issue := range doc.Issues {
		domain, ok := issuePrimaryDomain(issue)
		if !ok {
			continue
		}

		active[domain] = true
		counts[domain]++
		penalties[domain] += severityPenalty(issue.Severity)
	}

	result := make([]report.CategoryScoreSummary, 0, len(active))
	for _, cat := range order {
		if !active[cat] {
			continue
		}

		score := 100 - penalties[cat]
		if score < 0 {
			score = 0
		}

		result = append(result, report.CategoryScoreSummary{
			Category:   cat,
			Label:      domainCategoryLabel(cat),
			Score:      score,
			ScoreGrade: scoreGradeFor(score),
			IssueCount: counts[cat],
		})
	}

	return result
}

func activeReportDomains(doc report.UnifiedReportV2) map[report.DomainCategory]bool {
	active := make(map[report.DomainCategory]bool)

	for _, scanner := range doc.Scanners {
		switch strings.ToLower(scanner.Id) {
		case "axe":
			active[report.DomainCategoryAccessibility] = true
		case "seo", "content-seo", "marketing-seo", "schema-seo", "sitemap-seo":
			active[report.DomainCategorySeo] = true
		case "security-headers":
			active[report.DomainCategorySecurity] = true
		case "link-checker":
			active[report.DomainCategoryLinks] = true
		case "lighthouse":
			active[report.DomainCategoryAccessibility] = true
			active[report.DomainCategorySeo] = true
		}
	}

	for _, lh := range doc.Summary.LighthouseCategories {
		switch lh.Id {
		case report.LighthouseCategorySummaryIdBestPractices:
			active[report.DomainCategoryBestPractices] = true
		case report.LighthouseCategorySummaryIdPerformance:
			active[report.DomainCategoryPerformance] = true
		case report.LighthouseCategorySummaryIdAccessibility,
			report.LighthouseCategorySummaryIdSeo,
			report.LighthouseCategorySummaryIdPwa:
		}
	}

	return active
}

func severityPenalty(sev report.IssueSeverity) int {
	switch sev {
	case report.IssueSeverityCritical:
		return 15
	case report.IssueSeveritySerious:
		return 8
	case report.IssueSeverityModerate:
		return 4
	case report.IssueSeverityMinor:
		return 1
	case report.IssueSeverityInfo:
		return 0
	default:
		return 0
	}
}

func scoreGradeFor(score int) string {
	switch {
	case score >= 90:
		return "A"
	case score >= 80:
		return "B"
	case score >= 70:
		return "C"
	case score >= 60:
		return "D"
	default:
		return "F"
	}
}

func domainCategoryLabel(cat report.DomainCategory) string {
	switch cat {
	case report.DomainCategoryAccessibility:
		return "Accessibility"
	case report.DomainCategorySeo:
		return "SEO"
	case report.DomainCategorySecurity:
		return "Security"
	case report.DomainCategoryLinks:
		return "Links"
	case report.DomainCategoryBestPractices:
		return "Best Practices"
	case report.DomainCategoryPerformance:
		return "Performance"
	default:
		return string(cat)
	}
}

type coreWebVitalMetric struct {
	label string
	value string
}

type metricAccumulator struct {
	sum   float64
	count int
}

func (a *metricAccumulator) add(v *float64) {
	if v == nil {
		return
	}

	a.sum += *v
	a.count++
}

func (a metricAccumulator) avg() (float64, bool) {
	if a.count == 0 {
		return 0, false
	}

	return a.sum / float64(a.count), true
}

func formatCLSValue(v float64) string {
	if math.Round(v*1000) == math.Round(v*100)*10 {
		return fmt.Sprintf("%.2f", v)
	}

	return fmt.Sprintf("%.3f", v)
}

func summarizeCoreWebVitals(pages []report.PageSummary) []coreWebVitalMetric {
	var lcp, cls, tbt, fcp, ttfb metricAccumulator

	for _, page := range pages {
		if page.CoreWebVitals == nil {
			continue
		}

		lcp.add(page.CoreWebVitals.LcpMs)
		cls.add(page.CoreWebVitals.Cls)
		tbt.add(page.CoreWebVitals.TbtMs)
		fcp.add(page.CoreWebVitals.FcpMs)
		ttfb.add(page.CoreWebVitals.TtfbMs)
	}

	var metrics []coreWebVitalMetric

	if v, ok := lcp.avg(); ok {
		metrics = append(metrics, coreWebVitalMetric{label: "LCP", value: fmt.Sprintf("%dms", int64(math.Round(v)))})
	}

	if v, ok := cls.avg(); ok {
		metrics = append(metrics, coreWebVitalMetric{label: "CLS", value: formatCLSValue(v)})
	}

	if v, ok := tbt.avg(); ok {
		metrics = append(metrics, coreWebVitalMetric{label: "TBT", value: fmt.Sprintf("%dms", int64(math.Round(v)))})
	}

	if v, ok := fcp.avg(); ok {
		metrics = append(metrics, coreWebVitalMetric{label: "FCP", value: fmt.Sprintf("%dms", int64(math.Round(v)))})
	}

	if v, ok := ttfb.avg(); ok {
		metrics = append(metrics, coreWebVitalMetric{label: "TTFB", value: fmt.Sprintf("%dms", int64(math.Round(v)))})
	}

	return metrics
}

func formatCoreWebVitalsLine(pages []report.PageSummary) string {
	metrics := summarizeCoreWebVitals(pages)
	if len(metrics) == 0 {
		return ""
	}

	parts := make([]string, 0, len(metrics))
	for _, m := range metrics {
		parts = append(parts, m.label+"="+m.value)
	}

	return strings.Join(parts, " · ")
}

func passedChecksCount(doc report.UnifiedReportV2) int {
	if doc.Summary.PassedRulesCount != nil {
		return *doc.Summary.PassedRulesCount
	}

	passed := make(map[string]bool)
	failed := make(map[string]bool)

	for _, scanner := range doc.Scanners {
		for _, page := range scanner.Pages {
			for _, rule := range page.Rules {
				key := scanner.Id + "/" + rule.RuleId
				switch rule.Outcome {
				case report.RuleEvaluationOutcomeFail, report.RuleEvaluationOutcomeError:
					failed[key] = true
				case report.RuleEvaluationOutcomePass:
					passed[key] = true
				case report.RuleEvaluationOutcomeIncomplete, report.RuleEvaluationOutcomeInapplicable:
				}
			}
		}
	}

	count := 0

	for key := range passed {
		if !failed[key] {
			count++
		}
	}

	return count
}

type terminalRuleGroup struct {
	key    string
	issues []report.IssueDetail
	pages  []string
}

func groupTerminalIssues(issues []report.IssueDetail) []terminalRuleGroup {
	indexByKey := make(map[string]int)
	groups := make([]terminalRuleGroup, 0, len(issues))
	seenPage := make(map[string]map[string]bool)

	for _, issue := range issues {
		key := issue.Scanner + "/" + issue.RuleId
		idx, exists := indexByKey[key]

		if !exists {
			idx = len(groups)
			indexByKey[key] = idx
			seenPage[key] = make(map[string]bool)
			groups = append(groups, terminalRuleGroup{key: key})
		}

		groups[idx].issues = append(groups[idx].issues, issue)
		if issue.PageUrl != "" && !seenPage[key][issue.PageUrl] {
			seenPage[key][issue.PageUrl] = true
			groups[idx].pages = append(groups[idx].pages, issue.PageUrl)
		}
	}

	return groups
}

func writeSummaryIssues(
	out io.Writer,
	doc report.UnifiedReportV2,
	maxOccurrences int,
	styler ansiStyler,
) error {
	if len(doc.Issues) == 0 {
		_, err := fmt.Fprintln(out, "\nNo issues found.")
		return err
	}

	if _, err := fmt.Fprintln(out, "\n"+styler.bold("Issues:")); err != nil {
		return err
	}

	groups := groupTerminalIssues(doc.Issues)
	for i, group := range groups {
		if i > 0 {
			if _, err := fmt.Fprintln(out); err != nil {
				return err
			}
		}

		if len(group.issues) == 1 {
			if err := writeSummaryIssue(out, group.issues[0], maxOccurrences, styler); err != nil {
				return err
			}

			continue
		}

		if err := writeGroupedSummaryIssue(out, group, maxOccurrences, styler); err != nil {
			return err
		}
	}

	return nil
}

func writeSummaryIssue(
	out io.Writer,
	issue report.IssueDetail,
	maxOccurrences int,
	styler ansiStyler,
) error {
	scopeTag := formatIssueScopeTag(issue)

	if _, err := fmt.Fprintf(
		out,
		"- %s %s %s%s\n  %s\n",
		styler.severityBadge(issue.Severity),
		styler.bold(issue.Title),
		styler.dim(fmt.Sprintf("(%s/%s)", issue.Scanner, issue.RuleId)),
		scopeTag,
		issue.PageUrl,
	); err != nil {
		return err
	}

	if issue.Description != "" {
		if _, err := fmt.Fprintf(out, "  %s\n", issue.Description); err != nil {
			return err
		}
	}

	if err := writeIssueMetadataLines(out, issue, false); err != nil {
		return err
	}

	return writeTextOccurrences(out, issue.Occurrences, maxOccurrences, stringValue(issue.HowToFix))
}

func writeGroupedSummaryIssue(
	out io.Writer,
	group terminalRuleGroup,
	maxOccurrences int,
	styler ansiStyler,
) error {
	lead := group.issues[0]
	scopeTag := formatGroupScopeTag(group.issues)
	pageCount := len(group.pages)

	if pageCount == 0 {
		pageCount = len(group.issues)
	}

	if _, err := fmt.Fprintf(
		out,
		"- %s %s %s%s — %d issues across %d pages\n",
		styler.severityBadge(lead.Severity),
		styler.bold(lead.Title),
		styler.dim(fmt.Sprintf("(%s/%s)", lead.Scanner, lead.RuleId)),
		scopeTag,
		len(group.issues),
		pageCount,
	); err != nil {
		return err
	}

	if lead.Description != "" {
		if _, err := fmt.Fprintf(out, "  %s\n", lead.Description); err != nil {
			return err
		}
	}

	if err := writeIssueMetadataLines(out, lead, true); err != nil {
		return err
	}

	return writeGroupedAffectedPages(out, group, maxOccurrences)
}

func writeIssueMetadataLines(out io.Writer, issue report.IssueDetail, conciseFix bool) error {
	if issue.Category != nil && *issue.Category != "" {
		if _, err := fmt.Fprintf(out, "  Category: %s\n", *issue.Category); err != nil {
			return err
		}
	}

	fixText := resolveIssueFixSummary(issue)
	if fixText != "" {
		label := "How to fix"
		val := fixText

		if conciseFix {
			label = "Fix"
			val = truncateInline(fixText)
		}

		if _, err := fmt.Fprintf(out, "  %s: %s\n", label, val); err != nil {
			return err
		}
	}

	if len(issue.WcagTags) > 0 {
		if _, err := fmt.Fprintf(out, "  WCAG: %s\n", strings.Join(issue.WcagTags, ", ")); err != nil {
			return err
		}
	}

	if highlights := formatScannerDataHighlights(issue); highlights != "" {
		if _, err := fmt.Fprintf(out, "  Details: %s\n", highlights); err != nil {
			return err
		}
	}

	return nil
}

func resolveIssueFixSummary(issue report.IssueDetail) string {
	if issue.HowToFix != nil && strings.TrimSpace(*issue.HowToFix) != "" {
		return strings.TrimSpace(*issue.HowToFix)
	}

	if issue.Remediation != nil && issue.Remediation.Summary != nil &&
		strings.TrimSpace(*issue.Remediation.Summary) != "" {
		return strings.TrimSpace(*issue.Remediation.Summary)
	}

	return ""
}

func writeGroupedAffectedPages(out io.Writer, group terminalRuleGroup, maxOccurrences int) error {
	limit := len(group.issues)

	if maxOccurrences > 0 {
		capLimit := maxOccurrences
		if capLimit < 3 {
			capLimit = 3
		}

		if limit > capLimit {
			limit = capLimit
		}
	}

	if _, err := fmt.Fprintf(out, "  Affected pages (%d of %d):\n", limit, len(group.issues)); err != nil {
		return err
	}

	for i := range limit {
		item := group.issues[i]
		line := "    - " + item.PageUrl

		if len(item.Occurrences) > 0 {
			if sel := stringValue(item.Occurrences[0].Selector); sel != "" {
				line += fmt.Sprintf(" (`%s`)", sel)
			}
		}

		if _, err := fmt.Fprintln(out, line); err != nil {
			return err
		}
	}

	if len(group.issues) > limit {
		if _, err := fmt.Fprintf(out, "    ... and %d more page(s)\n", len(group.issues)-limit); err != nil {
			return err
		}
	}

	return nil
}

func formatIssueScopeTag(issue report.IssueDetail) string {
	if issue.Scope != nil && *issue.Scope == report.IssueScopeOrigin {
		return " [origin-wide]"
	}

	return ""
}

func formatGroupScopeTag(issues []report.IssueDetail) string {
	for _, issue := range issues {
		if issue.Scope != nil && *issue.Scope == report.IssueScopeOrigin {
			return " [origin-wide]"
		}
	}

	return ""
}

func writeTextOccurrences(
	out io.Writer,
	occurrences []report.IssueOccurrence,
	maxOccurrences int,
	issueHowToFix string,
) error {
	if len(occurrences) == 0 {
		return nil
	}

	limit := maxOccurrences
	if limit <= 0 || limit > len(occurrences) {
		limit = len(occurrences)
	}

	if _, err := fmt.Fprintf(out, "  Occurrences (%d of %d):\n", limit, len(occurrences)); err != nil {
		return err
	}

	for i := range limit {
		occ := occurrences[i]
		line := formatOccurrenceLine(i+1, occ)

		if _, err := fmt.Fprintln(out, line); err != nil {
			return err
		}

		if fs := stringValue(occ.FailureSummary); fs != "" && fs != issueHowToFix {
			if _, err := fmt.Fprintf(out, "       %s\n", fs); err != nil {
				return err
			}
		}
	}

	return nil
}

func formatOccurrenceLine(index int, occ report.IssueOccurrence) string {
	selector := stringValue(occ.Selector)
	html := stringValue(occ.Html)
	failureSummary := stringValue(occ.FailureSummary)

	line := fmt.Sprintf("    %d.", index)

	switch {
	case selector != "":
		line += fmt.Sprintf(" `%s`", selector)
		if html != "" {
			line += " — " + html
		}
	case html != "":
		line += " " + html
	case failureSummary != "":
		line += " " + failureSummary
	}

	return line
}

func formatDuration(doc report.UnifiedReportV2) string {
	ms := durationMS(doc.Meta.DurationMs)
	if ms == nil {
		return ""
	}

	return formatDurationMs(*ms)
}

func formatDurationMs(durationMs int64) string {
	return fmt.Sprintf("%.1fs", float64(durationMs)/1000)
}

func durationMS(value *float64) *int64 {
	if value == nil {
		return nil
	}

	rounded := int64(*value)

	return &rounded
}

func formatScore(doc report.UnifiedReportV2) string {
	if doc.Summary.Score == nil {
		return ""
	}

	if doc.Summary.ScoreGrade != nil && *doc.Summary.ScoreGrade != "" {
		return fmt.Sprintf("%d (%s)", *doc.Summary.Score, *doc.Summary.ScoreGrade)
	}

	return strconv.Itoa(*doc.Summary.Score)
}

func infoCount(counts report.SeverityCounts) int {
	if counts.Info == nil {
		return 0
	}

	return *counts.Info
}

func ActionableIssues(doc report.UnifiedReportV2, issues []report.IssueDetail) []report.IssueDetail {
	selected := make([]report.IssueDetail, 0, len(issues))
	for _, issue := range issues {
		if doc.Assessment != nil {
			if value, ok := doc.Assessment.DispositionByIssue[issue.Id]; ok &&
				value != report.FindingDispositionActionable {
				continue
			}
		}

		if incomplete, ok := issue.ScannerData["axeIncomplete"].(bool); ok && incomplete {
			continue
		}

		selected = append(selected, issue)
	}

	return selected
}
