import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRoutesStub } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	computeCategoryScores,
	filterIssues,
	formatCategoryLabel,
	getIssueKind,
	getPassedRulesCount
} from '../../lib/report';
import { contrastRatioFromStrings, suggestAccessibleColors } from '../../lib/utils/contrast';
import type { IssueDetail, PageSummary, UnifiedReport } from '../../lib/types/unified-report';

import { FixTheseFirst } from './FixTheseFirst';
import { IssueDetailModal } from './IssueDetailModal';
import { PagesView } from './PagesView';
import { ReportBreakdown } from './ReportBreakdown';
import { ReportHeader } from './ReportHeader';
import { ReportView } from './ReportView';
import { SeoPreviewPanel } from './SeoPreviewPanel';
import { VisualReviewPanel } from './VisualReviewPanel';

const demoReport = JSON.parse(
	readFileSync(path.resolve(process.cwd(), 'public/demo/report.json'), 'utf8')
) as UnifiedReport;

afterEach(() => {
	vi.unstubAllGlobals();
});

function makeIssue(overrides: Partial<IssueDetail> = {}): IssueDetail {
	return {
		id: 'issue-1',
		scanner: 'axe',
		ruleId: 'button-name',
		severity: 'critical',
		title: 'Buttons must have discernible text',
		description: 'Buttons must have discernible accessible names.',
		pageId: 'page-1',
		pageUrl: 'https://example.com/signup',
		elementCount: 1,
		occurrences: [
			{
				selector: '#submit-btn',
				html: '<button id="submit-btn" type="button"></button>',
				contextHtml: '<form><button id="submit-btn" type="button"></button> <!-- TARGET --></form>',
				ancestorPath: 'body > main > form > button#submit-btn',
				elementId: 'occ-v2-submit'
			}
		],
		...overrides
	};
}

describe('Domain Sub-Scores & Passed Rules', () => {
	it('computes v2.2.0 fallback domain sub-scores and deduplicates security-headers per origin', () => {
		const legacySummary = { ...demoReport.summary };
		delete legacySummary.categoryScores;
		delete legacySummary.passedRulesCount;
		const legacyAssessment = { ...demoReport.assessment! };
		delete legacyAssessment.categoryScores;
		const legacyReport: UnifiedReport = {
			...demoReport,
			version: '2.2.0',
			summary: legacySummary,
			assessment: legacyAssessment
		};
		const scores = computeCategoryScores(legacyReport);
		expect(scores.map((item) => item.category)).toEqual([
			'accessibility',
			'seo',
			'security',
			'links'
		]);

		const security = scores.find((item) => item.category === 'security');
		// 6 missing headers across 4 pages on 1 origin -> deduplicated to 6 origin issues, not 24
		expect(security?.issueCount).toBe(6);
		expect(security?.score).toBeGreaterThan(0);
		expect(security?.score).toBeLessThan(100);
		expect(security?.scoreGrade).toBeTruthy();

		const passed = getPassedRulesCount(legacyReport);
		expect(passed).toBeGreaterThan(200);
	});

	it('prefers explicit v2.3.0 categoryScores and passedRulesCount when present', () => {
		const assessmentWithoutCategoryScores = { ...demoReport.assessment! };
		delete assessmentWithoutCategoryScores.categoryScores;
		const v23: UnifiedReport = {
			...demoReport,
			version: '2.3.0',
			assessment: assessmentWithoutCategoryScores,
			summary: {
				...demoReport.summary,
				passedRulesCount: 412,
				categoryScores: [
					{
						category: 'accessibility',
						label: 'Accessibility',
						score: 95,
						scoreGrade: 'A',
						issueCount: 1,
						passCount: 48
					}
				]
			}
		};
		expect(computeCategoryScores(v23)).toEqual(v23.summary.categoryScores);
		expect(getPassedRulesCount(v23)).toBe(412);
	});

	it('gives the passed checks in the header and filters findings from each area score', () => {
		const onSelectDomain = vi.fn();
		render(
			<>
				<ReportHeader report={demoReport} />
				<ReportBreakdown report={demoReport} onSelectDomain={onSelectDomain} />
			</>
		);

		expect(screen.getByText(/checks passed/)).toBeTruthy();
		const group = screen.getByRole('group', { name: 'Domain sub-scores' });
		const seoBtn = within(group).getByRole('button', { name: /SEO/ });
		fireEvent.click(seoBtn);
		expect(onSelectDomain).toHaveBeenCalledWith('seo');
	});
});

