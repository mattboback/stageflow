import type {
	CategoryScoreSummary,
	DomainCategory,
	IssueDetail,
	IssueSeverity,
	UnifiedReport
} from '../types/unified-report';
import { rawIssueId } from './occurrence-mode';
import { isSeoScanner } from './scanner-identity';
import { incompleteScanners } from './scanner-status';
import { tallySeverities, type SeverityLevel } from './severity';

/*
 * The site score, recomputed so the report can say what lowers it and what a
 * fix is worth. It mirrors calculateAccessibilityScore in
 * services/orchestrator/internal/aggregate/report_aggregator_utils.go. Both test
 * suites run libs/contracts/report/fixtures/score-cases.json, so neither side
 * can change the formula alone.
 */

const PENALTY: Record<IssueSeverity, number> = {
	critical: 20,
	serious: 6,
	moderate: 2,
	minor: 0.5,
	info: 0
};

export type ScoreCounts = Partial<Record<SeverityLevel, number>>;

export function computeSiteScore(counts: ScoreCounts, pagesScanned: number): number {
	// Summed in the orchestrator's order, so the floating-point result matches.
	let penalty =
		(counts.critical ?? 0) * PENALTY.critical +
		(counts.serious ?? 0) * PENALTY.serious +
		(counts.moderate ?? 0) * PENALTY.moderate +
		(counts.minor ?? 0) * PENALTY.minor;
	if (pagesScanned > 1) penalty /= pagesScanned;
	if (penalty <= 0) return 100;
	const scaled = Math.min(100, 20 * Math.log10(penalty + 1) + penalty * 0.25);
	return Math.max(0, Math.trunc(100 - scaled + 0.5));
}

/**
 * The score the report's dial shows, or null when it shows none: a
 * verification run, a partial one, or a report without a score. Anything
 * printed beside the dial, such as a baseline comparison, has to agree with it.
 */
export function shownSiteScore(report: UnifiedReport): number | null {
	if (report.meta.scanContext?.purpose === 'verification') return null;
	if (incompleteScanners(report.scanners).length > 0) return null;
	const score = report.assessment?.score ?? report.summary.score;
	return typeof score === 'number' ? Math.round(score) : null;
}

export interface ScoreModel {
	/** The score the report shows, which `computeSiteScore` reproduces from `issues`. */
	score: number;
	pagesScanned: number;
	/** The findings the score counts, as the report stores them (not split per occurrence). */
	issues: IssueDetail[];
}

/**
 * What the shown score counts, or null when the report's own number cannot be
 * reproduced: a verification run or a partial one (neither shows a score), or
 * a score that was not computed from these findings. A breakdown that did not
 * add up to the number beside it would be worse than none.
 */
export function explainScore(report: UnifiedReport): ScoreModel | null {
	const score = shownSiteScore(report);
	if (score === null) return null;
	const assessment = report.assessment?.score === undefined ? null : report.assessment;
	// The orchestrator's rules: the assessment counts actionable findings; an
	// older summary score counts everything but unconfirmed axe observations.
	const issues = report.issues.filter((issue) =>
		assessment
			? (assessment.dispositionByIssue[issue.id] ?? 'actionable') === 'actionable'
			: issue.scannerData?.axeIncomplete !== true
	);
	const pagesScanned = report.pages.length;
	if (computeSiteScore(tallySeverities(issues), pagesScanned) !== score) return null;
	return { score, pagesScanned, issues };
}

/**
 * The score once these findings are gone. Takes report or display (per
 * occurrence) ids. Recompute a set of fixes together rather than adding up
 * their gains: the curve flattens, so gains do not add.
 */
export function scoreIfFixed(model: ScoreModel, fixedIds: Iterable<string>): number {
	const fixed = new Set(Array.from(fixedIds, rawIssueId));
	return computeSiteScore(
		tallySeverities(model.issues.filter((issue) => !fixed.has(issue.id))),
		model.pagesScanned
	);
}

export interface ScannerPenaltyShare {
	scanner: string;
	share: number;
	/** The score with every finding from this scanner fixed. */
	scoreWithout: number;
}

/**
 * Each scanner's part of the severity-weighted penalty, largest first. These
 * are shares of what goes into the curve, not of points lost, which do not add.
 */
