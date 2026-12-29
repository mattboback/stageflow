// Package diffrender owns the CLI-facing Diff envelope types along with all
// rendering and pure regression evaluation logic used by `stageflow diff`.
package diffrender

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strconv"
	"strings"

	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
	"github.com/mattboback/stageflow/libs/go/diff"
)

const markdownDiffMarker = "<!-- stageflow-diff -->"

// Envelope is the user-visible JSON shape for a diff result.
type Envelope struct {
	Schema    string               `json:"schema"`
	Baseline  BaselineMeta         `json:"baseline"`
	Current   CurrentMeta          `json:"current"`
	Delta     Delta                `json:"delta"`
	New       []report.IssueDetail `json:"new"`
	Fixed     []report.IssueDetail `json:"fixed"`
	Regressed bool                 `json:"regressed"`
	// SkippedScanners did not finish in one of the reports and were not
	// compared.
	SkippedScanners      []string `json:"skippedScanners,omitempty"`
	IncompatibleIdentity bool     `json:"incompatibleIdentity,omitempty"`
	NotComparedPages     []string `json:"notComparedPages,omitempty"`
	ContextLimited       bool     `json:"contextLimited,omitempty"`
	ReportURL            string   `json:"-"`
}

type BaselineMeta struct {
	File        string `json:"file"`
	Score       *int   `json:"score,omitempty"`
	TotalIssues int    `json:"totalIssues"`
}

type CurrentMeta struct {
	JobID       string `json:"jobId,omitempty"`
	File        string `json:"file,omitempty"`
	Score       *int   `json:"score,omitempty"`
	TotalIssues int    `json:"totalIssues"`
}

type CategoryScoreDelta struct {
	Category      report.DomainCategory `json:"category"`
	Label         string                `json:"label"`
	BaselineScore int                   `json:"baselineScore"`
	CurrentScore  int                   `json:"currentScore"`
	Delta         int                   `json:"delta"`
}

type Delta struct {
	ScoreDelta      *int                 `json:"scoreDelta,omitempty"`
	CategoryDeltas  []CategoryScoreDelta `json:"categoryDeltas,omitempty"`
	NewIssues       int                  `json:"newIssues"`
	FixedIssues     int                  `json:"fixedIssues"`
	UnchangedIssues int                  `json:"unchangedIssues"`
}

// Format selects a rendering style.
type Format int

const (
	FormatJSON Format = iota
	FormatText
	FormatMarkdown
)

// FromResult converts a lib-level diff.Result into the CLI envelope.
func FromResult(r diff.Result, baselineFile, currentFile string) Envelope {
	return Envelope{
		Schema: r.Schema,
		Baseline: BaselineMeta{
			File:        baselineFile,
			Score:       r.Baseline.Score,
			TotalIssues: r.Baseline.TotalIssues,
		},
		Current: CurrentMeta{
			JobID:       r.Current.JobID,
			File:        currentFile,
			Score:       r.Current.Score,
			TotalIssues: r.Current.TotalIssues,
		},
		Delta: Delta{
			ScoreDelta:      r.Delta.ScoreDelta,
			NewIssues:       r.Delta.NewIssues,
			FixedIssues:     r.Delta.FixedIssues,
			UnchangedIssues: r.Delta.UnchangedIssues,
		},
		New:                  r.New,
		Fixed:                r.Fixed,
		SkippedScanners:      r.SkippedScanners,
		IncompatibleIdentity: r.IncompatibleIdentity,
		NotComparedPages:     r.NotComparedPages,
		ContextLimited:       r.ContextLimited,
	}
}

// WithReportMetadata enriches an Envelope with Domain Sub-Score deltas (when
// both reports carry CategoryScores and scores are comparable) and an optional
// live report URL for Markdown output.
func WithReportMetadata(
	env Envelope,
	baseline, current report.UnifiedReportV2,
	apiBaseURL, jobID string,
) Envelope {
	if canCompareScores(env) {
		env.Delta.CategoryDeltas = ComputeCategoryDeltas(
			baseline.Summary.CategoryScores,
			current.Summary.CategoryScores,
		)
	}

	env.ReportURL = BuildReportURL(apiBaseURL, jobID)

	return env
}