describe('SeoPreviewPanel', () => {
	it('renders SERP desktop/mobile toggle, social card warnings, heading outline, structured data, and security scorecard', () => {
		const page: PageSummary = {
			id: 'page-seo',
			url: 'https://example.com/blog/launch',
			path: '/blog/launch',
			issueCount: 2,
			durationMs: 120,
			seo: {
				title: 'Introducing StageFlow 2.3 Quality & Accessibility Gateways for Modern Web Teams',
				description:
					'Catch regressions across accessibility, SEO metadata, HTTP security headers, and broken links before deployment.',
				canonical: 'https://example.com/blog/launch',
				robots: 'index, follow',
				wordCount: 845,
				ogTags: {
					'og:title': 'StageFlow 2.3 Launch',
					'og:image': '/relative/share-card.png'
				},
				headings: [
					{ level: 1, text: 'Introducing StageFlow 2.3' },
					{ level: 1, text: 'Duplicate Top Heading' },
					{ level: 3, text: 'Skipped H2 Section' }
				],
				structuredDataTypes: ['Article', 'BreadcrumbList']
			},
			securityHeaders: {
				statusCode: 200,
				presentHeaders: {
					'strict-transport-security': 'max-age=31536000',
					'x-content-type-options': 'nosniff'
				},
				missingHeaders: ['content-security-policy']
			}
		};

		const customReport: UnifiedReport = {
			...demoReport,
			pages: [page],
			issues: [
				makeIssue({
					id: 'sec-csp',
					scanner: 'security-headers',
					ruleId: 'security-headers-missing-content-security-policy',
					pageId: page.id,
					pageUrl: page.url,
					title: 'Missing Content Security Policy',
					scannerData: { headerName: 'content-security-policy' }
				})
			]
		};

		const onIssueSelect = vi.fn();
		render(
			<SeoPreviewPanel
				report={customReport}
				activePage={page.id}
				onSelectPage={vi.fn()}
				onIssueSelect={onIssueSelect}
			/>
		);

		expect(screen.getByRole('heading', { name: /Google Search Snippet/ })).toBeTruthy();
		fireEvent.click(screen.getByRole('button', { name: /Mobile/ }));
		expect(screen.getByText(/mobile ~55 char title limit/)).toBeTruthy();

		// Social relative image warning
		expect(screen.getByText(/Relative or invalid social image URL/)).toBeTruthy();

		// Heading outline flags multiple H1s and skipped level
		expect(screen.getByText('2 H1 headings (multiple)')).toBeTruthy();
		expect(screen.getByText('1 skipped heading level')).toBeTruthy();
		expect(screen.getByText('Skipped level')).toBeTruthy();

		// Structured data types
		expect(screen.getByText('Article')).toBeTruthy();
		expect(screen.getByText('BreadcrumbList')).toBeTruthy();

		// Security scorecard
		expect(screen.getByRole('heading', { name: /Security Header Scorecard/ })).toBeTruthy();
		fireEvent.click(screen.getByRole('button', { name: /Missing ↗/ }));
		expect(onIssueSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'sec-csp' }));
	});

	it('gracefully renders v2.2.0 reports without page.seo snapshots and renders rich v2.3.0 /demo snapshots', () => {
		const legacyReport: UnifiedReport = {
			...demoReport,
			version: '2.2.0',
			pages: demoReport.pages.map((page) => {
				const copy = { ...page };
				delete copy.seo;
				delete copy.securityHeaders;
				return copy;
			})
		};
		const { rerender } = render(
			<SeoPreviewPanel
				report={legacyReport}
				sourceUrlMode="label"
				activePage={legacyReport.pages[0]?.id ?? null}
				onSelectPage={vi.fn()}
				onIssueSelect={vi.fn()}
			/>
		);
		expect(screen.getByRole('heading', { name: /Google Search Snippet/ })).toBeTruthy();
		expect(screen.getByRole('heading', { name: /Social Share Card/ })).toBeTruthy();
		expect(screen.getByText('Derived from URL (v2.2 report)')).toBeTruthy();

		rerender(
			<SeoPreviewPanel
				report={demoReport}
				sourceUrlMode="label"
				activePage={demoReport.pages[1]?.id ?? null}
				onSelectPage={vi.fn()}
				onIssueSelect={vi.fn()}
			/>
		);
		expect(screen.queryByText('Derived from URL (v2.2 report)')).toBeNull();
		expect(screen.getByText('No Googlebot exclusion detected')).toBeTruthy();
		expect(screen.getByText('SoftwareApplication')).toBeTruthy();
	});
});

