package aggregate

import (
	"context"
	"net/url"
	"sort"
	"strings"
	"time"

	report "github.com/mattboback/stageflow/libs/contracts/report/generated/go"
	"github.com/mattboback/stageflow/libs/go/diff"
	"github.com/mattboback/stageflow/libs/go/models"
	"github.com/mattboback/stageflow/libs/go/scannercatalog"
)

type reportAggregation struct {
	aggregator *Aggregator
	job        *models.Job

	scannerStats         map[string]*report.ScannerSummary
	pagesByKey           map[string]*aggregatedPage
	byScanner            map[string]int
	totalSeverity        report.SeverityCounts
	lighthouseCategories []report.LighthouseCategorySummary
	errors               []report.ReportError
	artifactsByID        map[string]report.ReportArtifact
	issues               []report.IssueDetail
	manualChecks         map[string]*report.ManualCheck
	hadSuccess           bool
	baseURL              string
	scannedAt            *time.Time
	completedAt          *time.Time
	scanContext          *report.ScanContext
}

func newReportAggregation(aggregator *Aggregator, job *models.Job) *reportAggregation {
	return &reportAggregation{
		aggregator:    aggregator,
		job:           job,
		scannerStats:  make(map[string]*report.ScannerSummary),
		pagesByKey:    make(map[string]*aggregatedPage),
		byScanner:     make(map[string]int),
		artifactsByID: make(map[string]report.ReportArtifact),
		issues:        make([]report.IssueDetail, 0),
		manualChecks:  make(map[string]*report.ManualCheck),
	}
}

func (a *reportAggregation) initExpectedScanners() {
	for _, expected := range a.job.ExpectedScanners {
		a.scannerStat(expected)
	}
}

func (a *reportAggregation) finalizeExpectedScanners() {
	for _, expected := range a.job.ExpectedScanners {
		stat := a.scannerStat(expected)
		if stat.Status == "" {
			stat.Status = report.ScannerStatusSkipped
		}
	}
}

func (a *reportAggregation) scannerStat(id string) *report.ScannerSummary {
	if id == "" {
		id = "unknown"
	}

	if stat, ok := a.scannerStats[id]; ok {
		return stat
	}

	stat := &report.ScannerSummary{Id: id}
	if scanner, ok := scannercatalog.Lookup(id); ok {
		stat.Name = stringPtr(scanner.Name)
	}

	a.scannerStats[id] = stat

	return stat
}

func (a *reportAggregation) aggregateScanner(ctx context.Context, scannerID string, result *models.ScannerResult) {
	stat := a.scannerStat(scannerID)

	if result == nil {
		a.recordScannerFailure(scannerID, stat, "missing_result", "missing scanner result", false)

		return
	}

	if !result.Success {
		a.recordScannerFailure(scannerID, stat, string(report.ScannerStatusFailed), result.Error, false)

		return
	}

	if result.ResultsPath == "" {
		a.recordScannerFailure(scannerID, stat, "missing_results_path", "missing results path", false)

		return
	}

	doc, err := a.aggregator.readScanResults(ctx, result.ResultsPath)
	if err != nil {
		a.recordScannerFailure(scannerID, stat, "download_failed", err.Error(), true)

		return
	}

	stat.Status = report.ScannerStatusSuccess
	stat.ResultsPath = stringPtr(result.ResultsPath)
	a.hadSuccess = true

	a.absorbMeta(doc.Meta)
	a.absorbScanContext(doc.Meta.ScanContext)
	a.absorbScannerMetadata(scannerID, stat, doc)

	if a.job.ScannerStates[scannerID] == "partial" {
		stat.Status = report.ScannerStatusPartial
		stat.Error = stringPtr(result.Error)
	}

	a.absorbLighthouseCategories(doc.Summary.LighthouseCategories)

	scannerSeverity := report.SeverityCounts{}
	scannerIssues := a.absorbIssues(scannerID, doc.Issues, &scannerSeverity)
	a.absorbPages(scannerID, doc.Pages)

	stat.IssueCount = intPtr(scannerIssues)
	stat.Severity = &scannerSeverity
	a.byScanner[scannerID] = scannerIssues
	addSeverityTotals(&a.totalSeverity, scannerSeverity)

	a.absorbArtifacts(doc.Artifacts)
	a.absorbErrors(scannerID, doc.Errors)
}