// ComputeCategoryDeltas computes paired domain score deltas for categories
// present in both baseline and current summaries.
func ComputeCategoryDeltas(
	baseline, current []report.CategoryScoreSummary,
) []CategoryScoreDelta {
	if len(baseline) == 0 || len(current) == 0 {
		return nil
	}

	baseByCat := make(map[report.DomainCategory]report.CategoryScoreSummary, len(baseline))
	for _, b := range baseline {
		baseByCat[b.Category] = b
	}

	deltas := make([]CategoryScoreDelta, 0, len(current))
	for _, cur := range current {
		base, exists := baseByCat[cur.Category]
		if !exists {
			continue
		}

		label := strings.TrimSpace(cur.Label)
		if label == "" {
			label = strings.TrimSpace(base.Label)
		}

		if label == "" {
			label = string(cur.Category)
		}

		deltas = append(deltas, CategoryScoreDelta{
			Category:      cur.Category,
			Label:         label,
			BaselineScore: base.Score,
			CurrentScore:  cur.Score,
			Delta:         cur.Score - base.Score,
		})
	}

	if len(deltas) == 0 {
		return nil
	}

	return deltas
}

// BuildReportURL constructs a `<base>/scan/<jobID>/report` URL when both
// baseURL and jobID are non-empty, preserving any path prefix on baseURL.
func BuildReportURL(baseURL, jobID string) string {
	trimmedBase := strings.TrimSpace(baseURL)
	trimmedJob := strings.TrimSpace(jobID)

	if trimmedBase == "" || trimmedJob == "" {
		return ""
	}

	parsedBase, err := url.Parse(trimmedBase)
	if err != nil || parsedBase.Scheme == "" || parsedBase.Host == "" {
		return ""
	}

	joined := *parsedBase
	basePath := strings.TrimRight(parsedBase.Path, "/")
	baseRawPath := strings.TrimRight(parsedBase.EscapedPath(), "/")
	joined.Path = basePath + "/scan/" + trimmedJob + "/report"
	joined.RawPath = ""

	joinedRawPath := baseRawPath + "/scan/" + url.PathEscape(trimmedJob) + "/report"
	if joinedRawPath != joined.EscapedPath() {
		joined.RawPath = joinedRawPath
	}

	joined.RawQuery = ""
	joined.ForceQuery = false
	joined.Fragment = ""

	return joined.String()
}

// IsRegressed reports whether a diff envelope indicates the score dropped or
// new issues appeared.
func IsRegressed(e Envelope) bool {
	return (e.Delta.ScoreDelta != nil && *e.Delta.ScoreDelta < 0) || e.Delta.NewIssues > 0
}

// SeverityChecker abstracts severity gating so callers can wire in their own
// implementation without dragging it into this package.
type SeverityChecker func(issues []report.IssueDetail, minSeverity string) (bool, error)

// EvaluateRegression applies the --fail-on-regression and --fail-on-new flags
// to a diff envelope, returning whether the CLI should exit nonzero.
func EvaluateRegression(
	e Envelope,
	failOnRegression bool,
	failOnNew string,
	hasSeverity SeverityChecker,
) (bool, error) {
	regressed := failOnRegression && IsRegressed(e)

	if failOnNew == "" || len(e.New) == 0 {
		return regressed, nil
	}

	if failOnNew == "any" {
		return true, nil
	}

	if hasSeverity == nil {
		return false, errors.New("fail-on-new severity gate requires a severity checker")
	}

	flagged, err := hasSeverity(e.New, failOnNew)
	if err != nil {
		return false, err
	}

	return regressed || flagged, nil
}

