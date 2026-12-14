package render

import (
	"errors"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"

	"github.com/mattboback/stageflow/clients/cli/internal/exitcode"
)

// Defaults for issue selection in rendered reports.
const (
	DefaultMaxIssues      = 200
	DefaultMaxOccurrences = 3
)

type ReportFlags struct {
	GatePolicy     string
	MaxIssues      int
	MaxOccurrences int
	RawSeverities  string
	RawCategories  string
	Scanners       []string
	Page           string
	FailSeverity   string
	SummaryOnly    bool
	NoColor        bool

	maxIssuesFlag *pflag.Flag
}

func isMachineReadableFormat(format Format) bool {
	return format == FormatJSON || format == FormatSARIF
}

func (o ReportFlags) effectiveMaxIssues(format Format) int {
	if o.maxIssuesFlag != nil && !o.maxIssuesFlag.Changed && isMachineReadableFormat(format) {
		return 0
	}

	return o.MaxIssues
}

func (o ReportFlags) RenderOptions(format Format) Options {
	return Options{
		Format:         format,
		GatePolicy:     o.GatePolicy,
		MaxIssues:      o.effectiveMaxIssues(format),
		MaxOccurrences: o.MaxOccurrences,
		Severities:     splitCSV(o.RawSeverities),
		Categories:     splitCSV(o.RawCategories),
		Scanners:       o.Scanners,
		Page:           o.Page,
		FailSeverity:   o.FailSeverity,
		SummaryOnly:    o.SummaryOnly,
		NoColor:        o.NoColor,
	}
}

func BindReportFlags(cmd *cobra.Command, opts *ReportFlags, hideAdvanced bool) {
	cmd.Flags().StringVar(&opts.GatePolicy, "gate-policy", "raw", "Finding policy for gates: raw or actionable")
	cmd.Flags().
		IntVar(&opts.MaxIssues, "max-issues", DefaultMaxIssues, "Max issues to include in output (0 = unlimited)")
	opts.maxIssuesFlag = cmd.Flags().Lookup("max-issues")
	cmd.Flags().IntVar(
		&opts.MaxOccurrences,
		"max-occurrences",
		DefaultMaxOccurrences,
		"Max occurrences per issue to display (0 = unlimited)",
	)
	cmd.Flags().StringVar(
		&opts.RawSeverities,
		"severity",
		"",
		"Filter displayed findings by severity (comma-separated: critical,serious,moderate,minor,info)",
	)
	cmd.Flags().StringVar(
		&opts.RawCategories,
		"category",
		"",
		"Filter displayed findings by category (comma-separated: accessibility,seo,security,links,best-practices,performance)",
	)

	if cmd.Flags().Lookup("scanner") == nil {
		cmd.Flags().StringSliceVar(
			&opts.Scanners,
			"scanner",
			nil,
			"Filter displayed findings by scanner (repeatable or comma-separated)",
		)
	}

	cmd.Flags().StringVar(
		&opts.Page,
		"page",
		"",
		"Filter displayed findings by page URL or path",
	)
	cmd.Flags().StringVar(
		&opts.FailSeverity,
		"fail-on",
		"",
		"Exit 1 if any displayed issue is at or above this severity (critical,serious,moderate,minor,info)",
	)
	cmd.Flags().BoolVar(&opts.SummaryOnly, "summary-only", false, "Only show summary, skip detailed findings")
	cmd.Flags().BoolVar(&opts.NoColor, "no-color", false, "Disable ANSI color output")

	if !hideAdvanced {
		return
	}

	cobra.CheckErr(cmd.Flags().MarkHidden("max-occurrences"))
}

func WrapError(err error) error {
	if err == nil {
		return nil
	}

	var ece exitcode.Error
	if errors.As(err, &ece) && ece.Code == 1 {
		return ece
	}

	return exitcode.Error{Code: 2, Err: err}
}
