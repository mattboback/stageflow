import type { IssueDetail } from '../types/unified-report';

/**
 * Classifies an aggregated issue so the UI can present it correctly.
 *
 * - `element`  — has at least one occurrence with a concrete DOM target
 *                (selector, ancestorPath, contextHtml, or html). The user
 *                can be shown a screenshot crop, selector, and HTML.
 * - `url`      — has occurrences but they describe a URL/link/page-level
 *                target rather than a DOM element (e.g. broken-link
 *                scanners). No DOM evidence available, but the URL itself
 *                is the evidence.
 * - `manual`   — Lighthouse "manual" / informational audits and other
 *                page-level checks that explicitly require human review.
 *                No DOM occurrence is reported.
 * - `origin`   — server/origin-wide finding (e.g. HTTP security headers,
 *                crawler policies) shared across an entire origin.
 * - `page`     — page-level finding without DOM target and not flagged as
 *                manual review (e.g. missing meta tag, header policy).
 * - `scanner`  — scanner-level diagnostic (no occurrences, no page).
 */
export type IssueKind = 'element' | 'url' | 'manual' | 'origin' | 'page' | 'scanner';

const MANUAL_RULE_HINTS = [
	'manual',
	'must-be-verified',
	'should-be-verified',
	'requires manual',
	'manual review',
	'manually verified'
];

const URL_SCANNER_HINTS = ['link-checker', 'linkchecker', 'broken-link', 'url'];

function isUrlScanner(issue: IssueDetail): boolean {
	const scanner = issue.scanner?.toLowerCase() ?? '';
	return URL_SCANNER_HINTS.some((hint) => scanner.includes(hint));
}

function hasRealCssSelector(selector: string | undefined): boolean {
	if (!selector) return false;
	const trimmed = selector.trim();
	if (!trimmed) return false;
	return !/^(?:https?:|mailto:|tel:|javascript:)/i.test(trimmed);
}

function hasRealHtmlMarkup(html: string | undefined): boolean {
	if (!html) return false;
	return /^\s*</.test(html);
}

function hasElementTarget(issue: IssueDetail): boolean {
	const occurrences = issue.occurrences ?? [];
	if (occurrences.length === 0) return false;
	const urlScanner = isUrlScanner(issue);
	return occurrences.some((occ) => {
		if (!occ) return false;
		if (urlScanner) {
			return Boolean(
				hasRealCssSelector(occ.selector) ||
				occ.ancestorPath ||
				hasRealHtmlMarkup(occ.contextHtml) ||
				hasRealHtmlMarkup(occ.html) ||
				occ.boundingBox
			);
		}
		return Boolean(
			hasRealCssSelector(occ.selector) ||
			occ.ancestorPath ||
			occ.contextHtml ||
			hasRealHtmlMarkup(occ.html) ||
			occ.boundingBox ||
			(occ.elementId && !occ.elementId.endsWith('-el-0'))
		);
	});
}

function looksLikeManualReview(issue: IssueDetail): boolean {
	const occurrences = issue.occurrences ?? [];
	if (occurrences.length > 0) return false;

	const haystack =
		`${issue.title ?? ''} ${issue.description ?? ''} ${issue.ruleId ?? ''}`.toLowerCase();
	if (MANUAL_RULE_HINTS.some((hint) => haystack.includes(hint))) return true;

	// Lighthouse informational/manual audits show up as severity=info with no
	// occurrences. Treat them as manual review by default — they are usually
	// "verify X" items rather than concrete failures.
	if (issue.scanner === 'lighthouse' && issue.severity === 'info') return true;

	return false;
}

function looksLikeUrlIssue(issue: IssueDetail): boolean {
	if (isUrlScanner(issue)) return true;
	const occurrences = issue.occurrences ?? [];
	if (occurrences.length === 0) return false;
	return occurrences.every(
		(occ) =>
			!!occ &&
			!hasRealCssSelector(occ.selector) &&
			!occ.ancestorPath &&
			!occ.contextHtml &&
			!hasRealHtmlMarkup(occ.html) &&
			!(occ.elementId && !occ.elementId.endsWith('-el-0'))
	);
}

export function getIssueKind(issue: IssueDetail): IssueKind {
	if (issue.scope === 'origin') return 'origin';
	if (hasElementTarget(issue)) return 'element';
	if (looksLikeManualReview(issue)) return 'manual';
	if (looksLikeUrlIssue(issue)) return 'url';
	if (issue.scope === 'page') return 'page';
	if (!issue.pageId) return 'scanner';
	return 'page';
}

export function isManualReviewIssue(issue: IssueDetail): boolean {
	return getIssueKind(issue) === 'manual';
}

export function getIssueKindLabel(kind: IssueKind): string {
	switch (kind) {
		case 'element':
			return 'Element finding';
		case 'url':
			return 'URL finding';
		case 'manual':
			return 'Manual review';
		case 'origin':
			return 'Origin-wide finding';
		case 'page':
			return 'Page finding';
		case 'scanner':
			return 'Scanner diagnostic';
	}
}

/**
 * Rewrites titles for manual-review issues so they don't read like a pass.
 * Lighthouse manual audits ship as positive-sounding statements
 * ("Interactive controls are keyboard focusable") that imply success when in
 * fact the scanner is asking a human to verify them.
 */
export function rewriteIssueTitle(issue: IssueDetail): string {
	const original = issue.title ?? issue.ruleId ?? 'Issue';
	if (!isManualReviewIssue(issue)) return original;
	const trimmed = original.trim();
	if (/^(verify|review|manual|check|confirm)\b/i.test(trimmed)) return trimmed;
	return `Verify: ${trimmed}`;
}

const INTERNAL_SCANNER_DATA_KEYS = new Set([
	'axeIncomplete',
	'lighthouseManual',
	'score',
	'scoreDisplayMode',
	'evidenceCapture',
	'contrastData'
]);

export function hasScannerDataEvidence(issue: IssueDetail): boolean {
	const data = issue.scannerData;
	if (!data || typeof data !== 'object') return false;
	if (issue.scanner === 'lighthouse') {
		return Boolean(data.details);
	}
	return Object.entries(data).some(([key, value]) => {
		if (INTERNAL_SCANNER_DATA_KEYS.has(key)) return false;
		if (value === null || value === undefined || value === '') return false;
		if (Array.isArray(value)) return value.length > 0;
		if (typeof value === 'object') return Object.keys(value).length > 0;
		return true;
	});
}