// Render writes the diff envelope to out in the requested format.
func Render(out io.Writer, env Envelope, format Format) error {
	switch format {
	case FormatJSON:
		return writeJSON(out, env)
	case FormatText:
		return writeText(out, env)
	case FormatMarkdown:
		return writeMarkdown(out, env)
	default:
		return errors.New("unsupported output format")
	}
}

func writeJSON(out io.Writer, env Envelope) error {
	encoder := json.NewEncoder(out)
	encoder.SetIndent("", "  ")
	encoder.SetEscapeHTML(false)

	return encoder.Encode(env)
}

func writeText(out io.Writer, env Envelope) error {
	if env.IncompatibleIdentity {
		_, err := fmt.Fprintln(
			out,
			"Baseline identity format is incompatible. Review a fresh scan and save it as the replacement baseline.",
		)

		return err
	}

	if err := writeTextContextWarnings(out, env); err != nil {
		return err
	}

	if err := writeTextSummary(out, env); err != nil {
		return err
	}

	if err := writeSkippedScanners(out, env.SkippedScanners, false); err != nil {
		return err
	}

	if err := writeTextNewIssues(out, env.New); err != nil {
		return err
	}

	return writeTextFixedIssues(out, env.Fixed)
}

func writeTextContextWarnings(out io.Writer, env Envelope) error {
	if len(env.NotComparedPages) > 0 {
		if _, err := fmt.Fprintf(
			out,
			"Not compared: %d pages were omitted, added or have incompatible settings; omitted findings are not fixes.\n\n",
			len(env.NotComparedPages),
		); err != nil {
			return err
		}
	}

	if env.ContextLimited {
		if _, err := fmt.Fprintln(
			out,
			"Legacy report context is limited; execution settings could not be verified.",
		); err != nil {
			return err
		}
	}

	return nil
}

func writeTextSummary(out io.Writer, env Envelope) error {
	if _, err := fmt.Fprintf(out, "Score: %s\n", formatScore(env)); err != nil {
		return err
	}

	if domainLine := formatTextCategoryDeltas(env); domainLine != "" {
		if _, err := fmt.Fprintf(out, "Domain scores: %s\n", domainLine); err != nil {
			return err
		}
	}

	_, err := fmt.Fprintf(
		out,
		"New issues: %d\nFixed issues: %d\nUnchanged: %d\n\n",
		env.Delta.NewIssues,
		env.Delta.FixedIssues,
		env.Delta.UnchangedIssues,
	)

	return err
}

func formatTextCategoryDeltas(env Envelope) string {
	if !canCompareScores(env) || len(env.Delta.CategoryDeltas) == 0 {
		return ""
	}

	parts := make([]string, 0, len(env.Delta.CategoryDeltas))
	for _, cat := range env.Delta.CategoryDeltas {
		parts = append(parts, fmt.Sprintf(
			"%s %d → %d (%s)",
			cat.Label,
			cat.BaselineScore,
			cat.CurrentScore,
			formatSignedInt(cat.Delta),
		))
	}

	return strings.Join(parts, " · ")
}

func writeTextNewIssues(out io.Writer, issues []report.IssueDetail) error {
	if len(issues) == 0 {
		_, err := fmt.Fprintln(out, "No new issues detected.")

		return err
	}

	if _, err := fmt.Fprintln(out, "New Issues (Regressions):"); err != nil {
		return err
	}

	for _, issue := range issues {
		if err := writePlainIssue(out, issue); err != nil {
			return err
		}
	}

	return nil
}

func writeTextFixedIssues(out io.Writer, issues []report.IssueDetail) error {
	if len(issues) == 0 {
		return nil
	}

	if _, err := fmt.Fprintln(out, "\nFixed Issues:"); err != nil {
		return err
	}

	for _, issue := range issues {
		if err := writePlainIssue(out, issue); err != nil {
			return err
		}
	}

	return nil
}

