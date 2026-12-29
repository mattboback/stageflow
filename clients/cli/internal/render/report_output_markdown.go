package render

import (
	"fmt"
	"io"
	"math"
	"net/url"
	"sort"
	"strconv"
	"strings"

	"github.com/mattboback/stageflow/clients/cli/internal/apiclient"
	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
	"github.com/mattboback/stageflow/libs/go/diff"
)

const (
	markdownReportMarker    = "<!-- stageflow-report -->"
	maxMarkdownSamplePages  = 10
	defaultMarkdownOccLimit = 3
)

type markdownRenderOptions struct {
	SummaryOnly    bool
	MaxOccurrences int
}

// Markdown is a CI digest and GitHub Step Summary. Detailed evidence remains in the full report.
func writeMarkdownReport(
	out io.Writer,
	apiBaseURL string,
	status apiclient.JobStatus,
	doc report.UnifiedReportV2,
	filters IssueFilters,
	opts markdownRenderOptions,
) error {
	link, err := buildAPILink(apiBaseURL, "/scan/"+url.PathEscape(status.ID)+"/report")
	if err != nil {
		return err
	}

	if _, err = fmt.Fprintf(out, "%s\n\n## Scan Summary\n\n", markdownReportMarker); err != nil {
		return err
	}

	if err = writeMarkdownAssessmentHeader(out, doc.Assessment); err != nil {
		return err
	}

	if err = writeMarkdownScanTotals(out, doc, filters); err != nil {
		return err
	}

	if err = writeMarkdownDomainAndLighthouseTables(out, doc); err != nil {
		return err
	}

	if err = writeMarkdownScannerCoverage(out, doc); err != nil {
		return err
	}

	if !opts.SummaryOnly && len(doc.Issues) > 0 {
		if err = writeMarkdownFindings(out, doc, opts.MaxOccurrences); err != nil {
			return err
		}
	}

	if err = writeMarkdownTrailingNotes(out, doc); err != nil {
		return err
	}

	_, err = fmt.Fprintf(out, "[View full report (24h)](%s)\n", link)

	return err
}

func writeMarkdownAssessmentHeader(out io.Writer, assessment *report.ReportAssessment) error {
	if assessment == nil {
		return nil
	}

	if _, err := fmt.Fprintf(
		out,
		"**Profile:** %s · %d actionable · %d expected · %d need human review\n\n",
		assessment.Profile,
		assessment.Actionable,
		assessment.Expected,
		assessment.NeedsReview,
	); err != nil {
		return err
	}

	if assessment.Score == nil {
		return nil
	}

	scoreLabel := strconv.Itoa(*assessment.Score)
	if assessment.ScoreGrade != nil && *assessment.ScoreGrade != "" {
		scoreLabel = fmt.Sprintf("%d (%s)", *assessment.Score, *assessment.ScoreGrade)
	}

	_, err := fmt.Fprintf(
		out,
		"**Automated profile score:** %s (raw observations remain below)\n\n",
		scoreLabel,
	)

	return err
}

func writeMarkdownScanTotals(out io.Writer, doc report.UnifiedReportV2, filters IssueFilters) error {
	if err := writeMarkdownScoreOrPartialBanner(out, doc); err != nil {
		return err
	}

	if _, err := fmt.Fprintln(
		out,
		"| Critical | Serious | Moderate | Minor | Info |\n| --- | --- | --- | --- | --- |",
	); err != nil {
		return err
	}

	counts := doc.Summary.BySeverity
	if _, err := fmt.Fprintf(
		out,
		"| %d | %d | %d | %d | %d |\n\n",
		counts.Critical,
		counts.Serious,
		counts.Moderate,
		counts.Minor,
		infoCount(counts),
	); err != nil {
		return err
	}

	if hasActiveIssueFilters(filters) {
		if _, err := fmt.Fprintf(
			out,
			"Showing %d of %d issue records after output limits and filters; severity totals describe the full scan.\n\n",
			filters.IssuesReturned,
			doc.Summary.TotalIssues,
		); err != nil {
			return err
		}
	}

	return nil
}