func (a *reportAggregation) recordScannerFailure(
	scannerID string,
	stat *report.ScannerSummary,
	code, message string,
	retryable bool,
) {
	stat.Status = report.ScannerStatusFailed
	stat.Error = stringPtr(message)
	a.errors = append(a.errors, report.ReportError{
		Scope:     report.ErrorScopeScanner,
		ScannerId: stringPtr(scannerID),
		Code:      code,
		Message:   message,
		Retryable: retryable,
	})
}

func (a *reportAggregation) absorbMeta(meta report.ReportMeta) {
	if a.baseURL == "" && meta.BaseUrl != nil {
		a.baseURL = *meta.BaseUrl
	}

	a.scannedAt = pickEarlierTime(a.scannedAt, meta.ScannedAt)
	a.completedAt = pickLaterTime(a.completedAt, meta.CompletedAt)
}

func (a *reportAggregation) absorbScannerMetadata(
	scannerID string,
	stat *report.ScannerSummary,
	doc *report.UnifiedReportV2,
) {
	if len(doc.Scanners) == 0 {
		return
	}

	for _, s := range doc.Scanners {
		if s.Id != scannerID {
			continue
		}

		stat.ToolVersion = s.ToolVersion
		stat.Pages = s.Pages
		stat.StartedAt = s.StartedAt
		stat.CompletedAt = s.CompletedAt
		stat.DurationMs = s.DurationMs

		if s.Status != "" {
			stat.Status = s.Status
		}

		return
	}
}

func (a *reportAggregation) absorbLighthouseCategories(categories []report.LighthouseCategorySummary) {
	if len(a.lighthouseCategories) > 0 {
		return
	}

	if len(categories) == 0 {
		return
	}

	a.lighthouseCategories = append([]report.LighthouseCategorySummary{}, categories...)
}

func (a *reportAggregation) absorbIssues(
	scannerID string,
	issues []report.IssueDetail,
	severity *report.SeverityCounts,
) int {
	scannerIssues := 0

	for _, issue := range issues {
		if issue.Scanner == "" {
			issue.Scanner = scannerID
		}

		if isManualCheck(issue) {
			a.absorbManualCheck(issue)
			continue
		}

		a.issues = append(a.issues, issue)
		addSeverity(severity, issue.Severity)

		scannerIssues++
	}

	return scannerIssues
}

// manualCheckDescriptionPrefix is how the Lighthouse scanner labels a manual
// audit; the checklist already says so, so the prefix is dropped.
const manualCheckDescriptionPrefix = "Manual verification required: "

// isManualCheck reports whether a scanner issue is a Lighthouse manual audit: a
// fixed checklist item emitted for every page of every site, not a finding.
func isManualCheck(issue report.IssueDetail) bool {
	manual, ok := issue.ScannerData["lighthouseManual"].(bool)

	return ok && manual
}

// absorbManualCheck lists a manual audit once per rule instead of once per
// page, keeping it out of issue totals, severity counts, and baselines.
func (a *reportAggregation) absorbManualCheck(issue report.IssueDetail) {
	key := issue.Scanner + "|" + issue.RuleId
	if existing, ok := a.manualChecks[key]; ok {
		existing.PageCount++
		if issue.PageId != "" {
			existing.PageIds = append(existing.PageIds, issue.PageId)
		}

		return
	}

	check := &report.ManualCheck{
		Scanner:   issue.Scanner,
		RuleId:    issue.RuleId,
		Title:     issue.Title,
		HelpUrl:   issue.HelpUrl,
		PageCount: 1,
		PageIds:   []string{issue.PageId},
	}

	if description := strings.TrimPrefix(issue.Description, manualCheckDescriptionPrefix); description != "" {
		check.Description = stringPtr(description)
	}

	a.manualChecks[key] = check
}

