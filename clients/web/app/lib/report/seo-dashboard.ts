import type {
	IssueDetail,
	PageSEOSnapshot,
	PageSummary,
	UnifiedReport
} from '../types/unified-report';
import { domainForIssue, isOriginScopedIssue } from './score';
import { isSeoScanner } from './scanner-identity';
import { compareSeverity } from './severity';
import { needsHumanReview } from './review';
import { rawIssueId } from './occurrence-mode';

const RESTRICTION_RULE_IDS = new Set([
	'seo-noindex-detected',
	'seo-robots-path-blocked',
	'is-crawlable'
]);

export function hasSeoContentSnapshot(snapshot: PageSEOSnapshot | undefined): boolean {
	return Boolean(
		snapshot &&
		(snapshot.wordCount !== undefined ||
			snapshot.title ||
			snapshot.headings ||
			snapshot.ogTags ||
			snapshot.description)
	);
}

export function resolveCanonicalSummary(
	snapshot: PageSEOSnapshot | undefined,
	hasMissingCanonicalIssue: boolean
): { kind: 'url'; url: string } | { kind: 'missing' | 'none' | 'unknown' } {
	const canonical = snapshot?.canonical?.trim();
	if (canonical) return { kind: 'url', url: canonical };
	if (hasMissingCanonicalIssue) return { kind: 'missing' };
	return hasSeoContentSnapshot(snapshot) ? { kind: 'none' } : { kind: 'unknown' };
}

/**
 * Resolves Googlebot's noindex status from a page SEO snapshot.
 *
 * Explicit `googlebotNoindex` takes precedence. When absent (older snapshots), an unprefixed
 * `robots` directive containing `noindex`/`none` proves `true`, while its absence remains
 * `undefined` because `X-Robots-Tag` or bot-specific tags may not have been captured.
 */
export function googlebotNoindexState(seo: PageSEOSnapshot | undefined): boolean | undefined {
	if (seo?.googlebotNoindex !== undefined) return seo.googlebotNoindex;
	return seo?.robots && !seo.robots.includes(':') && /\b(noindex|none)\b/i.test(seo.robots)
		? true
		: undefined;
}

function isAccountRestriction(issue: IssueDetail) {
	if (!RESTRICTION_RULE_IDS.has(issue.ruleId) || isOriginScopedIssue(issue)) return false;
	try {
		return /\/(?:login|log-in|signin|sign-in|signup|sign-up|register|reset-password|password-reset|forgot-password)\/?$/i.test(
			new URL(issue.pageUrl).pathname
		);
	} catch {
		return false;
	}
}

// Without an explicit restriction, an account-like URL still gets normal recommendations.
export function accountReviewIds(issues: IssueDetail[]) {
	const restrictions = issues.filter(isAccountRestriction);
	const pages = new Set(restrictions.map((i) => i.pageId));
	const ids = new Set(restrictions.map((i) => i.id));
	const metadata = new Set([
		'seo-missing-canonical',
		'seo-missing-description',
		'seo-missing-structured-data',
		'seo-missing-og-tags',
		'seo-incomplete-social-meta'
	]);
	for (const issue of issues) {
		if (pages.has(issue.pageId) && metadata.has(issue.ruleId)) ids.add(issue.id);
	}
	return ids;
}

export function seoOrigin(url: string) {
	try {
		return new URL(url).origin;
	} catch {
		return url;
	}
}

function fixGroupKey(issue: IssueDetail) {
	const data = issue.scannerData;
	let detail = '';
	if (issue.ruleId === 'seo-robots-path-blocked' && typeof data?.pattern === 'string')
		detail = data.pattern;
	if (issue.ruleId === 'seo-canonical-target-unhealthy' && typeof data?.canonical === 'string')
		detail = data.canonical;
	if (issue.ruleId === 'seo-noindex-detected' && Array.isArray(data?.sources))
		detail = data.sources
			.filter((s) => typeof s === 'string')
			.sort()
			.join(', ');
	const origin = seoOrigin(issue.pageUrl);
	return JSON.stringify([origin, issue.scanner, issue.ruleId, detail]);
}

function reach(issue: IssueDetail) {
	if (!isOriginScopedIssue(issue)) return 0;
	const data = issue.scannerData;
	const count = data?.affectedPagesCount ?? data?.unhealthyCount ?? data?.missingCount;
	return typeof count === 'number' ? count : 0;
}

function groupFixes(issues: IssueDetail[]) {
	const buckets = new Map<string, IssueDetail[]>();
	for (const issue of issues) {
		const key = fixGroupKey(issue);
		const list = buckets.get(key) ?? [];
		list.push(issue);
		buckets.set(key, list);
	}
	return [...buckets.entries()]
		.flatMap(([key, list]) => {
			list.sort(
				(a, b) => compareSeverity(a.severity, b.severity) || a.pageUrl.localeCompare(b.pageUrl)
			);
			const first = list[0];
			if (!first) return [];
			const examples = [...new Map(list.map((i) => [i.pageId, i])).values()];
			const count = isOriginScopedIssue(first) ? reach(first) : examples.length;
			return [{ key, first, examples, count, issues: list }];
		})
		.sort(
			(a, b) =>
				compareSeverity(a.first.severity, b.first.severity) ||
				b.count - a.count ||
				a.key.localeCompare(b.key)
		);
}

