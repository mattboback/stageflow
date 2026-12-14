import type { FindingDisposition, IssueDetail } from '../types/unified-report';
import { rawIssueId } from './occurrence-mode';
import { needsHumanReview } from './review';
import type { ReviewVerdict } from './review-verdict';
import { domainForIssue } from './score';

export interface IssueFilterOptions {
	scannerId?: string | null;
	pageId?: string | null;
	severity?: string | null;
	category?: string | null;
	domain?: string | null;
	disposition?: string | null;
	dispositionByIssue?: Record<string, FindingDisposition> | undefined;
	verdict?: string | null;
	getReviewVerdict?: ((issueId: string) => ReviewVerdict | null) | undefined;
	query?: string | null;
}

const CATEGORY_LABELS: Record<string, string> = {
	wcag2a: 'Accessibility (WCAG A)',
	wcag2aa: 'Accessibility (WCAG AA)',
	wcag2aaa: 'Accessibility (WCAG AAA)',
	wcag21a: 'Accessibility (WCAG 2.1 A)',
	wcag21aa: 'Accessibility (WCAG 2.1 AA)',
	wcag22a: 'Accessibility (WCAG 2.2 A)',
	wcag22aa: 'Accessibility (WCAG 2.2 AA)',
	'best-practice': 'Best Practices',
	'best-practices': 'Best Practices',
	accessibility: 'Accessibility',
	'security-headers': 'Security Headers',
	security: 'Security',
	seo: 'SEO',
	meta: 'SEO Meta Tags',
	headings: 'Heading Structure',
	social: 'Social & Open Graph',
	content: 'Content Quality',
	'content-seo': 'Content & Link Graph SEO',
	'link-graph': 'Internal Link Graph',
	eeat: 'Trust & Authority (E-E-A-T)',
	authority: 'Trust & Authority',
	'structured-data': 'Structured Data',
	schema: 'Rich Results & Schema',
	'schema-seo': 'Rich Results & Schema',
	'rich-results': 'Rich Results & Schema',
	'json-ld': 'Rich Results & Schema',
	'local-seo': 'Local & Marketing SEO',
	'marketing-seo': 'Local & Marketing SEO',
	marketing: 'Local & Marketing SEO',
	serp: 'SERP & Snippet',
	conversion: 'Local & Conversion',
	sitemap: 'Sitemap & Image SEO',
	'sitemap-seo': 'Sitemap & Image SEO',
	'image-sitemap': 'Image Sitemap',
	links: 'Links & Crawlability',
	performance: 'Performance'
};

export function formatCategoryLabel(category: string): string {
	const mapped = CATEGORY_LABELS[category.toLowerCase()];
	if (mapped) return mapped;
	return category
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(' ');
}

export function resolveIssueDisposition(
	issue: IssueDetail,
	dispositionByIssue?: Record<string, FindingDisposition>
): FindingDisposition {
	const explicit = dispositionByIssue?.[issue.id] ?? dispositionByIssue?.[rawIssueId(issue.id)];
	if (explicit) return explicit;
	return needsHumanReview(issue) ? 'needs-review' : 'actionable';
}

function scannerDataMatches(value: unknown, needle: string, depth = 0): boolean {
	if (depth > 5 || value === null || value === undefined) return false;
	if (typeof value === 'string') return value.toLowerCase().includes(needle);
	if (typeof value === 'number') return Number.isFinite(value) && String(value).includes(needle);
	if (Array.isArray(value)) {
		const limit = Math.min(value.length, 50);
		for (let i = 0; i < limit; i += 1) {
			if (scannerDataMatches(value[i], needle, depth + 1)) return true;
		}
		return false;
	}
	if (typeof value === 'object') {
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			if (key === 'axeIncomplete' || key === 'lighthouseManual' || key === 'evidenceCapture') {
				continue;
			}
			if (scannerDataMatches(entry, needle, depth + 1)) return true;
		}
	}
	return false;
}

export function filterIssues(
	issues: IssueDetail[],
	{
		scannerId,
		pageId,
		severity,
		category,
		domain,
		disposition,
		dispositionByIssue,
		verdict,
		getReviewVerdict,
		query
	}: IssueFilterOptions
): IssueDetail[] {
	let filtered = issues;

	if (scannerId) {
		filtered = filtered.filter((issue) => issue.scanner === scannerId);
	}
	if (pageId) {
		filtered = filtered.filter((issue) => issue.pageId === pageId);
	}
	if (severity) {
		filtered = filtered.filter((issue) => issue.severity === severity);
	}
	if (category) {
		filtered = filtered.filter((issue) => issue.category === category);
	}
	if (domain) {
		filtered = filtered.filter((issue) => domainForIssue(issue) === domain);
	}
	if (disposition) {
		filtered = filtered.filter(
			(issue) => resolveIssueDisposition(issue, dispositionByIssue) === disposition
		);
	}
	if (verdict) {
		filtered = filtered.filter((issue) => {
			const current = getReviewVerdict?.(issue.id)?.verdict;
			if (verdict === 'pass') return current === 'pass';
			if (verdict === 'fail') return current === 'fail';
			if (verdict === 'unreviewed') return !current;
			return true;
		});
	}

	const trimmed = query?.trim();
	if (trimmed) {
		const needle = trimmed.toLowerCase();
		filtered = filtered.filter((issue) => {
			if (
				issue.title.toLowerCase().includes(needle) ||
				issue.description.toLowerCase().includes(needle) ||
				issue.ruleId.toLowerCase().includes(needle) ||
				issue.pageUrl.toLowerCase().includes(needle) ||
				issue.scanner.toLowerCase().includes(needle) ||
				(issue.category?.toLowerCase().includes(needle) ?? false) ||
				(issue.howToFix?.toLowerCase().includes(needle) ?? false) ||
				(issue.wcagTags?.some((tag) => tag.toLowerCase().includes(needle)) ?? false)
			) {
				return true;
			}
			if (
				issue.occurrences?.some(
					(occ) =>
						(occ.selector?.toLowerCase().includes(needle) ?? false) ||
						(occ.html?.toLowerCase().includes(needle) ?? false) ||
						(occ.contextHtml?.toLowerCase().includes(needle) ?? false) ||
						(occ.ancestorPath?.toLowerCase().includes(needle) ?? false)
				)
			) {
				return true;
			}
			return scannerDataMatches(issue.scannerData, needle);
		});
	}

	return filtered;
}