describe('suggestAccessibleColors', () => {
	it('finds nearest passing AA and AAA foreground hex colors while preserving hue', () => {
		const suggestions = suggestAccessibleColors('#b4b4b4', '#ffffff', 4.5);
		expect(suggestions).not.toBeNull();
		expect(suggestions?.aa).not.toBeNull();
		expect(suggestions?.aaa).not.toBeNull();

		const aaRatio = contrastRatioFromStrings(suggestions!.aa!.hex, '#ffffff');
		const aaaRatio = contrastRatioFromStrings(suggestions!.aaa!.hex, '#ffffff');
		expect(aaRatio).toBeGreaterThanOrEqual(4.5);
		expect(aaaRatio).toBeGreaterThanOrEqual(7.0);

		// Also works on dark backgrounds by lightening
		const darkBg = suggestAccessibleColors('#4b5563', '#111827', 4.5);
		expect(darkBg?.aa).not.toBeNull();
		expect(contrastRatioFromStrings(darkBg!.aa!.hex, '#111827')).toBeGreaterThanOrEqual(4.5);
	});
});

describe('IssueDetailModal Phase 4 upgrades', () => {
	it('renders unlocked Verify this fix, DOM context, structured scannerData, code fixes, and Copy as Markdown', async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal('navigator', { clipboard: { writeText } });

		const onVerify = vi.fn();
		const linkIssue = makeIssue({
			id: 'broken-link-1',
			scanner: 'link-checker',
			ruleId: 'link-checker-redirect-chains',
			category: 'links',
			severity: 'moderate',
			title: 'Excessive Redirect Chains',
			description: 'Link hops across multiple redirects.',
			occurrences: [
				{
					selector: '#legacy-docs',
					html: '<a id="legacy-docs" href="https://example.com/old">Docs</a>',
					contextHtml:
						'<nav><a id="legacy-docs" href="https://example.com/old">Docs</a> <!-- TARGET --></nav>',
					ancestorPath: 'body > header > nav > a#legacy-docs'
				}
			],
			scannerData: {
				links: [
					{
						url: 'https://example.com/old',
						status: 301,
						chain: [
							'https://example.com/old',
							'https://example.com/v1/docs',
							'https://example.com/docs'
						]
					}
				]
			}
		});

		const { rerender } = render(
			<IssueDetailModal
				issue={linkIssue}
				page={null}
				issues={[linkIssue]}
				screenshots={[]}
				onClose={vi.fn()}
				onVerify={onVerify}
			/>
		);

		// Unlocked verification button on link-checker issue
		fireEvent.click(screen.getByRole('button', { name: 'Verify this fix' }));
		expect(onVerify).toHaveBeenCalledOnce();

		// Domain-native metadata bar (replaces "Not WCAG-mapped")
		expect(screen.queryByText('Not WCAG-mapped')).toBeNull();
		expect(screen.getByText('HTTP & Crawlability')).toBeTruthy();

		// Single-item occurrence is consolidated into Evidence (no redundant Occurrence tab)
		expect(screen.queryByRole('tab', { name: /^Occurrence/ })).toBeNull();
		fireEvent.click(screen.getByRole('tab', { name: 'Evidence' }));
		expect(screen.getByText('body > header > nav > a#legacy-docs')).toBeTruthy();
		expect(screen.getByText(/DOM context/)).toBeTruthy();
		expect(screen.getByLabelText('Redirect chain')).toBeTruthy();
		expect(screen.getByText('https://example.com/v1/docs')).toBeTruthy();

		// Copy as Markdown
		fireEvent.click(screen.getByRole('button', { name: /Copy as Markdown/ }));
		await waitFor(() => {
			expect(writeText).toHaveBeenCalledOnce();
			expect(screen.getByRole('button', { name: /Copied!/ })).toBeTruthy();
		});
		const copiedText = writeText.mock.calls[0]?.[0] as string;
		expect(copiedText).toContain('## [MODERATE] Excessive Redirect Chains');
		expect(copiedText).toContain('#legacy-docs');

		// Security header tabbed snippets & evidence card
		const secIssue = makeIssue({
			id: 'sec-1',
			scanner: 'security-headers',
			ruleId: 'security-headers-missing-content-security-policy',
			severity: 'serious',
			title: 'Missing Content Security Policy',
			occurrences: [],
			scannerData: {
				headerName: 'content-security-policy',
				cookies: [{ name: 'sid', issues: ['Missing Secure flag'] }]
			}
		});
		rerender(
			<IssueDetailModal
				issue={secIssue}
				page={null}
				issues={[secIssue]}
				screenshots={[]}
				onClose={vi.fn()}
			/>
		);
		expect(screen.getByText('OWASP / MDN HTTP Header')).toBeTruthy();
		expect(screen.getByRole('tab', { name: 'Nginx' })).toBeTruthy();
		fireEvent.click(screen.getByRole('tab', { name: 'Caddy' }));
		expect(screen.getByText(/header Content-Security-Policy/)).toBeTruthy();

		fireEvent.click(screen.getByRole('tab', { name: 'Evidence' }));
		expect(screen.getByText(/Missing Secure flag/)).toBeTruthy();
	});
});