function pageRow(page: PageSummary, issues: IssueDetail[], notes: string[]) {
	const seo = page.seo;
	const status = seo?.statusCode ?? page.securityHeaders?.statusCode;
	const noindex = googlebotNoindexState(seo);
	const allowed = seo?.googlebotAllowed;
	const gap = seo?.sitemapGap === true;
	const canonicalProblem = issues.some((i) => i.ruleId.includes('canonical'));
	const restrictions = issues.some((i) => RESTRICTION_RULE_IDS.has(i.ruleId));
	const restricted =
		allowed === false || noindex === true || seo?.bingbotNoindex === true || restrictions;
	if (!seo) notes.push('No SEO snapshot for this URL.');
	if (allowed === undefined) notes.push('Googlebot access unknown.');
	if (noindex === undefined) notes.push('Indexing directives not fully recorded.');
	if (seo?.inSitemap === undefined) notes.push('Sitemap membership unknown.');
	if (!status) notes.push('HTTP status unavailable.');
	const coverage = [...new Set([...notes, ...(seo?.coverageNotes ?? [])])].join(' ');
	const indexing = noindex === true ? 'Noindex' : noindex === false ? 'No exclusion' : 'Unknown';
	const crawl = allowed === undefined ? 'Unknown' : allowed ? 'Allowed' : 'Blocked';
	const sitemap = gap
		? 'Missing'
		: seo?.inSitemap === undefined
			? 'Unknown'
			: seo.inSitemap
				? 'Listed'
				: 'Not listed';
	const canonicalState = resolveCanonicalSummary(
		seo,
		issues.some((i) => i.ruleId === 'seo-missing-canonical' || i.ruleId === 'canonical')
	);
	const canonical =
		canonicalState.kind === 'url'
			? canonicalState.url
			: canonicalState.kind === 'missing'
				? 'Missing'
				: canonicalState.kind === 'none'
					? 'None'
					: 'Unknown';
	return {
		page,
		url: page.url,
		status: status || null,
		crawl,
		indexing,
		canonical,
		sitemap,
		restricted,
		gap,
		canonicalProblem,
		coverage,
		issues,
		count: new Set(issues.map((i) => rawIssueId(i.id))).size
	};
}

export function seoDashboard(report: UnifiedReport) {
	const issues = report.issues.filter((i) => domainForIssue(i) === 'seo');
	const actionable = issues.filter(
		(i) =>
			(report.assessment?.dispositionByIssue[i.id] ?? 'actionable') === 'actionable' &&
			!needsHumanReview(i)
	);
	const reviewIds = accountReviewIds(issues);
	const byPage = new Map<string, IssueDetail[]>();
	for (const issue of issues) {
		if (isOriginScopedIssue(issue)) continue;
		const list = byPage.get(issue.pageId) ?? [];
		list.push(issue);
		byPage.set(issue.pageId, list);
	}
	const notes = new Map<string, string[]>();
	for (const scanner of report.scanners.filter((s) => isSeoScanner(s.id))) {
		for (const page of scanner.pages ?? []) {
			const reasons = notes.get(page.pageId) ?? [];
			if (page.status !== 'success') reasons.push(`${scanner.id} ${page.status}.`);
			const incomplete = page.rules
				?.filter((r) => r.outcome === 'error' || r.outcome === 'incomplete')
				.map((r) => r.ruleId);
			if (incomplete?.length) reasons.push(`Incomplete checks: ${incomplete.join(', ')}.`);
			notes.set(page.pageId, reasons);
		}
	}
	return {
		rows: report.pages.map((page) =>
			pageRow(page, byPage.get(page.id) ?? [], notes.get(page.id) ?? [])
		),
		fixes: groupFixes(actionable.filter((i) => !reviewIds.has(i.id))),
		review: groupFixes(actionable.filter((i) => reviewIds.has(i.id))),
		failures: report.scanners
			.filter((s) => isSeoScanner(s.id) && s.status !== 'success')
			.map((s) => s.id + ' ' + s.status)
	};
}

export type SeoRow = ReturnType<typeof pageRow>;
export const columns = {
	url: 'Page URL',
	status: 'HTTP',
	crawl: 'Googlebot',
	indexing: 'Google indexing',
	canonical: 'Canonical',
	sitemap: 'Sitemap',
	count: 'Issues'
};
export type SeoColumn = keyof typeof columns;
export const columnKeys = Object.keys(columns) as SeoColumn[];

function cell(value: string | number | boolean | null | undefined) {
	const text = String(value ?? 'Unknown');
	// Protect spreadsheet users against formula injection from audited URLs and metadata.
	const safe = /^\s*[=+@-]|^[\t\r\n]/.test(text) ? "'" + text : text;
	return '"' + safe.replaceAll('"', '""') + '"';
}
export function seoCSV(rows: SeoRow[]) {
	const table = [
		[
			...Object.values(columns),
			'Bing noindex',
			'Directives',
			'Coverage notes',
			'Title',
			'Meta description',
			'H1',
			'Page findings'
		],
		...rows.map((row) => [
			...columnKeys.map((key) => row[key]),
			row.page.seo?.bingbotNoindex,
			row.page.seo?.robots,
			row.coverage,
			row.page.seo?.title,
			row.page.seo?.description,
			row.page.seo?.headings
				?.filter((h) => h.level === 1)
				.map((h) => h.text)
				.join(' | '),
			[...new Set(row.issues.map((issue) => issue.title))].join(' | ')
		])
	];
	return table.map((row) => row.map(cell).join(',')).join('\r\n');
}