func writeMarkdownScoreOrPartialBanner(out io.Writer, doc report.UnifiedReportV2) error {
	if missing := diff.IncompleteScanners(doc.Scanners); len(missing) > 0 {
		_, err := fmt.Fprintf(
			out,
			"**Partial report** — not fully scanned: %s. No site score is given.\n\n",
			strings.Join(missing, ", "),
		)

		return err
	}

	passed := passedChecksCount(doc)
	score := formatScore(doc)

	if score != "" {
		passedSuffix := ""
		if passed > 0 {
			passedSuffix = fmt.Sprintf(" · %d checks passed", passed)
		}

		_, err := fmt.Fprintf(
			out,
			"**Score:** %s · %d pages scanned%s\n\n",
			score,
			doc.Summary.PagesScanned,
			passedSuffix,
		)

		return err
	}

	if passed > 0 {
		_, err := fmt.Fprintf(out, "**Passed checks:** %d\n\n", passed)

		return err
	}

	return nil
}

func hasActiveIssueFilters(filters IssueFilters) bool {
	return filters.Truncated ||
		len(filters.Severities) > 0 ||
		len(filters.Categories) > 0 ||
		len(filters.Scanners) > 0 ||
		filters.Page != ""
}

func writeMarkdownDomainAndLighthouseTables(out io.Writer, doc report.UnifiedReportV2) error {
	if err := writeMarkdownDomainScoresTable(out, doc); err != nil {
		return err
	}

	if err := writeMarkdownLighthouseTable(out, doc); err != nil {
		return err
	}

	return writeMarkdownCoreWebVitalsTable(out, doc)
}

func writeMarkdownDomainScoresTable(out io.Writer, doc report.UnifiedReportV2) error {
	catScores := resolveCategoryScores(doc)
	if len(catScores) == 0 {
		return nil
	}

	if _, err := fmt.Fprintln(
		out,
		"### Domain Sub-Scores\n\n| Domain | Score | Grade | Findings |\n| --- | --- | --- | --- |",
	); err != nil {
		return err
	}

	for _, cat := range catScores {
		label := strings.TrimSpace(cat.Label)
		if label == "" {
			label = domainCategoryLabel(cat.Category)
		}

		if _, err := fmt.Fprintf(
			out,
			"| %s | %d | %s | %d |\n",
			markdownCell(label),
			cat.Score,
			markdownCell(cat.ScoreGrade),
			cat.IssueCount,
		); err != nil {
			return err
		}
	}

	_, err := fmt.Fprintln(out)

	return err
}

func writeMarkdownLighthouseTable(out io.Writer, doc report.UnifiedReportV2) error {
	lh := doc.Summary.LighthouseCategories
	if len(lh) == 0 {
		return nil
	}

	if _, err := fmt.Fprintln(
		out,
		"### Lighthouse Categories\n\n| Category | Score |\n| --- | --- |",
	); err != nil {
		return err
	}

	for _, cat := range lh {
		scorePct := int(math.Round(cat.AvgScore * 100))
		if _, err := fmt.Fprintf(
			out,
			"| %s | %d |\n",
			markdownCell(cat.Title),
			scorePct,
		); err != nil {
			return err
		}
	}

	_, err := fmt.Fprintln(out)

	return err
}

func writeMarkdownCoreWebVitalsTable(out io.Writer, doc report.UnifiedReportV2) error {
	metrics := summarizeCoreWebVitals(doc.Pages)
	if len(metrics) == 0 {
		return nil
	}

	if _, err := fmt.Fprintln(
		out,
		"### Core Web Vitals\n\n| Metric | Value |\n| --- | --- |",
	); err != nil {
		return err
	}

	for _, m := range metrics {
		if _, err := fmt.Fprintf(
			out,
			"| %s | %s |\n",
			markdownCell(m.label),
			markdownCell(m.value),
		); err != nil {
			return err
		}
	}

	_, err := fmt.Fprintln(out)

	return err
}

func writeMarkdownScannerCoverage(out io.Writer, doc report.UnifiedReportV2) error {
	if len(doc.Scanners) == 0 {
		return nil
	}

	if _, err := fmt.Fprintln(
		out,
		"### Scanner Coverage\n\n| Scanner | Status | Findings | Duration |\n| --- | --- | --- | --- |",
	); err != nil {
		return err
	}

	for _, scanner := range doc.Scanners {
		findings := scannerFindingsCount(doc, scanner)
		duration := "—"

		if ms := durationMS(scanner.DurationMs); ms != nil {
			duration = formatDurationMs(*ms)
		}

		if _, err := fmt.Fprintf(
			out,
			"| %s | %s | %d | %s |\n",
			markdownCell(scanner.Id),
			markdownCell(string(scanner.Status)),
			findings,
			duration,
		); err != nil {
			return err
		}
	}

	_, err := fmt.Fprintln(out)

	return err
}