func (a *reportAggregation) sortedManualChecks() []report.ManualCheck {
	checks := make([]report.ManualCheck, 0, len(a.manualChecks))
	for _, check := range a.manualChecks {
		sort.Strings(check.PageIds)
		checks = append(checks, *check)
	}

	sort.Slice(checks, func(i, j int) bool {
		if checks[i].Scanner != checks[j].Scanner {
			return checks[i].Scanner < checks[j].Scanner
		}

		return checks[i].RuleId < checks[j].RuleId
	})

	return checks
}

func (a *reportAggregation) absorbPages(scannerID string, pages []report.PageSummary) {
	for idx, page := range pages {
		mergeAggregatedPage(a.pagesByKey, scannerID, idx, page)
	}
}

func (a *reportAggregation) absorbArtifacts(artifacts []report.ReportArtifact) {
	for _, artifact := range artifacts {
		if artifact.Id == "" {
			continue
		}

		if _, exists := a.artifactsByID[artifact.Id]; exists {
			continue
		}

		a.artifactsByID[artifact.Id] = artifact
	}
}

func (a *reportAggregation) absorbErrors(scannerID string, errors []report.ReportError) {
	for _, reportError := range errors {
		if reportError.ScannerId == nil || *reportError.ScannerId == "" {
			reportError.ScannerId = stringPtr(scannerID)
		}

		a.errors = append(a.errors, reportError)
	}
}

func (a *reportAggregation) populateSummaryScores(
	summary *report.ReportSummary,
	scanners []report.ScannerSummary,
	deduplicatedIssues []report.IssueDetail,
	domainPasses map[report.DomainCategory]int,
	pageCount, originCount int,
) {
	// A score from a partial run would describe only the scanners that
	// finished, so a crashed accessibility scanner would raise it. Leave it
	// out and let the scanner list say what is missing.
	if a.job.Config.Verification != nil || len(scanners) == 0 || len(diff.IncompleteScanners(scanners)) > 0 {
		return
	}

	scoredIssues := make([]report.IssueDetail, 0, len(deduplicatedIssues))
	for _, issue := range deduplicatedIssues {
		if !needsHumanReview(issue) {
			scoredIssues = append(scoredIssues, issue)
		}
	}

	score, grade := calculateIssuesScore(scoredIssues, pageCount, originCount)
	summary.Score = intPtr(score)
	summary.ScoreGrade = stringPtr(grade)
	summary.CategoryScores = buildCategoryScores(
		scanners,
		deduplicatedIssues,
		domainPasses,
		pageCount,
		originCount,
		false,
	)
}

func (a *reportAggregation) resolveReportScanContext() *report.ScanContext {
	if a.scanContext != nil || a.job.Config.Verification == nil {
		return a.scanContext
	}

	identityScope := report.ScanContextIdentityScopePath
	if a.job.Config.IdentityScope == "origin" {
		identityScope = report.ScanContextIdentityScopeOrigin
	}

	// A scanner may fail before reading provenance. Keep this run explicitly
	// targeted without inventing successful coverage or execution fingerprints.
	return &report.ScanContext{
		ExpectedPages:             []string{a.job.Config.Verification.PageID},
		Purpose:                   report.ScanContextPurposeVerification,
		IdentityScope:             identityScope,
		InputType:                 report.ScanContextInputType(a.job.InputType),
		Authenticated:             len(a.job.Config.Auth) > 0,
		ScannerConfigFingerprints: map[string]string{},
	}
}

func populateAssessmentScores(
	assessment *report.ReportAssessment,
	summary report.ReportSummary,
	scanners []report.ScannerSummary,
	deduplicatedIssues []report.IssueDetail,
	domainPasses map[report.DomainCategory]int,
	pageCount, originCount int,
) {
	if assessment == nil || summary.Score == nil || len(scanners) == 0 {
		return
	}

	actionableIssues := make([]report.IssueDetail, 0, len(deduplicatedIssues))
	for _, issue := range deduplicatedIssues {
		if assessment.DispositionByIssue[issue.Id] == report.FindingDispositionActionable {
			actionableIssues = append(actionableIssues, issue)
		}
	}

	score, grade := calculateIssuesScore(actionableIssues, pageCount, originCount)
	assessment.Score = intPtr(score)
	assessment.ScoreGrade = stringPtr(grade)
	assessment.CategoryScores = buildCategoryScores(
		scanners,
		actionableIssues,
		domainPasses,
		pageCount,
		originCount,
		true,
	)
}