export function penaltyShareByScanner(model: ScoreModel): ScannerPenaltyShare[] {
	const penaltyByScanner = new Map<string, number>();
	let total = 0;
	for (const issue of model.issues) {
		const penalty = PENALTY[issue.severity];
		if (!penalty) continue;
		penaltyByScanner.set(issue.scanner, (penaltyByScanner.get(issue.scanner) ?? 0) + penalty);
		total += penalty;
	}
	return Array.from(penaltyByScanner, ([scanner, penalty]) => ({
		scanner,
		share: penalty / total,
		scoreWithout: scoreIfFixed(
			model,
			model.issues.filter((issue) => issue.scanner === scanner).map((issue) => issue.id)
		)
	})).sort((a, b) => b.share - a.share || a.scanner.localeCompare(b.scanner));
}

/**
 * Whole percents for shares of one total, adding up to 100 (largest
 * remainder), so a breakdown never reads 101%.
 */
export function sharePercents(shares: readonly number[]): number[] {
	const exact = shares.map((share) => share * 100);
	const percents = exact.map(Math.floor);
	let missing =
		Math.round(exact.reduce((sum, value) => sum + value, 0)) -
		percents.reduce((sum, value) => sum + value, 0);
	const byRemainder = exact
		.map((value, index) => ({ index, remainder: value - Math.floor(value) }))
		.sort((a, b) => b.remainder - a.remainder || a.index - b.index);
	for (const { index } of byRemainder) {
		if (missing <= 0) break;
		percents[index] = (percents[index] ?? 0) + 1;
		missing -= 1;
	}
	return percents;
}

export function scoreGradeFor(score: number): string {
	if (score >= 97) return 'A+';
	if (score >= 93) return 'A';
	if (score >= 90) return 'A-';
	if (score >= 87) return 'B+';
	if (score >= 83) return 'B';
	if (score >= 80) return 'B-';
	if (score >= 77) return 'C+';
	if (score >= 73) return 'C';
	if (score >= 70) return 'C-';
	if (score >= 67) return 'D+';
	if (score >= 63) return 'D';
	if (score >= 60) return 'D-';
	return 'F';
}

export function domainForIssue(
	issue: Pick<IssueDetail, 'scanner' | 'category' | 'wcagTags'>
): DomainCategory {
	if (issue.scanner === 'axe') return 'accessibility';
	if (isSeoScanner(issue.scanner)) return 'seo';
	if (issue.scanner === 'security-headers') return 'security';
	if (issue.scanner === 'link-checker') {
		return issue.category === 'accessibility' ? 'accessibility' : 'links';
	}
	if (issue.scanner === 'lighthouse') {
		if (issue.category === 'accessibility' || (issue.wcagTags?.length ?? 0) > 0) {
			return 'accessibility';
		}
		if (issue.category === 'seo') return 'seo';
		if (issue.category === 'security') return 'security';
		if (issue.category === 'performance') return 'performance';
		return 'best-practices';
	}
	const cat = issue.category?.toLowerCase() ?? '';
	if (cat === 'performance' || cat.includes('web-vital') || cat.includes('cwv')) {
		return 'performance';
	}
	if (
		cat.includes('seo') ||
		cat === 'meta' ||
		cat === 'headings' ||
		cat === 'social' ||
		cat === 'schema' ||
		cat === 'structured-data' ||
		cat === 'sitemap' ||
		cat === 'local' ||
		cat === 'serp' ||
		cat === 'content' ||
		cat === 'link-graph' ||
		cat === 'eeat' ||
		cat === 'authority'
	) {
		return 'seo';
	}
	if (cat.includes('security')) return 'security';
	if (cat.includes('link')) return 'links';
	if (cat.includes('best-practice')) return 'best-practices';
	return 'accessibility';
}

export function isOriginScopedIssue(
	issue: Pick<IssueDetail, 'scope' | 'scanner' | 'ruleId'>
): boolean {
	if (issue.scope === 'origin') return true;
	if (issue.scope === 'element' || issue.scope === 'page') return false;
	if (issue.scanner === 'sitemap-seo') return true;
	return issue.scanner === 'security-headers' && issue.ruleId !== 'security-headers-mixed-content';
}

function originOfUrl(rawUrl: string | undefined): string {
	if (!rawUrl) return 'default';
	try {
		return new URL(rawUrl).origin.toLowerCase();
	} catch {
		return 'default';
	}
}

const DOMAIN_DEFS: readonly {
	category: DomainCategory;
	label: string;
	scanners: readonly string[];
}[] = [
	{ category: 'accessibility', label: 'Accessibility', scanners: ['axe', 'lighthouse'] },
	{
		category: 'seo',
		label: 'SEO',
		scanners: ['seo', 'content-seo', 'marketing-seo', 'schema-seo', 'sitemap-seo', 'lighthouse']
	},
	{ category: 'performance', label: 'Performance', scanners: ['lighthouse'] },
	{ category: 'security', label: 'Security', scanners: ['security-headers'] },
	{ category: 'links', label: 'Links', scanners: ['link-checker'] }
];