func scannerFindingsCount(doc report.UnifiedReportV2, scanner report.ScannerSummary) int {
	if scanner.IssueCount != nil {
		return *scanner.IssueCount
	}

	if count, ok := doc.Summary.ByScanner[scanner.Id]; ok {
		return count
	}

	return 0
}

func writeMarkdownFindings(out io.Writer, doc report.UnifiedReportV2, maxOccurrences int) error {
	if doc.Assessment == nil {
		return writeMarkdownFindingSection(
			out,
			"Findings",
			"Raw issue records grouped by rule; counts are not element occurrences. "+
				"Expected observations and items needing review remain included.",
			doc.Issues,
			maxOccurrences,
		)
	}

	actionable, needsReview, expected := partitionIssuesByDisposition(doc)

	sections := []struct {
		heading  string
		subtitle string
		issues   []report.IssueDetail
	}{
		{
			heading:  "Actionable Findings",
			subtitle: "Confirmed defects under the active scan profile.",
			issues:   actionable,
		},
		{
			heading:  "Needs Manual Review",
			subtitle: "Observations requiring human verification.",
			issues:   needsReview,
		},
		{
			heading:  "Expected (Staging)",
			subtitle: "Observations expected for non-production environments.",
			issues:   expected,
		},
	}

	for _, sec := range sections {
		if len(sec.issues) == 0 {
			continue
		}

		if err := writeMarkdownFindingSection(
			out,
			sec.heading,
			sec.subtitle,
			sec.issues,
			maxOccurrences,
		); err != nil {
			return err
		}
	}

	return nil
}

func partitionIssuesByDisposition(
	doc report.UnifiedReportV2,
) ([]report.IssueDetail, []report.IssueDetail, []report.IssueDetail) {
	var actionable []report.IssueDetail

	var needsReview []report.IssueDetail

	var expected []report.IssueDetail

	for _, issue := range doc.Issues {
		switch resolveIssueDisposition(doc.Assessment, issue) {
		case report.FindingDispositionExpected:
			expected = append(expected, issue)
		case report.FindingDispositionNeedsReview:
			needsReview = append(needsReview, issue)
		case report.FindingDispositionActionable:
			actionable = append(actionable, issue)
		}
	}

	return actionable, needsReview, expected
}

func resolveIssueDisposition(
	assessment *report.ReportAssessment,
	issue report.IssueDetail,
) report.FindingDisposition {
	if assessment != nil {
		if disp, ok := assessment.DispositionByIssue[issue.Id]; ok {
			return disp
		}
	}

	if incomplete, ok := issue.ScannerData["axeIncomplete"].(bool); ok && incomplete {
		return report.FindingDispositionNeedsReview
	}

	return report.FindingDispositionActionable
}

type markdownRuleGroup struct {
	issue  report.IssueDetail
	issues []report.IssueDetail
	pages  map[string]struct{}
	count  int
}

func writeMarkdownFindingSection(
	out io.Writer,
	heading string,
	subtitle string,
	issues []report.IssueDetail,
	maxOccurrences int,
) error {
	ordered := groupMarkdownRules(issues)

	if _, err := fmt.Fprintf(out, "### %s\n\n%s\n\n", heading, subtitle); err != nil {
		return err
	}

	for _, group := range ordered {
		if err := writeMarkdownRuleGroupItem(out, group, maxOccurrences); err != nil {
			return err
		}
	}

	_, err := fmt.Fprintln(out)

	return err
}