func (a *reportAggregation) buildReport() report.UnifiedReportV2 {
	pages := a.sortedPages()

	// Deduplicate issues that are flagged by multiple scanners.
	deduplicatedIssues := a.coverageFilteredIssues(pages)

	// Recalculate severity counts after deduplication.
	dedupedSeverity := report.SeverityCounts{}
	for _, issue := range deduplicatedIssues {
		addSeverity(&dedupedSeverity, issue.Severity)
	}

	totalIssues := len(deduplicatedIssues)

	// Recompute byScanner from deduplicated issues so it sums to totalIssues.
	dedupedByScanner := make(map[string]int, len(a.byScanner))
	for _, issue := range deduplicatedIssues {
		dedupedByScanner[issue.Scanner]++
	}

	a.recomputeScannerCounts(deduplicatedIssues, dedupedByScanner)

	// Recompute page-level counts from deduplicated issues so they stay
	// consistent with the summary totals.
	recomputePageCounts(pages, deduplicatedIssues)

	pagesWithIssues := 0

	for _, page := range pages {
		if page.IssueCount > 0 {
			pagesWithIssues++
		}
	}

	scanners := flattenScannerStats(a.scannerStats)
	passedRulesCount, domainPasses := countRulePasses(scanners)
	originCount := distinctOriginsCount(pages, deduplicatedIssues)

	summary := report.ReportSummary{
		TotalIssues:          totalIssues,
		BySeverity:           dedupedSeverity,
		ByScanner:            dedupedByScanner,
		PagesScanned:         len(pages),
		PagesWithIssues:      pagesWithIssues,
		LighthouseCategories: a.lighthouseCategories,
		PassedRulesCount:     intPtr(passedRulesCount),
	}

	a.populateSummaryScores(&summary, scanners, deduplicatedIssues, domainPasses, len(pages), originCount)

	var duration *float64
	if a.scannedAt != nil && a.completedAt != nil {
		duration = floatPtr(durationMs(a.scannedAt, a.completedAt))
	}

	scanContext := a.resolveReportScanContext()
	assessment := buildAssessment(a.job.Config.Profile, deduplicatedIssues, summary, len(pages))
	populateAssessmentScores(assessment, summary, scanners, deduplicatedIssues, domainPasses, len(pages), originCount)

	return report.UnifiedReportV2{
		Version: reportVersion,
		Meta: report.ReportMeta{
			JobId:         a.job.ID,
			Profile:       profilePointer(a.job.Config.Profile),
			PolicyVersion: stringPtr("indexing-v1"),
			ScanContext:   scanContext,
			BaseUrl:       stringPtr(a.baseURL),
			ScannedAt:     a.scannedAt,
			CompletedAt:   a.completedAt,
			DurationMs:    duration,
		},
		Summary:      summary,
		Scanners:     scanners,
		Pages:        pages,
		Issues:       deduplicatedIssues,
		Artifacts:    flattenArtifacts(a.artifactsByID),
		Errors:       a.errors,
		ManualChecks: a.sortedManualChecks(),
		Assessment:   assessment,
	}
}

func (a *reportAggregation) sortedPages() []report.PageSummary {
	pages := make([]report.PageSummary, 0, len(a.pagesByKey))
	for _, agg := range a.pagesByKey {
		page := agg.page
		if stringValue(page.Path) == "" {
			page.Path = stringPtr(derivePath(page.Url))
		}

		pages = append(pages, page)
	}

	sort.Slice(pages, func(i, j int) bool {
		if pages[i].Url != pages[j].Url {
			return pages[i].Url < pages[j].Url
		}

		return pages[i].Id < pages[j].Id
	})

	return pages
}

func (a *reportAggregation) recomputeScannerCounts(issues []report.IssueDetail, counts map[string]int) {
	severities := make(map[string]report.SeverityCounts)
	for _, issue := range issues {
		severity := severities[issue.Scanner]
		addSeverity(&severity, issue.Severity)
		severities[issue.Scanner] = severity
	}

	for scannerID, stat := range a.scannerStats {
		if stat.Status != report.ScannerStatusSuccess && stat.Status != report.ScannerStatusPartial {
			continue
		}

		severity := severities[scannerID]
		stat.IssueCount = intPtr(counts[scannerID])
		stat.Severity = &severity
	}
}