func writeMarkdown(out io.Writer, env Envelope) error {
	if _, err := fmt.Fprintf(out, "%s\n\n## Regression Diff\n\n", markdownDiffMarker); err != nil {
		return err
	}

	if env.IncompatibleIdentity {
		_, err := fmt.Fprintln(
			out,
			"> Baseline identity format is incompatible. Review a fresh scan and save it as the replacement baseline.",
		)

		return err
	}

	if err := writeMarkdownContextWarnings(out, env); err != nil {
		return err
	}

	if err := writeMarkdownSummary(out, env); err != nil {
		return err
	}

	if err := writeSkippedScanners(out, env.SkippedScanners, true); err != nil {
		return err
	}

	if err := writeMarkdownNewIssues(out, env.New); err != nil {
		return err
	}

	if err := writeMarkdownFixedIssues(out, env.Fixed); err != nil {
		return err
	}

	if env.ReportURL != "" {
		if _, err := fmt.Fprintf(out, "\n[View full report (24h)](%s)\n", env.ReportURL); err != nil {
			return err
		}
	}

	return nil
}

func writeMarkdownContextWarnings(out io.Writer, env Envelope) error {
	if len(env.NotComparedPages) > 0 {
		if _, err := fmt.Fprintf(
			out,
			"> Not compared: %d pages were omitted, added or have incompatible settings; omitted findings are not fixes.\n\n",
			len(env.NotComparedPages),
		); err != nil {
			return err
		}
	}

	if env.ContextLimited {
		if _, err := fmt.Fprint(
			out,
			"> Legacy report context is limited; execution settings could not be verified.\n\n",
		); err != nil {
			return err
		}
	}

	return nil
}

func writeMarkdownSummary(out io.Writer, env Envelope) error {
	if _, err := fmt.Fprintf(
		out,
		"- **Score**: %s\n- **New issues**: %d\n- **Fixed issues**: %d\n- **Unchanged**: %d\n\n",
		formatScore(env),
		env.Delta.NewIssues,
		env.Delta.FixedIssues,
		env.Delta.UnchangedIssues,
	); err != nil {
		return err
	}

	if !canCompareScores(env) || len(env.Delta.CategoryDeltas) == 0 {
		return nil
	}

	if _, err := fmt.Fprintln(
		out,
		"| Domain | Baseline | Current | Delta |\n| --- | --- | --- | --- |",
	); err != nil {
		return err
	}

	for _, cat := range env.Delta.CategoryDeltas {
		if _, err := fmt.Fprintf(
			out,
			"| %s | %d | %d | %s |\n",
			escapeMarkdownInline(cat.Label),
			cat.BaselineScore,
			cat.CurrentScore,
			formatSignedInt(cat.Delta),
		); err != nil {
			return err
		}
	}

	_, err := fmt.Fprintln(out)

	return err
}

func writeMarkdownNewIssues(out io.Writer, issues []report.IssueDetail) error {
	if len(issues) == 0 {
		_, err := fmt.Fprintln(out, "No new issues detected.")

		return err
	}

	if _, err := fmt.Fprint(out, "### New Issues (Regressions)\n\n"); err != nil {
		return err
	}

	for _, issue := range issues {
		if err := writeMarkdownIssue(out, issue, true); err != nil {
			return err
		}
	}

	return nil
}

func writeMarkdownFixedIssues(out io.Writer, issues []report.IssueDetail) error {
	if len(issues) == 0 {
		return nil
	}

	if _, err := fmt.Fprint(out, "\n### Fixed Issues\n\n"); err != nil {
		return err
	}

	for _, issue := range issues {
		if err := writeMarkdownIssue(out, issue, false); err != nil {
			return err
		}
	}

	return nil
}

