package aggregate

import (
	"fmt"
	"math"

	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
)

const scannerIDAxe = "axe"

type overviewElementSource struct {
	scannerID string
	element   report.PageOverviewElement
}

type aggregatedPage struct {
	page             report.PageSummary
	overviewScanner  string
	overviewElements []overviewElementSource
	seoTech          *report.PageSEOSnapshot
	seoSitemap       *report.PageSEOSnapshot
	seoFallback      *report.PageSEOSnapshot
}

func filterPageOverviewElements(overview *report.PageOverview, keptIssueIDs map[string]bool) {
	if overview == nil {
		return
	}

	filtered := make([]report.PageOverviewElement, 0, len(overview.Elements))
	for _, elem := range overview.Elements {
		if keptIssueIDs[elem.IssueId] {
			filtered = append(filtered, elem)
		}
	}

	overview.Elements = filtered
}

// recomputePageCounts rebuilds each page's IssueCount, BySeverity, and active
// PageOverview.Elements from the deduplicated issue list. This ensures
// page-level counts and screenshot pins stay consistent with the report-level
// summary after cross-scanner and origin-scope deduplication.
func recomputePageCounts(pages []report.PageSummary, issues []report.IssueDetail) {
	type pageCounts struct {
		issueCount int
		severity   report.SeverityCounts
	}

	byPage := make(map[string]*pageCounts, len(pages))
	for i := range pages {
		byPage[pages[i].Id] = &pageCounts{}
	}

	keptIssueIDs := make(map[string]bool, len(issues))
	for _, issue := range issues {
		if issue.Id != "" {
			keptIssueIDs[issue.Id] = true
		}

		pc, ok := byPage[issue.PageId]
		if !ok {
			continue
		}

		pc.issueCount++
		addSeverity(&pc.severity, issue.Severity)
	}

	for i := range pages {
		if pc, ok := byPage[pages[i].Id]; ok {
			pages[i].IssueCount = pc.issueCount
			if pc.issueCount > 0 {
				pages[i].BySeverity = &pc.severity
			} else {
				pages[i].BySeverity = nil
			}
		}

		filterPageOverviewElements(pages[i].PageOverview, keptIssueIDs)
	}
}

func cloneFloat64Ptr(v *float64) *float64 {
	if v == nil {
		return nil
	}

	copied := *v

	return &copied
}

func cloneCoreWebVitals(in *report.PageCoreWebVitals) *report.PageCoreWebVitals {
	if in == nil {
		return nil
	}

	return &report.PageCoreWebVitals{
		Cls:          cloneFloat64Ptr(in.Cls),
		FcpMs:        cloneFloat64Ptr(in.FcpMs),
		LcpMs:        cloneFloat64Ptr(in.LcpMs),
		SpeedIndexMs: cloneFloat64Ptr(in.SpeedIndexMs),
		TbtMs:        cloneFloat64Ptr(in.TbtMs),
		TtfbMs:       cloneFloat64Ptr(in.TtfbMs),
	}
}

func cloneBoolPtr(v *bool) *bool {
	if v == nil {
		return nil
	}

	copied := *v

	return &copied
}

func cloneIntPtr(v *int) *int {
	if v == nil {
		return nil
	}

	copied := *v

	return &copied
}

func cloneStringPtr(v *string) *string {
	if v == nil {
		return nil
	}

	copied := *v

	return &copied
}

func cloneStringMap(in map[string]string) map[string]string {
	if in == nil {
		return nil
	}

	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}

	return out
}

func cloneStringSlice(in []string) []string {
	if in == nil {
		return nil
	}

	out := make([]string, len(in))
	copy(out, in)

	return out
}

func mergeUniqueStrings(first, second []string) []string {
	if len(first) == 0 && len(second) == 0 {
		return nil
	}

	seen := make(map[string]struct{}, len(first)+len(second))
	merged := make([]string, 0, len(first)+len(second))

	for _, slice := range [][]string{first, second} {
		for _, item := range slice {
			if _, ok := seen[item]; ok {
				continue
			}

			seen[item] = struct{}{}
			merged = append(merged, item)
		}
	}

	return merged
}