func writeMarkdownRuleGroupItem(
	out io.Writer,
	group *markdownRuleGroup,
	maxOccurrences int,
) error {
	issue := group.issue
	badge := markdownSeverityBadge(issue.Severity)

	if _, err := fmt.Fprintf(
		out,
		"- **[%s] %s** — %d issue record(s) across %d page(s) (`%s/%s`).\n",
		badge,
		markdownCell(issue.Title),
		group.count,
		len(group.pages),
		markdownInlineCode(issue.Scanner),
		markdownInlineCode(issue.RuleId),
	); err != nil {
		return err
	}

	fix := resolveMarkdownFixText(issue)
	if fix != "" {
		if _, err := fmt.Fprintf(out, "  Fix: %s\n", markdownCell(fix)); err != nil {
			return err
		}
	}

	return writeMarkdownRuleDetails(out, group, maxOccurrences)
}

func resolveMarkdownFixText(issue report.IssueDetail) string {
	fix := strings.TrimSpace(stringValue(issue.HowToFix))
	if fix == "" && issue.Remediation != nil {
		fix = strings.TrimSpace(stringValue(issue.Remediation.Summary))
	}

	if fix == "" && len(issue.Occurrences) > 0 {
		fix = strings.TrimSpace(stringValue(issue.Occurrences[0].FailureSummary))
	}

	return fix
}

func writeMarkdownRuleDetails(
	out io.Writer,
	group *markdownRuleGroup,
	maxOccurrences int,
) error {
	pages := sortedPageKeys(group.pages)
	occurrences := collectGroupSampleOccurrences(group.issues, maxOccurrences)
	_, remLang, remCode := extractRemediationSample(group.issue.Remediation)

	if len(pages) == 0 && len(occurrences) == 0 && remCode == "" {
		return nil
	}

	if _, err := fmt.Fprint(out, "  <details><summary>Affected pages &amp; evidence</summary>\n\n"); err != nil {
		return err
	}

	if err := writeMarkdownDetailPages(out, pages); err != nil {
		return err
	}

	if err := writeMarkdownDetailOccurrences(out, occurrences); err != nil {
		return err
	}

	if remCode != "" {
		fence := markdownFenceFor(remCode)
		if _, err := fmt.Fprintf(
			out,
			"  %s%s\n%s\n  %s\n\n",
			fence,
			remLang,
			indentBlock(remCode, "  "),
			fence,
		); err != nil {
			return err
		}
	}

	_, err := fmt.Fprint(out, "  </details>\n")

	return err
}

func writeMarkdownDetailPages(out io.Writer, pages []string) error {
	if len(pages) == 0 {
		return nil
	}

	limit := len(pages)
	if limit > maxMarkdownSamplePages {
		limit = maxMarkdownSamplePages
	}

	for i := range limit {
		if _, err := fmt.Fprintf(out, "  - Page: `%s`\n", markdownInlineCode(pages[i])); err != nil {
			return err
		}
	}

	if len(pages) > limit {
		if _, err := fmt.Fprintf(out, "  - ... and %d more page(s)\n", len(pages)-limit); err != nil {
			return err
		}
	}

	_, err := fmt.Fprintln(out)

	return err
}

func writeMarkdownDetailOccurrences(out io.Writer, occurrences []report.IssueOccurrence) error {
	if len(occurrences) == 0 {
		return nil
	}

	for _, occ := range occurrences {
		sel := strings.TrimSpace(stringValue(occ.Selector))
		html := truncateInline(stringValue(occ.Html))

		switch {
		case sel != "" && html != "":
			if _, err := fmt.Fprintf(
				out,
				"  - Selector: `%s` — `%s`\n",
				markdownInlineCode(sel),
				markdownInlineCode(html),
			); err != nil {
				return err
			}
		case sel != "":
			if _, err := fmt.Fprintf(out, "  - Selector: `%s`\n", markdownInlineCode(sel)); err != nil {
				return err
			}
		case html != "":
			if _, err := fmt.Fprintf(out, "  - Element: `%s`\n", markdownInlineCode(html)); err != nil {
				return err
			}
		}
	}

	_, err := fmt.Fprintln(out)

	return err
}

func collectGroupSampleOccurrences(
	issues []report.IssueDetail,
	maxOccurrences int,
) []report.IssueOccurrence {
	limit := maxOccurrences
	if limit <= 0 {
		limit = defaultMarkdownOccLimit
	}

	var samples []report.IssueOccurrence

	for _, issue := range issues {
		for _, occ := range issue.Occurrences {
			if stringValue(occ.Selector) == "" && stringValue(occ.Html) == "" {
				continue
			}

			samples = append(samples, occ)
			if len(samples) >= limit {
				return samples
			}
		}
	}

	return samples
}