const LIGHTHOUSE_PERFORMANCE_RULES = new Set([
	'largest-contentful-paint',
	'cumulative-layout-shift',
	'total-blocking-time',
	'first-contentful-paint',
	'speed-index',
	'server-response-time',
	'interactive',
	'max-potential-fid',
	'render-blocking-resources',
	'unused-javascript',
	'unused-css-rules',
	'modern-image-formats',
	'uses-optimized-images',
	'uses-responsive-images',
	'offscreen-images',
	'unminified-css',
	'unminified-javascript',
	'uses-text-compression',
	'uses-rel-preconnect',
	'dom-size',
	'bootup-time',
	'mainthread-work-breakdown',
	'font-display',
	'unsized-images',
	'lcp-lazy-loaded',
	'prioritize-lcp-image'
]);

function scoreFromNormalizedPenalty(penalty: number): number {
	if (penalty <= 0) return 100;
	const scaled = Math.min(100, 20 * Math.log10(penalty + 1) + penalty * 0.25);
	return Math.max(0, Math.trunc(100 - scaled + 0.5));
}

function domainForScannerRule(scannerId: string, ruleId: string): DomainCategory | null {
	if (scannerId === 'axe') return 'accessibility';
	if (isSeoScanner(scannerId)) return 'seo';
	if (scannerId === 'security-headers') return 'security';
	if (scannerId === 'link-checker') return 'links';
	if (scannerId === 'lighthouse') {
		if (
			ruleId === 'meta-description' ||
			ruleId === 'document-title' ||
			ruleId === 'is-crawlable' ||
			ruleId === 'robots-txt' ||
			ruleId === 'canonical' ||
			ruleId === 'hreflang' ||
			ruleId === 'crawlable-anchors' ||
			ruleId === 'link-text' ||
			ruleId === 'http-status-code'
		) {
			return 'seo';
		}
		if (LIGHTHOUSE_PERFORMANCE_RULES.has(ruleId)) {
			return 'performance';
		}
		return null;
	}
	return null;
}

/**
 * Returns domain sub-scores from the contract when present (`v2.3.0+`), or
 * computes backward-compatible domain sub-scores client-side for `v2.2.0`
 * reports (deduplicating server-wide `security-headers` rules per origin).
 */