func clonePageSEOSnapshot(in *report.PageSEOSnapshot) *report.PageSEOSnapshot {
	if in == nil {
		return nil
	}

	var headings []report.PageSEOHeading
	if in.Headings != nil {
		headings = make([]report.PageSEOHeading, len(in.Headings))
		copy(headings, in.Headings)
	}

	return &report.PageSEOSnapshot{
		BingbotNoindex:      cloneBoolPtr(in.BingbotNoindex),
		Canonical:           cloneStringPtr(in.Canonical),
		CoverageNotes:       cloneStringSlice(in.CoverageNotes),
		Description:         cloneStringPtr(in.Description),
		ExternalLinks:       cloneIntPtr(in.ExternalLinks),
		GooglebotAllowed:    cloneBoolPtr(in.GooglebotAllowed),
		GooglebotNoindex:    cloneBoolPtr(in.GooglebotNoindex),
		Headings:            headings,
		InSitemap:           cloneBoolPtr(in.InSitemap),
		InternalLinks:       cloneIntPtr(in.InternalLinks),
		OgTags:              cloneStringMap(in.OgTags),
		Robots:              cloneStringPtr(in.Robots),
		SitemapGap:          cloneBoolPtr(in.SitemapGap),
		StatusCode:          cloneIntPtr(in.StatusCode),
		StructuredDataTypes: cloneStringSlice(in.StructuredDataTypes),
		Title:               cloneStringPtr(in.Title),
		TwitterTags:         cloneStringMap(in.TwitterTags),
		WordCount:           cloneIntPtr(in.WordCount),
	}
}

func buildMergedSEOSnapshot(agg *aggregatedPage) *report.PageSEOSnapshot {
	base := agg.seoTech
	if base == nil {
		base = agg.seoSitemap
	}

	if base == nil {
		base = agg.seoFallback
	}

	if base == nil {
		return nil
	}

	merged := clonePageSEOSnapshot(base)
	if agg.seoSitemap != nil && base != agg.seoSitemap {
		// Do not keep an approximate fallback gap when the specialist
		// found the URL or could not finish reading the sitemap index.
		merged.InSitemap = cloneBoolPtr(agg.seoSitemap.InSitemap)
		merged.SitemapGap = cloneBoolPtr(agg.seoSitemap.SitemapGap)
		merged.CoverageNotes = mergeUniqueStrings(merged.CoverageNotes, agg.seoSitemap.CoverageNotes)
	} else {
		merged.CoverageNotes = mergeUniqueStrings(merged.CoverageNotes, nil)
	}

	return merged
}

func mergePageSnapshots(agg *aggregatedPage, scannerID string, page report.PageSummary) {
	if page.Seo != nil {
		// The technical scanner owns the page snapshot; the sitemap scanner owns
		// sitemap membership evidence. Other scanners cannot clobber either.
		switch scannerID {
		case "seo":
			agg.seoTech = clonePageSEOSnapshot(page.Seo)
		case "sitemap-seo":
			agg.seoSitemap = clonePageSEOSnapshot(page.Seo)
		default:
			if agg.seoFallback == nil {
				agg.seoFallback = clonePageSEOSnapshot(page.Seo)
			}
		}

		agg.page.Seo = buildMergedSEOSnapshot(agg)
	}

	if page.SecurityHeaders != nil && (agg.page.SecurityHeaders == nil || scannerID == "security-headers") {
		secCopy := *page.SecurityHeaders
		agg.page.SecurityHeaders = &secCopy
	}

	if len(page.LighthouseCategories) > 0 && (len(agg.page.LighthouseCategories) == 0 || scannerID == "lighthouse") {
		agg.page.LighthouseCategories = append([]report.LighthouseCategorySummary{}, page.LighthouseCategories...)
	}

	if page.CoreWebVitals != nil && (agg.page.CoreWebVitals == nil || scannerID == "lighthouse") {
		agg.page.CoreWebVitals = cloneCoreWebVitals(page.CoreWebVitals)
	}
}

