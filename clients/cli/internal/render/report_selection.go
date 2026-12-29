package render

import (
	"slices"
	"strings"

	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
)

const issueSortOrder = "severity_desc, scanner_asc, rule_id_asc, page_url_asc, id_asc"

func validatedFilteredIssues(
	doc report.UnifiedReportV2,
	opts Options,
) (selected, filtered []report.IssueDetail, filters IssueFilters, err error) {
	if opts.FailSeverity != "" {
		if _, err = normalizeSeverities([]string{opts.FailSeverity}); err != nil {
			return nil, nil, IssueFilters{}, err
		}
	}

	filtered, baseFilters, err := filterReportIssues(doc, FilterOptions{
		MaxIssues:  opts.MaxIssues,
		Severities: opts.Severities,
		Categories: opts.Categories,
		Scanners:   opts.Scanners,
		Page:       opts.Page,
	})
	if err != nil {
		return nil, nil, IssueFilters{}, err
	}

	selected, filters = selectIssues(filtered, opts.MaxIssues)
	filters.Severities = baseFilters.Severities
	filters.Categories = baseFilters.Categories
	filters.Scanners = baseFilters.Scanners
	filters.Page = baseFilters.Page

	return selected, filtered, filters, nil
}

func ShouldFailForSeverity(issues []report.IssueDetail, threshold string) (bool, error) {
	if threshold == "" {
		return false, nil
	}

	return HasIssuesAtOrAbove(issues, threshold)
}

func selectIssues(issues []report.IssueDetail, maxIssues int) ([]report.IssueDetail, IssueFilters) {
	total := len(issues)
	if total == 0 {
		return []report.IssueDetail{}, IssueFilters{
			MaxIssues: maxIssues,
			Sort:      issueSortOrder,
		}
	}

	sorted := append([]report.IssueDetail(nil), issues...)
	slices.SortFunc(sorted, func(a, b report.IssueDetail) int {
		if as, bs := severityRank(a.Severity), severityRank(b.Severity); as != bs {
			return bs - as
		}

		if c := strings.Compare(a.Scanner, b.Scanner); c != 0 {
			return c
		}

		if c := strings.Compare(a.RuleId, b.RuleId); c != 0 {
			return c
		}

		if c := strings.Compare(a.PageUrl, b.PageUrl); c != 0 {
			return c
		}

		return strings.Compare(a.Id, b.Id)
	})

	limit := maxIssues
	if limit <= 0 || limit > total {
		limit = total
	}

	selected := sorted[:limit]

	return selected, IssueFilters{
		MaxIssues:      maxIssues,
		IssuesReturned: len(selected),
		IssuesTotal:    total,
		Truncated:      len(selected) != total,
		Sort:           issueSortOrder,
	}
}