describe('Expanded filterIssues, IssueKind & VisualReviewPanel fallback', () => {
	it('matches selectors, HTML, howToFix, and scannerData primitives in filterIssues', () => {
		expect(filterIssues(demoReport.issues, { query: '#signup-email' })).toHaveLength(1);
		expect(filterIssues(demoReport.issues, { query: '#careers-link' })).toHaveLength(2);
		expect(filterIssues(demoReport.issues, { query: '404' }).length).toBeGreaterThanOrEqual(2);
		expect(
			filterIssues(demoReport.issues, { query: 'Content-Security-Policy' }).length
		).toBeGreaterThan(0);

		expect(filterIssues(demoReport.issues, { domain: 'links' })).toHaveLength(1);
		expect(formatCategoryLabel('wcag2a')).toBe('Accessibility (WCAG A)');
		expect(formatCategoryLabel('security-headers')).toBe('Security Headers');
	});

	it('classifies origin-scoped issues as origin and selector-less link-checker URLs as url', () => {
		expect(
			getIssueKind(
				makeIssue({
					scanner: 'security-headers',
					scope: 'origin',
					occurrences: []
				})
			)
		).toBe('origin');

		expect(
			getIssueKind(
				makeIssue({
					scanner: 'link-checker',
					ruleId: 'link-checker-broken',
					occurrences: [
						{
							html: 'https://example.com/missing',
							elementId: 'issue-1-el-0'
						}
					]
				})
			)
		).toBe('url');
	});

	it('auto-selects Page-level tab in VisualReviewPanel when a page has 0 pinned findings', () => {
		const pageOnlyReport: UnifiedReport = {
			...demoReport,
			pages: [
				{
					id: 'p-nopins',
					url: 'https://example.com/',
					path: '/',
					issueCount: 1,
					durationMs: 50
				}
			],
			issues: [
				makeIssue({
					id: 'hdr-1',
					scanner: 'security-headers',
					ruleId: 'security-headers-missing-hsts',
					title: 'Missing HSTS Header',
					pageId: 'p-nopins',
					occurrences: []
				})
			]
		};

		render(
			<VisualReviewPanel
				report={pageOnlyReport}
				screenshots={[]}
				activeScanner={null}
				activePage="p-nopins"
				getReviewVerdict={() => null}
				onSelectPage={vi.fn()}
				onIssueSelect={vi.fn()}
			/>
		);

		const pageLevelTab = screen.getByRole('tab', { name: /^Page-level/ });
		expect(pageLevelTab.getAttribute('aria-selected')).toBe('true');
		expect(screen.getByRole('button', { name: /Missing HSTS Header/ })).toBeTruthy();
	});

	it('balances FixTheseFirst so origin-wide headers do not monopolize top slots and supports PagesView Filter findings', () => {
		const pageA = demoReport.pages[0]!;
		const pageB = demoReport.pages[1]!;
		const originHeaders = ['csp', 'hsts', 'xfo', 'xcto'].flatMap((h) => [
			makeIssue({
				id: `${h}-a`,
				scanner: 'security-headers',
				ruleId: `security-headers-missing-${h}`,
				title: `Missing ${h.toUpperCase()}`,
				severity: 'serious',
				scope: 'origin',
				pageId: pageA.id,
				occurrences: []
			}),
			makeIssue({
				id: `${h}-b`,
				scanner: 'security-headers',
				ruleId: `security-headers-missing-${h}`,
				title: `Missing ${h.toUpperCase()}`,
				severity: 'serious',
				scope: 'origin',
				pageId: pageB.id,
				occurrences: []
			})
		]);
		const pageFindings = ['contrast', 'alt', 'broken'].map((r, i) =>
			makeIssue({
				id: `page-finding-${i}`,
				scanner: 'axe',
				ruleId: r,
				title: `Page finding ${r}`,
				severity: 'serious',
				pageId: pageA.id
			})
		);

		render(<FixTheseFirst issues={[...originHeaders, ...pageFindings]} onIssueSelect={vi.fn()} />);
		const buttons = screen.getAllByRole('button');
		expect(buttons).toHaveLength(5);
		// All 3 page-level serious findings appear instead of being crowded out by 4 multi-page headers
		expect(screen.getByText(/Page finding contrast/)).toBeTruthy();
		expect(screen.getByText(/Page finding alt/)).toBeTruthy();
		expect(screen.getByText(/Page finding broken/)).toBeTruthy();

		const onFilterPage = vi.fn();
		render(
			<PagesView
				report={demoReport}
				screenshots={[]}
				onSelectPage={vi.fn()}
				onFilterPage={onFilterPage}
			/>
		);
		const filterButtons = screen.getAllByRole('button', { name: /^Filter findings/ });
		expect(filterButtons.length).toBe(demoReport.pages.length);
		fireEvent.click(filterButtons[0]!);
		expect(onFilterPage).toHaveBeenCalledOnce();
	});

	it('navigates from area scores to Findings filtered by domain in ReportView', () => {
		const Stub = createRoutesStub([
			{
				path: '/demo',
				Component: () => (
					<ReportView
						sourceUrlMode="label"
						jobId="demo"
						report={demoReport}
						screenshots={[]}
						status="complete"
						error={null}
						toolbar={null}
						comparisonPanel={null}
						artifactsPanel={null}
					/>
				)
			}
		]);
		render(<Stub initialEntries={['/demo']} />);
		const domains = screen.getByRole('group', { name: 'Domain sub-scores' });
		fireEvent.click(within(domains).getByRole('button', { name: /Links/ }));
		expect(screen.getByRole('tab', { name: /Findings/ }).getAttribute('aria-selected')).toBe(
			'true'
		);
		expect(screen.getByText('Broken link (HTTP 404)')).toBeTruthy();
	});
});