func scannerSucceeded(stats map[string]*report.ScannerSummary, scannerID string) bool {
	return stats[scannerID] != nil && stats[scannerID].Status == report.ScannerStatusSuccess
}

func scannerHasSuccessfulPages(stats map[string]*report.ScannerSummary, scannerID string) bool {
	stat := stats[scannerID]
	if stat == nil {
		return false
	}

	if stat.Status == report.ScannerStatusSuccess {
		return true
	}

	if stat.Status != report.ScannerStatusPartial {
		return false
	}

	for _, p := range stat.Pages {
		if p.Status == report.ScannerPageCoverageStatusSuccess {
			return true
		}
	}

	return false
}

func scannerCoveredPage(stats map[string]*report.ScannerSummary, scannerID, pageID string) bool {
	stat := stats[scannerID]
	if stat == nil || (stat.Status != report.ScannerStatusSuccess && stat.Status != report.ScannerStatusPartial) {
		return false
	}

	if len(stat.Pages) > 0 && pageID != "" {
		for _, p := range stat.Pages {
			if p.PageId == pageID {
				return p.Status == report.ScannerPageCoverageStatusSuccess
			}
		}

		if stat.Status != report.ScannerStatusSuccess {
			return false
		}
	}

	return stat.Status == report.ScannerStatusSuccess
}

type specialistCoverage struct {
	stats                    map[string]*report.ScannerSummary
	axeUnrestricted          bool
	seoUnrestricted          bool
	schemaSEOUnrestricted    bool
	sitemapSEOUnrestricted   bool
	marketingSEOUnrestricted bool
	contentSEOUnrestricted   bool
}

func (a *reportAggregation) resolveSpecialistCoverage() specialistCoverage {
	return specialistCoverage{
		stats: a.scannerStats,
		axeUnrestricted: scannerSucceeded(a.scannerStats, "axe") &&
			unrestrictedAxeConfiguration(a.job.Config.ScannerConfigs["axe"]),
		seoUnrestricted: scannerSucceeded(a.scannerStats, "seo") &&
			unrestrictedScannerOptions("seo", a.job.Config.ScannerConfigs["seo"], a.scanContext),
		schemaSEOUnrestricted: scannerSucceeded(a.scannerStats, "schema-seo") &&
			unrestrictedScannerOptions("schema-seo", a.job.Config.ScannerConfigs["schema-seo"], a.scanContext),
		sitemapSEOUnrestricted: scannerSucceeded(a.scannerStats, "sitemap-seo") &&
			unrestrictedScannerOptions("sitemap-seo", a.job.Config.ScannerConfigs["sitemap-seo"], a.scanContext),
		marketingSEOUnrestricted: scannerHasSuccessfulPages(a.scannerStats, "marketing-seo") &&
			unrestrictedScannerOptions("marketing-seo", a.job.Config.ScannerConfigs["marketing-seo"], a.scanContext),
		contentSEOUnrestricted: scannerHasSuccessfulPages(a.scannerStats, "content-seo") &&
			unrestrictedScannerOptions("content-seo", a.job.Config.ScannerConfigs["content-seo"], a.scanContext),
	}
}

func (c specialistCoverage) suppresses(issue report.IssueDetail) bool {
	if c.axeUnrestricted && axeReplacesIssue(issue) {
		return true
	}

	if c.seoUnrestricted && seoReplacesIssue(issue) {
		return true
	}

	if c.schemaSEOUnrestricted && schemaSEOReplacesIssue(issue) {
		return true
	}

	if c.sitemapSEOUnrestricted && sitemapSEOReplacesIssue(issue) {
		return true
	}

	if c.marketingSEOUnrestricted &&
		scannerCoveredPage(c.stats, "marketing-seo", issue.PageId) &&
		marketingSEOReplacesIssue(issue) {
		return true
	}

	return c.contentSEOUnrestricted &&
		scannerCoveredPage(c.stats, "content-seo", issue.PageId) &&
		contentSEOReplacesIssue(issue)
}