func mergePageOverview(agg *aggregatedPage, scannerID string, overview *report.PageOverview) {
	if overview == nil {
		return
	}

	for _, elem := range overview.Elements {
		agg.overviewElements = append(agg.overviewElements, overviewElementSource{
			scannerID: scannerID,
			element:   elem,
		})
	}

	if overview.ScreenshotFilename != "" &&
		(agg.page.PageOverview == nil || (scannerID == scannerIDAxe && agg.overviewScanner != scannerIDAxe)) {
		agg.page.PageOverview = &report.PageOverview{
			ScreenshotFilename: overview.ScreenshotFilename,
			PageWidth:          overview.PageWidth,
			PageHeight:         overview.PageHeight,
			Elements:           []report.PageOverviewElement{},
		}
		agg.overviewScanner = scannerID
	}

	if agg.page.PageOverview != nil {
		agg.page.PageOverview.Elements = buildMergedOverviewElements(
			agg.overviewScanner,
			agg.page.PageOverview.PageWidth,
			agg.page.PageOverview.PageHeight,
			agg.overviewElements,
		)
	}
}

func mergeAggregatedPage(
	pagesByKey map[string]*aggregatedPage,
	scannerID string,
	index int,
	page report.PageSummary,
) {
	key := pageKey(scannerID, index, page)

	agg, ok := pagesByKey[key]
	if !ok {
		agg = &aggregatedPage{page: report.PageSummary{
			Id:         page.Id,
			Url:        page.Url,
			Path:       page.Path,
			IssueCount: 0,
			DurationMs: 0,
		}}
		if agg.page.Id == "" {
			agg.page.Id = derivePageID(page)
		}

		agg.page.StartedAt = page.StartedAt
		agg.page.FinishedAt = page.FinishedAt
		pagesByKey[key] = agg
	}

	agg.page.Url = firstNonEmpty(agg.page.Url, page.Url)
	agg.page.Path = stringPtr(firstNonEmpty(stringValue(agg.page.Path), stringValue(page.Path)))

	agg.page.IssueCount += page.IssueCount
	agg.page.BySeverity = addSeverityCounts(agg.page.BySeverity, page.BySeverity)

	agg.page.DurationMs += page.DurationMs
	agg.page.StartedAt = pickEarlierTime(agg.page.StartedAt, page.StartedAt)
	agg.page.FinishedAt = pickLaterTime(agg.page.FinishedAt, page.FinishedAt)

	mergePageSnapshots(agg, scannerID, page)
	mergePageOverview(agg, scannerID, page.PageOverview)
}

func buildMergedOverviewElements(
	primaryScanner string,
	pageWidth, pageHeight float64,
	sources []overviewElementSource,
) []report.PageOverviewElement {
	merged := make([]report.PageOverviewElement, 0, len(sources))
	seen := make(map[string]bool, len(sources))

	appendFrom := func(matchPrimary bool) {
		for _, src := range sources {
			if (src.scannerID == primaryScanner) != matchPrimary {
				continue
			}

			elem := src.element

			dedupKey := fmt.Sprintf("%s\x00%s\x00%d", elem.IssueId, elem.Selector, elem.NodeIndex)
			if seen[dedupKey] {
				continue
			}

			seen[dedupKey] = true

			if src.scannerID != primaryScanner && pageWidth > 0 && pageHeight > 0 {
				elem.X = math.Max(0, (elem.XPercent/100.0)*pageWidth)
				elem.Y = math.Max(0, (elem.YPercent/100.0)*pageHeight)
				elem.Width = math.Max(0, (elem.WidthPercent/100.0)*pageWidth)
				elem.Height = math.Max(0, (elem.HeightPercent/100.0)*pageHeight)
			}

			merged = append(merged, elem)
		}
	}

	appendFrom(true)
	appendFrom(false)

	return merged
}