func sortedPageKeys(pageSet map[string]struct{}) []string {
	pages := make([]string, 0, len(pageSet))
	for page := range pageSet {
		if page != "" {
			pages = append(pages, page)
		}
	}

	sort.Strings(pages)

	return pages
}

func writeMarkdownTrailingNotes(out io.Writer, doc report.UnifiedReportV2) error {
	checks := make([]string, 0, len(doc.ManualChecks))
	for _, check := range doc.ManualChecks {
		checks = append(checks, check.Title)
	}

	if err := writeMarkdownNotes(out, "Manual checks", checks); err != nil {
		return err
	}

	warnings := make([]string, 0, len(doc.Errors))
	for _, warning := range doc.Errors {
		warnings = append(warnings, warning.Message)
	}

	return writeMarkdownNotes(out, "Scan warnings", warnings)
}

func writeMarkdownNotes(out io.Writer, heading string, notes []string) error {
	if len(notes) == 0 {
		return nil
	}

	if _, err := fmt.Fprintf(out, "### %s\n\n", heading); err != nil {
		return err
	}

	for _, note := range notes {
		if _, err := fmt.Fprintf(out, "- %s\n", markdownCell(note)); err != nil {
			return err
		}
	}

	_, err := fmt.Fprintln(out)

	return err
}

func groupMarkdownRules(issues []report.IssueDetail) []*markdownRuleGroup {
	groups := make(map[string]*markdownRuleGroup)

	for _, issue := range issues {
		key := issue.Scanner + "/" + issue.RuleId

		group := groups[key]
		if group == nil {
			group = &markdownRuleGroup{issue: issue, pages: make(map[string]struct{})}
			groups[key] = group
		}

		group.issues = append(group.issues, issue)
		group.pages[issue.PageUrl] = struct{}{}
		group.count++

		if severityRank(issue.Severity) > severityRank(group.issue.Severity) {
			group.issue = issue
		} else if group.issue.Remediation == nil && issue.Remediation != nil {
			group.issue.Remediation = issue.Remediation
		}
	}

	ordered := make([]*markdownRuleGroup, 0, len(groups))
	for _, group := range groups {
		ordered = append(ordered, group)
	}

	sort.Slice(ordered, func(i, j int) bool {
		a, b := ordered[i], ordered[j]
		if severityRank(a.issue.Severity) != severityRank(b.issue.Severity) {
			return severityRank(a.issue.Severity) > severityRank(b.issue.Severity)
		}

		if len(a.pages) != len(b.pages) {
			return len(a.pages) > len(b.pages)
		}

		return a.issue.Scanner+"/"+a.issue.RuleId < b.issue.Scanner+"/"+b.issue.RuleId
	})

	return ordered
}

func markdownSeverityBadge(sev report.IssueSeverity) string {
	switch sev {
	case report.IssueSeverityCritical:
		return "Critical"
	case report.IssueSeveritySerious:
		return "Serious"
	case report.IssueSeverityModerate:
		return "Moderate"
	case report.IssueSeverityMinor:
		return "Minor"
	case report.IssueSeverityInfo:
		return "Info"
	default:
		return string(sev)
	}
}

func markdownCell(value string) string {
	return strings.NewReplacer("|", "\\|", "\n", " ", "\r", " ", "<", "&lt;", ">", "&gt;").
		Replace(strings.TrimSpace(value))
}

func markdownInlineCode(value string) string {
	return strings.NewReplacer("`", "'", "\n", " ", "\r", " ").Replace(strings.TrimSpace(value))
}

func markdownFenceFor(code string) string {
	longest := 0
	current := 0

	for i := range len(code) {
		if code[i] == '`' {
			current++
			if current > longest {
				longest = current
			}
		} else {
			current = 0
		}
	}

	if longest < 3 {
		return "```"
	}

	return strings.Repeat("`", longest+1)
}

func indentBlock(text, prefix string) string {
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		lines[i] = prefix + line
	}

	return strings.Join(lines, "\n")
}

func stringValue(value *string) string {
	if value == nil {
		return ""
	}

	return *value
}