// coverageFilteredIssues assigns proven overlapping concerns to a successful
// specialist with unrestricted coverage, collapses duplicate per-page
// auth-wall detections across scanners, and deduplicates origin-scoped server
// findings once per origin.
func (a *reportAggregation) coverageFilteredIssues(pages []report.PageSummary) []report.IssueDetail {
	specialists := a.resolveSpecialistCoverage()
	origins, robotsPage := robotsRepresentatives(pages, a.issues)
	seenRobots := make(map[string]bool)

	issues := make([]report.IssueDetail, 0, len(a.issues))
	for _, issue := range a.issues {
		if specialists.suppresses(issue) {
			continue
		}

		if issue.Scanner == "lighthouse" && issue.RuleId == "robots-txt" {
			if origin := origins[issue.PageId]; origin != "" {
				if issue.PageId != robotsPage[origin] || seenRobots[origin] {
					continue
				}

				seenRobots[origin] = true
			}
		}

		issues = append(issues, issue)
	}

	issues = deduplicateAuthWallIssues(issues)

	return deduplicateOriginScopedIssues(pages, issues)
}

type authWallIssueGroup struct {
	representative report.IssueDetail
	scanners       map[string]bool
	count          int
	emitted        bool
}

func issueSeverityRank(severity report.IssueSeverity) int {
	switch severity {
	case report.IssueSeverityCritical:
		return 4
	case report.IssueSeveritySerious:
		return 3
	case report.IssueSeverityModerate:
		return 2
	case report.IssueSeverityMinor:
		return 1
	case report.IssueSeverityInfo:
		return 0
	default:
		return 0
	}
}

func withDetectedByScanners(rep report.IssueDetail, scanners map[string]bool) report.IssueDetail {
	detected := make([]string, 0, len(scanners))
	for scanner := range scanners {
		detected = append(detected, scanner)
	}

	sort.Strings(detected)

	cloned := make(map[string]any, len(rep.ScannerData)+1)
	for k, v := range rep.ScannerData {
		cloned[k] = v
	}

	cloned["detected_by_scanners"] = detected
	rep.ScannerData = cloned

	return rep
}

func collectAuthWallIssueGroups(issues []report.IssueDetail) (map[string]*authWallIssueGroup, []string) {
	groups := make(map[string]*authWallIssueGroup)
	keysByIndex := make([]string, len(issues))

	for i, issue := range issues {
		if issue.RuleId != "auth-wall-detected" {
			continue
		}

		key := firstNonEmpty(issue.PageId, normalizeURL(issue.PageUrl))
		if key == "" {
			continue
		}

		keysByIndex[i] = key

		grp, exists := groups[key]
		if !exists {
			grp = &authWallIssueGroup{
				representative: issue,
				scanners:       make(map[string]bool),
				count:          1,
			}
			if issue.Scanner != "" {
				grp.scanners[issue.Scanner] = true
			}

			groups[key] = grp

			continue
		}

		grp.count++
		if issue.Scanner != "" {
			grp.scanners[issue.Scanner] = true
		}

		candRank := issueSeverityRank(issue.Severity)
		repRank := issueSeverityRank(grp.representative.Severity)

		if candRank > repRank || (candRank == repRank && issue.Scanner < grp.representative.Scanner) {
			grp.representative = issue
		}
	}

	return groups, keysByIndex
}

func deduplicateAuthWallIssues(issues []report.IssueDetail) []report.IssueDetail {
	if len(issues) <= 1 {
		return issues
	}

	groups, keysByIndex := collectAuthWallIssueGroups(issues)
	if len(groups) == 0 {
		return issues
	}

	deduped := make([]report.IssueDetail, 0, len(issues))
	for i, issue := range issues {
		key := keysByIndex[i]
		if key == "" {
			deduped = append(deduped, issue)
			continue
		}

		grp := groups[key]
		if grp.emitted {
			continue
		}

		grp.emitted = true
		if grp.count <= 1 {
			deduped = append(deduped, grp.representative)
			continue
		}

		deduped = append(deduped, withDetectedByScanners(grp.representative, grp.scanners))
	}

	return deduped
}

type originIssueGroup struct {
	representative report.IssueDetail
	repURL         string
	affectedPages  map[string]bool
	emitted        bool
}