func writeSkippedScanners(out io.Writer, skipped []string, isMarkdown bool) error {
	if len(skipped) == 0 {
		return nil
	}

	line := fmt.Sprintf(
		"Not compared: %s did not finish in one of the reports, so its findings are left out.",
		strings.Join(skipped, ", "),
	)
	if isMarkdown {
		line = "> " + line
	}

	_, err := fmt.Fprintf(out, "%s\n\n", line)

	return err
}

func canCompareScores(env Envelope) bool {
	return len(env.SkippedScanners) == 0 &&
		len(env.NotComparedPages) == 0 &&
		!env.IncompatibleIdentity &&
		env.Delta.ScoreDelta != nil &&
		env.Baseline.Score != nil &&
		env.Current.Score != nil
}

func formatScore(env Envelope) string {
	if !canCompareScores(env) {
		return "N/A"
	}

	return fmt.Sprintf(
		"%d → %d (%s)",
		*env.Baseline.Score,
		*env.Current.Score,
		formatSignedInt(*env.Delta.ScoreDelta),
	)
}

func formatSignedInt(delta int) string {
	if delta > 0 {
		return fmt.Sprintf("+%d", delta)
	}

	return strconv.Itoa(delta)
}

func writeMarkdownIssue(out io.Writer, issue report.IssueDetail, includeFix bool) error {
	if _, err := fmt.Fprintf(
		out,
		"- **[%s] %s** (`%s/%s`) — `%s`\n",
		diffSeverityLabel(issue.Severity),
		escapeMarkdownInline(issue.Title),
		escapeMarkdownCode(issue.Scanner),
		escapeMarkdownCode(issue.RuleId),
		escapeMarkdownCode(issue.PageUrl),
	); err != nil {
		return err
	}

	if selector := firstSelector(issue); selector != "" {
		if _, err := fmt.Fprintf(out, "  - Selector: `%s`\n", escapeMarkdownCode(selector)); err != nil {
			return err
		}
	}

	if includeFix {
		if fix := firstFixGuidance(issue); fix != "" {
			if _, err := fmt.Fprintf(out, "  - Fix: %s\n", escapeMarkdownInline(fix)); err != nil {
				return err
			}
		}
	}

	return nil
}

func writePlainIssue(out io.Writer, issue report.IssueDetail) error {
	if _, err := fmt.Fprintf(
		out,
		"- [%s] %s (%s/%s)\n  %s\n",
		issue.Severity,
		issue.Title,
		issue.Scanner,
		issue.RuleId,
		issue.PageUrl,
	); err != nil {
		return err
	}

	selector := firstSelector(issue)
	if selector == "" {
		return nil
	}

	_, err := fmt.Fprintf(out, "  Selector: %s\n", selector)

	return err
}

func firstSelector(issue report.IssueDetail) string {
	if len(issue.Occurrences) == 0 {
		return ""
	}

	selector := issue.Occurrences[0].Selector
	if selector == nil {
		return ""
	}

	return *selector
}

func firstFixGuidance(issue report.IssueDetail) string {
	raw := ""
	if issue.HowToFix != nil {
		raw = strings.TrimSpace(*issue.HowToFix)
	}

	if raw == "" && issue.Remediation != nil && issue.Remediation.Summary != nil {
		raw = strings.TrimSpace(*issue.Remediation.Summary)
	}

	if raw == "" {
		return ""
	}

	collapsed := strings.Join(strings.Fields(raw), " ")
	runes := []rune(collapsed)

	const maxFixRunes = 160
	if len(runes) > maxFixRunes {
		return string(runes[:maxFixRunes-1]) + "…"
	}

	return collapsed
}

func diffSeverityLabel(sev report.IssueSeverity) string {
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

func escapeMarkdownInline(value string) string {
	return strings.NewReplacer("|", "\\|", "\n", " ", "\r", " ", "<", "&lt;", ">", "&gt;").
		Replace(strings.TrimSpace(value))
}

func escapeMarkdownCode(value string) string {
	return strings.NewReplacer("`", "'", "\n", " ", "\r", " ").Replace(strings.TrimSpace(value))
}