export function computeCategoryScores(report: UnifiedReport): CategoryScoreSummary[] {
	if (shownSiteScore(report) === null) return [];
	if (report.assessment?.categoryScores && report.assessment.categoryScores.length > 0) {
		return report.assessment.categoryScores;
	}
	if (report.summary.categoryScores && report.summary.categoryScores.length > 0) {
		return report.summary.categoryScores;
	}

	const pageOrigins = new Map<string, string>();
	const origins = new Set<string>();
	for (const page of report.pages) {
		const origin = originOfUrl(page.url);
		pageOrigins.set(page.id, origin);
		origins.add(origin);
	}
	const originsCount = Math.max(1, origins.size);
	const pagesScanned = Math.max(1, report.pages.length);

	// Deduplicate expanded occurrence items back to stored issue IDs so raw and
	// occurrence-expanded reports produce identical domain scores.
	const uniqueIssues: IssueDetail[] = [];
	const seenRawIds = new Set<string>();
	for (const issue of report.issues) {
		const rawId = rawIssueId(issue.id);
		if (seenRawIds.has(rawId)) continue;
		seenRawIds.add(rawId);
		uniqueIssues.push(issue);
	}

	const assessment = report.assessment;
	const actionableIssues = uniqueIssues.filter((issue) =>
		assessment
			? (assessment.dispositionByIssue[issue.id] ??
					assessment.dispositionByIssue[rawIssueId(issue.id)] ??
					'actionable') === 'actionable'
			: issue.scannerData?.axeIncomplete !== true && issue.scannerData?.lighthouseManual !== true
	);

	// Compute pass counts per domain from scanner rule evaluations.
	const passCountByDomain = new Map<DomainCategory, number>();
	const seenOriginPasses = new Set<string>();
	for (const scanner of report.scanners) {
		for (const pageCov of scanner.pages ?? []) {
			const origin = pageOrigins.get(pageCov.pageId) ?? originOfUrl(pageCov.finalUrl);
			for (const rule of pageCov.rules ?? []) {
				if (rule.outcome !== 'pass') continue;
				const domain = domainForScannerRule(scanner.id, rule.ruleId);
				if (!domain) continue;
				if (scanner.id === 'security-headers' && rule.ruleId !== 'security-headers-mixed-content') {
					const key = `${origin}|${rule.ruleId}`;
					if (seenOriginPasses.has(key)) continue;
					seenOriginPasses.add(key);
				}
				passCountByDomain.set(domain, (passCountByDomain.get(domain) ?? 0) + 1);
			}
		}
	}

	const ranScanners = new Set(
		report.scanners.filter((scanner) => scanner.status === 'success').map((scanner) => scanner.id)
	);

	const results: CategoryScoreSummary[] = [];
	for (const def of DOMAIN_DEFS) {
		const domainIssues = actionableIssues.filter((issue) => domainForIssue(issue) === def.category);
		const scannerRan = def.scanners.some((id) => {
			if (!ranScanners.has(id)) return false;
			if (id === 'lighthouse' && def.category === 'seo') {
				return (
					(report.summary.lighthouseCategories ?? []).some((cat) => cat.id === 'seo') ||
					domainIssues.length > 0
				);
			}
			if (id === 'lighthouse' && def.category === 'performance') {
				return (
					(report.summary.lighthouseCategories ?? []).some((cat) => cat.id === 'performance') ||
					report.pages.some((page) => Boolean(page.coreWebVitals)) ||
					domainIssues.length > 0
				);
			}
			return true;
		});
		if (!scannerRan && domainIssues.length === 0) continue;

		const seenOriginRule = new Set<string>();
		const pageIssues: IssueDetail[] = [];
		const originIssues: IssueDetail[] = [];

		for (const issue of domainIssues) {
			if (isOriginScopedIssue(issue)) {
				const origin = pageOrigins.get(issue.pageId) ?? originOfUrl(issue.pageUrl);
				const key = `${origin}|${issue.ruleId}`;
				if (seenOriginRule.has(key)) continue;
				seenOriginRule.add(key);
				originIssues.push(issue);
			} else {
				pageIssues.push(issue);
			}
		}

		let score: number;
		if (originIssues.length === 0) {
			score = computeSiteScore(tallySeverities(pageIssues), pagesScanned);
		} else if (pageIssues.length === 0) {
			score = computeSiteScore(tallySeverities(originIssues), originsCount);
		} else {
			const penaltyOf = (list: IssueDetail[]) =>
				list.reduce((sum, item) => sum + PENALTY[item.severity], 0);
			const normalized =
				penaltyOf(originIssues) / originsCount + penaltyOf(pageIssues) / pagesScanned;
			score = scoreFromNormalizedPenalty(normalized);
		}

		const passCount = passCountByDomain.get(def.category);
		results.push({
			category: def.category,
			label: def.label,
			score,
			scoreGrade: scoreGradeFor(score),
			issueCount: originIssues.length + pageIssues.length,
			...(passCount !== undefined && passCount > 0 ? { passCount } : {})
		});
	}

	return results;
}

/**
 * Returns `summary.passedRulesCount` when present (`v2.3.0+`), or counts
 * `outcome === 'pass'` evaluations across `scanners[].pages[].rules` (with
 * origin deduplication for server-wide `security-headers` checks).
 */
export function getPassedRulesCount(report: UnifiedReport): number {
	if (typeof report.summary.passedRulesCount === 'number') {
		return report.summary.passedRulesCount;
	}
	const pageOrigins = new Map<string, string>();
	for (const page of report.pages) {
		pageOrigins.set(page.id, originOfUrl(page.url));
	}
	let total = 0;
	const seenOriginPasses = new Set<string>();
	for (const scanner of report.scanners) {
		for (const pageCov of scanner.pages ?? []) {
			const origin = pageOrigins.get(pageCov.pageId) ?? originOfUrl(pageCov.finalUrl);
			for (const rule of pageCov.rules ?? []) {
				if (rule.outcome !== 'pass') continue;
				if (scanner.id === 'security-headers' && rule.ruleId !== 'security-headers-mixed-content') {
					const key = `${origin}|${rule.ruleId}`;
					if (seenOriginPasses.has(key)) continue;
					seenOriginPasses.add(key);
				}
				total += 1;
			}
		}
	}
	return total;
}

export function hasSeoPreviewSection(report: UnifiedReport): boolean {
	return (
		report.scanners.some((scanner) => isSeoScanner(scanner.id)) ||
		report.pages.some((page) => Boolean(page.seo || page.coreWebVitals))
	);
}