func withAffectedPageCount(rep report.IssueDetail, count int) report.IssueDetail {
	if count <= 1 {
		return rep
	}

	cloned := make(map[string]any, len(rep.ScannerData)+1)
	for k, v := range rep.ScannerData {
		cloned[k] = v
	}

	cloned["affectedPageCount"] = count
	rep.ScannerData = cloned

	return rep
}

func collectOriginIssueGroups(
	pages []report.PageSummary,
	issues []report.IssueDetail,
) (map[string]*originIssueGroup, []string) {
	pageURLs := make(map[string]string, len(pages))
	for _, page := range pages {
		pageURLs[page.Id] = page.Url
	}

	groups := make(map[string]*originIssueGroup)
	keysByIndex := make([]string, len(issues))

	for i, issue := range issues {
		if issue.Scope == nil || *issue.Scope != report.IssueScopeOrigin {
			continue
		}

		effectiveURL := firstNonEmpty(issue.PageUrl, pageURLs[issue.PageId])

		origin := pageOrigin(effectiveURL)
		if origin == "" {
			continue
		}

		key := issue.Scanner + "\x00" + issue.RuleId + "\x00" + origin
		keysByIndex[i] = key
		pageIdentity := firstNonEmpty(issue.PageId, effectiveURL)

		grp, exists := groups[key]
		if !exists {
			groups[key] = &originIssueGroup{
				representative: issue,
				repURL:         effectiveURL,
				affectedPages:  map[string]bool{pageIdentity: true},
			}

			continue
		}

		grp.affectedPages[pageIdentity] = true
		if effectiveURL < grp.repURL || (effectiveURL == grp.repURL && issue.PageId < grp.representative.PageId) {
			grp.representative = issue
			grp.repURL = effectiveURL
		}
	}

	return groups, keysByIndex
}

func deduplicateOriginScopedIssues(
	pages []report.PageSummary,
	issues []report.IssueDetail,
) []report.IssueDetail {
	if len(issues) == 0 {
		return issues
	}

	groups, keysByIndex := collectOriginIssueGroups(pages, issues)
	if len(groups) == 0 {
		return issues
	}

	deduped := make([]report.IssueDetail, 0, len(issues))
	for i, issue := range issues {
		key := keysByIndex[i]
		if key == "" {
			deduped = append(deduped, issue)
			continue
		}

		grp := groups[key]
		if grp.emitted {
			continue
		}

		grp.emitted = true
		deduped = append(deduped, withAffectedPageCount(grp.representative, len(grp.affectedPages)))
	}

	return deduped
}

// unrestrictedAxeConfiguration allows only options known to preserve rule
// coverage. Unknown options remain compatible at intake, but cannot justify
// suppressing another scanner's findings.
func unrestrictedAxeConfiguration(options map[string]any) bool {
	for key, value := range options {
		switch key {
		case "dynamicContentWaitMs":
			continue
		case "disabledRules", "runOnlyTags":
			if !isEmptyFilterSlice(value) {
				return false
			}
		default:
			return false
		}
	}

	return true
}

func unrestrictedScannerOptions(
	scannerID string,
	options map[string]any,
	scanContext *report.ScanContext,
) bool {
	if !unrestrictedSEOOptionsMap(options) {
		return false
	}

	if scanContext != nil && !unrestrictedSEOOptionsMap(scanContext.ScannerConfigurations[scannerID]) {
		return false
	}

	return true
}

func unrestrictedSEOOptionsMap(options map[string]any) bool {
	for key, value := range options {
		switch key {
		case "disabledRules":
			if !isEmptyFilterSlice(value) {
				return false
			}
		default:
			return false
		}
	}

	return true
}

func isEmptyFilterSlice(value any) bool {
	switch filter := value.(type) {
	case []any: // JSON decoded by intake or PostgreSQL.
		return filter != nil && len(filter) == 0
	case []string: // Options constructed directly by Go callers.
		return filter != nil && len(filter) == 0
	default:
		return false
	}
}

func axeReplacesIssue(issue report.IssueDetail) bool {
	switch issue.Scanner {
	case "lighthouse":
		return stringValue(issue.Category) == "accessibility" || axeReplacedLighthouseRules[issue.RuleId]
	case "seo":
		switch strings.TrimPrefix(issue.RuleId, "seo-") {
		case "missing-title", "missing-language", "images-missing-alt", "heading-hierarchy", "empty-headings":
			return true
		}
	case "link-checker":
		return strings.TrimPrefix(issue.RuleId, "link-checker-") == "no-text-links"
	}

	return false
}

func seoReplacesIssue(issue report.IssueDetail) bool {
	return issue.Scanner == "lighthouse" && lighthouseSEOAuditsReplacedBySEO[issue.RuleId]
}

func schemaSEOReplacesIssue(issue report.IssueDetail) bool {
	if issue.Scanner != "seo" {
		return false
	}

	switch strings.TrimPrefix(issue.RuleId, "seo-") {
	case "invalid-structured-data", "malformed-schema-org":
		return true
	default:
		return false
	}
}

func sitemapSEOReplacesIssue(issue report.IssueDetail) bool {
	if issue.Scanner != "seo" {
		return false
	}

	switch strings.TrimPrefix(issue.RuleId, "seo-") {
	case "sitemap-invalid", "sitemap-dirty-urls":
		return true
	default:
		return false
	}
}

func marketingSEOReplacesIssue(issue report.IssueDetail) bool {
	if issue.Scanner != "seo" {
		return false
	}

	switch strings.TrimPrefix(issue.RuleId, "seo-") {
	case "title-length", "description-length":
		return true
	default:
		return false
	}
}

func contentSEOReplacesIssue(issue report.IssueDetail) bool {
	if issue.Scanner != "seo" {
		return false
	}

	return strings.TrimPrefix(issue.RuleId, "seo-") == "thin-content"
}

// robotsRepresentatives chooses a stable page per origin so URL ordering cannot
// move an origin-wide finding to another page between runs.
func robotsRepresentatives(
	pages []report.PageSummary,
	issues []report.IssueDetail,
) (map[string]string, map[string]string) {
	origins := make(map[string]string, len(pages))

	pageURLs := make(map[string]string, len(pages))
	for _, page := range pages {
		pageURLs[page.Id] = page.Url
		if parsed, err := url.Parse(page.Url); err == nil && parsed.Host != "" {
			origins[page.Id] = parsed.Scheme + "://" + parsed.Host
		}
	}

	robotsPage := make(map[string]string)

	for _, issue := range issues {
		if issue.Scanner != "lighthouse" || issue.RuleId != "robots-txt" {
			continue
		}

		origin := origins[issue.PageId]
		if origin == "" {
			continue
		}

		if selected, ok := robotsPage[origin]; !ok || pageURLs[issue.PageId] < pageURLs[selected] {
			robotsPage[origin] = issue.PageId
		}
	}

	return origins, robotsPage
}

func (a *reportAggregation) absorbScanContext(context *report.ScanContext) {
	if context == nil {
		return
	}

	if a.scanContext == nil {
		contextCopy := *context
		contextCopy.ScannerConfigFingerprints = make(map[string]string)
		contextCopy.ScannerConfigurations = make(map[string]map[string]interface{})
		contextCopy.PageConfigFingerprints = make(map[string]string)
		contextCopy.VerificationEligiblePages = make(map[string]bool)
		a.scanContext = &contextCopy
	}

	for key, value := range context.ScannerConfigurations {
		a.scanContext.ScannerConfigurations[key] = value
	}

	for key, value := range context.VerificationEligiblePages {
		a.scanContext.VerificationEligiblePages[key] = value
	}

	for key, value := range context.PageConfigFingerprints {
		a.scanContext.PageConfigFingerprints[key] = value
	}

	for key, value := range context.ScannerConfigFingerprints {
		a.scanContext.ScannerConfigFingerprints[key] = value
	}

	for _, id := range context.ExpectedPages {
		found := false

		for _, existing := range a.scanContext.ExpectedPages {
			if existing == id {
				found = true
				break
			}
		}

		if !found {
			a.scanContext.ExpectedPages = append(a.scanContext.ExpectedPages, id)
		}
	}

	sort.Strings(a.scanContext.ExpectedPages)
}
