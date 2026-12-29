import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { createRoutesStub } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	SCANNER_META,
	computeCategoryScores,
	domainForIssue,
	filterIssues,
	formatCategoryLabel,
	hasSeoPreviewSection,
	isSeoScanner,
	scannerLabel
} from '../../lib/report';
import { buildImportedCliRun } from '../../lib/cli-report-import';
import type { PortableAudit } from '../../lib/portable-audit';
import type { LocalProject } from '../../lib/projects';
import { createReviewContext } from '../../lib/report/review-context';
import { createReviewVerdictStore } from '../../lib/report/review-verdict-store';
import { buildVerificationRequest, verificationUnavailableReason } from '../../lib/verification';
import type { IssueDetail, PageSummary, UnifiedReport } from '../../lib/types/unified-report';
import { OfflineAudit } from '../../offline/OfflineAudit';
import Home from '../../routes/home';
import Playground from '../../routes/playground';
import { IssueDetailModal } from './IssueDetailModal';
import { IssueFilterSidebar } from './IssueFilterSidebar';
import { LighthouseSummary } from './LighthouseSummary';
import { ReportSectionNav } from './ReportSectionNav';
import { SeoPreviewPanel } from './SeoPreviewPanel';

const demoReport = JSON.parse(
	readFileSync(path.resolve(process.cwd(), 'public/demo/report.json'), 'utf8')
) as UnifiedReport;

afterEach(() => {
	vi.restoreAllMocks();
});

function makeIssue(overrides: Partial<IssueDetail> = {}): IssueDetail {
	return {
		id: 'seo-ext-1',
		scanner: 'marketing-seo',
		ruleId: 'marketing-seo-title-pixel-width',
		severity: 'moderate',
		title: 'Title exceeds Google SERP pixel width',
		description: 'Title truncates in Google desktop search results.',
		pageId: 'page-1',
		pageUrl: 'https://example.com/services/plumbing',
		elementCount: 1,
		occurrences: [],
		...overrides
	};
}

describe('9-scanner identity, verification, homepage & playground', () => {
	it('defines all 9 scanners in SCANNER_META in strict alphabetical order and identifies the 5 SEO scanners', () => {
		expect(Object.keys(SCANNER_META)).toEqual([
			'axe',
			'content-seo',
			'lighthouse',
			'link-checker',
			'marketing-seo',
			'schema-seo',
			'security-headers',
			'seo',
			'sitemap-seo'
		]);

		expect(scannerLabel('content-seo')).toBe('Content & Link Graph SEO');
		expect(scannerLabel('marketing-seo')).toBe('Local & Marketing SEO');
		expect(scannerLabel('schema-seo')).toBe('Rich Results & Schema');
		expect(scannerLabel('sitemap-seo')).toBe('Sitemap & Image SEO');
		expect(SCANNER_META.lighthouse?.description).toBe(
			'Core Web Vitals performance, accessibility, SEO, and best-practices audits'
		);

		expect(isSeoScanner('seo')).toBe(true);
		expect(isSeoScanner('content-seo')).toBe(true);
		expect(isSeoScanner('marketing-seo')).toBe(true);
		expect(isSeoScanner('schema-seo')).toBe(true);
		expect(isSeoScanner('sitemap-seo')).toBe(true);
		expect(isSeoScanner('lighthouse')).toBe(false);
		expect(isSeoScanner('axe')).toBe(false);
	});

	it('allows targeted verification for content-seo, marketing-seo, schema-seo, and sitemap-seo findings', () => {
		for (const scannerId of [
			'content-seo',
			'marketing-seo',
			'schema-seo',
			'sitemap-seo'
		] as const) {
			const issue = makeIssue({
				id: `${scannerId}-finding`,
				scanner: scannerId,
				ruleId: `${scannerId}-rule`,
				pageId: 'p1',
				pageUrl: 'https://example.com/'
			});
			const report: UnifiedReport = {
				...demoReport,
				meta: {
					jobId: 'src-job',
					scanContext: {
						expectedPages: ['p1'],
						identityScope: 'path',
						scannerConfigFingerprints: { [scannerId]: 'fp-1' },
						scannerConfigurations: { [scannerId]: {} },
						pageConfigFingerprints: { p1: 'page-fp' },
						verificationEligiblePages: { p1: true },
						viewport: { width: 1280, height: 720 },
						purpose: 'full',
						authenticated: false,
						inputType: 'urls'
					}
				},
				scanners: [
					{
						id: scannerId,
						status: 'success',
						toolVersion: '1.0.0',
						pages: [{ pageId: 'p1', status: 'success', finalUrl: 'https://example.com/' }]
					}
				],
				pages: [
					{
						id: 'p1',
						url: 'https://example.com/',
						path: '/',
						issueCount: 1,
						durationMs: 100
					}
				],
				issues: [issue]
			};

			expect(verificationUnavailableReason(report, issue)).toBeNull();
			const req = buildVerificationRequest(report, issue, 'verify-job-1');
			expect(req.issue.scanner).toBe(scannerId);
		}
	});

	it('matches all 9 default scanners in CLI report import when project scanner list is empty', async () => {
		const allNineIds = Object.keys(SCANNER_META);
		const report: UnifiedReport = {
			...demoReport,
			meta: {
				jobId: 'cli-9-job',
				profile: 'production',
				scanContext: {
					expectedPages: ['p1'],
					identityScope: 'path',
					scannerConfigFingerprints: Object.fromEntries(allNineIds.map((id) => [id, 'fp'])),
					scannerConfigurations: Object.fromEntries(allNineIds.map((id) => [id, {}])),
					verificationEligiblePages: { p1: true },
					viewport: { width: 1280, height: 720 },
					purpose: 'full',
					authenticated: false,
					inputType: 'urls'
				}
			},
			pages: [{ id: 'p1', url: 'https://example.com/', path: '/', issueCount: 0, durationMs: 50 }],
			scanners: allNineIds.map((id) => ({ id, status: 'success' as const })),
			issues: []
		};
		const project: LocalProject = {
			id: 'proj-9',
			name: 'Nine Scanners Project',
			schemaVersion: 1,
			createdAt: '2026-01-01T00:00:00Z',
			updatedAt: '2026-01-01T00:00:00Z',
			configuration: {
				urls: ['https://example.com/'],
				scanners: [],
				browser: 'chromium',
				highlightStyle: 'solid',
				profile: 'production'
			}
		};
		const imported = await buildImportedCliRun(project, report);
		expect(imported.jobId).toBe('cli-9-job');
	});

	it('renders Nine scanners heading on Home and groups SEO scanners cleanly on Playground', async () => {
		const HomeStub = createRoutesStub([{ path: '/', Component: Home }]);
		const { unmount } = render(<HomeStub initialEntries={['/']} />);
		expect(screen.getByRole('heading', { name: 'Nine scanners, one merged report' })).toBeTruthy();
		expect(screen.getByRole('heading', { name: 'Content & Link Graph SEO' })).toBeTruthy();
		expect(screen.getByRole('heading', { name: 'Local & Marketing SEO' })).toBeTruthy();
		expect(screen.getByRole('heading', { name: 'Rich Results & Schema' })).toBeTruthy();
		expect(screen.getByRole('heading', { name: 'Sitemap & Image SEO' })).toBeTruthy();
		unmount();

		vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(
				JSON.stringify({
					scanners: Object.entries(SCANNER_META).map(([id, meta]) => ({
						id,
						name: meta.label,
						version: '1.0.0',
						description: meta.description,
						categories: [isSeoScanner(id) ? 'seo' : 'accessibility'],
						aliases: [],
						enabled: true,
						builtIn: true,
						capabilities: { estimatedTimePerPage: 2000 }
					})),
					categories: ['accessibility', 'seo']
				}),
				{ status: 200 }
			)
		);

		const PlaygroundStub = createRoutesStub([{ path: '/playground', Component: Playground }]);
		render(<PlaygroundStub initialEntries={['/playground']} />);
		await screen.findByText('9 scanners enabled');
		expect(
			screen.getByRole('heading', { name: /Search, Rich Results & Sitemap SEO/ })
		).toBeTruthy();
		expect(screen.getByRole('checkbox', { name: /Content & Link Graph SEO/ })).toBeTruthy();
		expect(screen.getByText('Content & Link Graph')).toBeTruthy();
		expect(screen.getByRole('checkbox', { name: /Local & Marketing SEO/ })).toBeTruthy();
		expect(screen.getByRole('checkbox', { name: /Rich Results & Schema/ })).toBeTruthy();
		expect(screen.getByRole('checkbox', { name: /Sitemap & Image SEO/ })).toBeTruthy();
	});
});

describe('Core Web Vitals visualization in LighthouseSummary & SeoPreviewPanel', () => {
	it('renders worst-page Core Web Vitals ratings across pages in LighthouseSummary', () => {
		const pages: PageSummary[] = [
			{
				id: 'fast-home',
				url: 'https://example.com/',
				path: '/',
				issueCount: 0,
				durationMs: 90,
				coreWebVitals: {
					lcpMs: 1800,
					cls: 0.04,
					tbtMs: 120,
					fcpMs: 1100,
					ttfbMs: 320
				}
			},
			{
				id: 'slow-pricing',
				url: 'https://example.com/pricing',
				path: '/pricing',
				issueCount: 2,
				durationMs: 240,
				coreWebVitals: {
					lcpMs: 4300, // Poor (> 4000ms)
					cls: 0.18, // Needs Improvement (<= 0.25)
					tbtMs: 180, // Good (<= 200ms)
					fcpMs: 2400, // Needs Improvement (<= 3000ms)
					ttfbMs: 1950 // Poor (> 1800ms)
				}
			}
		];

		render(
			<LighthouseSummary
				categories={[{ id: 'performance', title: 'Performance', avgScore: 0.64 }]}
				pages={pages}
			/>
		);

		expect(screen.getByRole('heading', { name: 'Core Web Vitals' })).toBeTruthy();
		expect(screen.getByText(/Worst-page lab metrics across 2 scanned pages/)).toBeTruthy();

		const list = screen.getByRole('list', { name: 'Core Web Vitals metrics' });
		const cards = within(list).getAllByRole('listitem');
		expect(cards).toHaveLength(5);

		expect(cards[0]?.textContent).toContain('LCP');
		expect(cards[0]?.textContent).toContain('4.3 s');
		expect(cards[0]?.textContent).toContain('Poor');

		expect(cards[1]?.textContent).toContain('CLS');
		expect(cards[1]?.textContent).toContain('0.18');
		expect(cards[1]?.textContent).toContain('Needs Improvement');

		expect(cards[2]?.textContent).toContain('TBT');
		expect(cards[2]?.textContent).toContain('180 ms');
		expect(cards[2]?.textContent).toContain('Good');

		expect(cards[3]?.textContent).toContain('FCP');
		expect(cards[3]?.textContent).toContain('2.4 s');
		expect(cards[3]?.textContent).toContain('Needs Improvement');

		expect(cards[4]?.textContent).toContain('TTFB');
		expect(cards[4]?.textContent).toContain('1,950 ms');
		expect(cards[4]?.textContent).toContain('Poor');
	});

	it('renders per-page Core Web Vitals, seo-robots-* issues, and origin-scoped content-seo findings across pages in SeoPreviewPanel', () => {
		const homePage: PageSummary = {
			id: 'page-home',
			url: 'https://example.com/',
			path: '/',
			issueCount: 2,
			durationMs: 100
		};
		const page: PageSummary = {
			id: 'page-local',
			url: 'https://example.com/austin-plumbing',
			path: '/austin-plumbing',
			issueCount: 4,
			durationMs: 150,
			coreWebVitals: {
				lcpMs: 2100,
				cls: 0.05,
				tbtMs: 140,
				fcpMs: 1200,
				ttfbMs: 410
			}
		};

		const marketingSerp = makeIssue({
			id: 'mkt-serp',
			scanner: 'marketing-seo',
			ruleId: 'marketing-seo-title-pixel-truncation',
			pageId: page.id,
			pageUrl: page.url,
			title: 'Title exceeds SERP pixel budget',
			scannerData: { pixelWidth: 642, maxRecommendedPx: 580 }
		});
		const marketingSocial = makeIssue({
			id: 'mkt-og',
			scanner: 'marketing-seo',
			ruleId: 'marketing-seo-duplicate-og-image',
			category: 'social',
			pageId: page.id,
			pageUrl: page.url,
			title: 'Duplicate og:image shared across landing pages'
		});
		const schemaFinding = makeIssue({
			id: 'schema-1',
			scanner: 'schema-seo',
			ruleId: 'schema-seo-localbusiness-missing-fields',
			pageId: page.id,
			pageUrl: page.url,
			title: 'LocalBusiness missing required address',
			scannerData: { '@type': 'LocalBusiness' }
		});
		const sitemapFinding = makeIssue({
			id: 'sitemap-1',
			scanner: 'sitemap-seo',
			ruleId: 'sitemap-seo-broken-image-loc',
			scope: 'origin',
			pageId: homePage.id,
			pageUrl: homePage.url,
			title: 'Broken <image:loc> URL in sitemap.xml'
		});
		const contentOriginFinding = makeIssue({
			id: 'content-nap-1',
			scanner: 'content-seo',
			ruleId: 'content-seo-nap-inconsistency',
			scope: 'origin',
			pageId: homePage.id,
			pageUrl: homePage.url,
			title: 'Inconsistent business phone numbers across scanned pages'
		});
		const robotsBuiltInFinding = makeIssue({
			id: 'seo-robots-1',
			scanner: 'seo',
			ruleId: 'seo-robots-missing-sitemap',
			scope: 'origin',
			pageId: homePage.id,
			pageUrl: homePage.url,
			title: 'robots.txt does not declare a Sitemap directive'
		});

		const report: UnifiedReport = {
			...demoReport,
			scanners: [
				{ id: 'seo', status: 'success' },
				{ id: 'content-seo', status: 'success' },
				{ id: 'marketing-seo', status: 'success' },
				{ id: 'schema-seo', status: 'success' },
				{ id: 'sitemap-seo', status: 'success' }
			],
			pages: [homePage, page],
			issues: [
				marketingSerp,
				marketingSocial,
				schemaFinding,
				sitemapFinding,
				{
					...robotsBuiltInFinding,
					id: 'other-site',
					pageId: 'page-other',
					pageUrl: 'https://other.example/',
					title: 'Other site robots'
				},
				contentOriginFinding,
				robotsBuiltInFinding
			]
		};

		expect(hasSeoPreviewSection(report)).toBe(true);

		const onIssueSelect = vi.fn();
		const Stub = createRoutesStub([
			{
				path: '/report',
				Component: () => (
					<>
						<ReportSectionNav report={report} section="seo" onSectionChange={vi.fn()} />
						<SeoPreviewPanel
							report={report}
							activePage={page.id}
							onSelectPage={vi.fn()}
							onIssueSelect={onIssueSelect}
						/>
					</>
				)
			}
		]);
		render(<Stub initialEntries={['/report']} />);

		expect(screen.getByRole('tab', { name: 'SEO & Previews' })).toBeTruthy();
		expect(screen.getByRole('heading', { name: 'Core Web Vitals' })).toBeTruthy();
		expect(screen.getByText('2.1 s')).toBeTruthy();

		// Marketing SERP pixel pill, social duplicate og:image, Schema.org type + issue, and Sitemap issue
		expect(screen.getByRole('button', { name: 'SERP width: 642px / 580px ↗' })).toBeTruthy();
		expect(
			screen.getAllByText('Duplicate og:image shared across landing pages').length
		).toBeGreaterThan(0);
		expect(screen.getByText('LocalBusiness')).toBeTruthy();
		expect(screen.getAllByText('LocalBusiness missing required address').length).toBeGreaterThan(0);
		expect(screen.getByRole('button', { name: 'sitemap.xml (1) ↗' })).toBeTruthy();
		expect(screen.getAllByText('Broken <image:loc> URL in sitemap.xml').length).toBeGreaterThan(0);

		// Built-in seo-robots-* issue surfaces in Crawler & Sitemap Files even without Lighthouse
		expect(screen.queryByText('Other site robots')).toBeNull();
		const robotsBtn = screen.getByRole('button', { name: 'robots.txt issue ↗' });
		expect(robotsBtn).toBeTruthy();
		fireEvent.click(robotsBtn);
		expect(onIssueSelect).toHaveBeenCalledWith(robotsBuiltInFinding);

		// Origin-scoped content-seo finding on page-home still appears when page-local is selected
		expect(
			screen.getByText('Inconsistent business phone numbers across scanned pages')
		).toBeTruthy();
		expect(screen.getByText('Content & Link Graph SEO')).toBeTruthy();
	});
});

describe('Domain sub-scores, filters & structured evidence cards for new scanners', () => {
	it('maps new SEO scanners to seo and Lighthouse performance findings to performance', () => {
		expect(domainForIssue({ scanner: 'content-seo', category: 'link-graph' })).toBe('seo');
		expect(domainForIssue({ scanner: 'content-seo', category: 'eeat' })).toBe('seo');
		expect(domainForIssue({ scanner: 'marketing-seo', category: 'serp' })).toBe('seo');
		expect(domainForIssue({ scanner: 'schema-seo', category: 'structured-data' })).toBe('seo');
		expect(domainForIssue({ scanner: 'sitemap-seo', category: 'sitemap' })).toBe('seo');
		expect(domainForIssue({ scanner: 'lighthouse', category: 'performance' })).toBe('performance');

		expect(formatCategoryLabel('content-seo')).toBe('Content & Link Graph SEO');
		expect(formatCategoryLabel('link-graph')).toBe('Internal Link Graph');
		expect(formatCategoryLabel('eeat')).toBe('Trust & Authority (E-E-A-T)');
		expect(formatCategoryLabel('authority')).toBe('Trust & Authority');

		const perfIssue = makeIssue({
			id: 'lh-lcp',
			scanner: 'lighthouse',
			ruleId: 'largest-contentful-paint',
			category: 'performance',
			severity: 'serious',
			pageId: demoReport.pages[0]!.id
		});
		const mktIssue = makeIssue({
			id: 'mkt-1',
			scanner: 'marketing-seo',
			pageId: demoReport.pages[0]!.id
		});

		expect(filterIssues([perfIssue, mktIssue], { domain: 'performance' })).toEqual([perfIssue]);
		expect(filterIssues([perfIssue, mktIssue], { domain: 'seo' })).toEqual([mktIssue]);

		const perfSummary: UnifiedReport['summary'] = {
			...demoReport.summary,
			lighthouseCategories: [
				...(demoReport.summary.lighthouseCategories ?? []),
				{ id: 'performance', title: 'Performance', avgScore: 0.72 }
			]
		};
		delete perfSummary.categoryScores;
		const perfAssessment = { ...demoReport.assessment! };
		delete perfAssessment.categoryScores;
		const reportWithPerf: UnifiedReport = {
			...demoReport,
			summary: perfSummary,
			assessment: perfAssessment,
			issues: [...demoReport.issues, perfIssue, mktIssue]
		};
		const scores = computeCategoryScores(reportWithPerf);
		expect(
			scores.some((item) => item.category === 'performance' && item.label === 'Performance')
		).toBe(true);

		const onDomainChange = vi.fn();
		render(
			<IssueFilterSidebar
				scanners={reportWithPerf.scanners}
				pages={reportWithPerf.pages}
				categories={['performance', 'seo']}
				activeScanner={null}
				activeSeverity={null}
				activePage={null}
				activeCategory={null}
				activeDomain={null}
				searchQuery=""
				totalCount={2}
				filteredCount={2}
				onScannerChange={vi.fn()}
				onSeverityChange={vi.fn()}
				onPageChange={vi.fn()}
				onCategoryChange={vi.fn()}
				onDomainChange={onDomainChange}
				onSearchChange={vi.fn()}
				onClear={vi.fn()}
			/>
		);
		fireEvent.change(screen.getByLabelText('Filter by domain'), {
			target: { value: 'performance' }
		});
		expect(onDomainChange).toHaveBeenCalledWith('performance');
	});

	it('renders standard labels and structured scannerData evidence for marketing-seo, schema-seo, sitemap-seo, and lighthouse performance', () => {
		const marketingIssue = makeIssue({
			id: 'ev-mkt',
			scanner: 'marketing-seo',
			ruleId: 'marketing-seo-conversion-audit',
			title: 'Local SERP & conversion issues detected',
			scannerData: {
				pixelWidth: 660,
				maxRecommendedPx: 580,
				text: 'Emergency 24/7 Commercial & Residential Plumbing Repair Services in Austin Texas',
				displayedPhones: ['(512) 555-0199'],
				telPhones: ['+15125550100'],
				ogImage: 'https://example.com/shared-hero.jpg',
				peerUrls: ['https://example.com/dallas', 'https://example.com/houston'],
				missingSlugTokens: ['emergency', 'repair']
			}
		});

		const { rerender } = render(
			<IssueDetailModal
				issue={marketingIssue}
				page={null}
				issues={[marketingIssue]}
				screenshots={[]}
				onClose={vi.fn()}
			/>
		);

		expect(screen.getByText('Google SERP & Local Conversion')).toBeTruthy();
		fireEvent.click(screen.getByRole('tab', { name: 'Evidence' }));
		expect(screen.getByRole('meter', { name: 'SERP pixel width' })).toBeTruthy();
		expect(screen.getByText('660px')).toBeTruthy();
		expect(screen.getByText(/\+80px over limit/)).toBeTruthy();
		expect(screen.getByText('(512) 555-0199')).toBeTruthy();
		expect(screen.getByText('+15125550100')).toBeTruthy();
		expect(screen.getByText('https://example.com/dallas')).toBeTruthy();
		expect(screen.getByText('Missing slug token: emergency')).toBeTruthy();

		// schema-seo
		const schemaIssue = makeIssue({
			id: 'ev-schema',
			scanner: 'schema-seo',
			ruleId: 'schema-seo-rich-results',
			title: 'LocalBusiness entity has missing fields and unresolved @id references',
			scannerData: {
				'@type': 'LocalBusiness',
				'@id': 'https://example.com/#local-business',
				missingFields: ['address', 'telephone'],
				recommendedFields: ['priceRange', 'geo'],
				unresolvedIds: ['https://example.com/#missing-founder']
			}
		});

		rerender(
			<IssueDetailModal
				issue={schemaIssue}
				page={null}
				issues={[schemaIssue]}
				screenshots={[]}
				onClose={vi.fn()}
			/>
		);
		expect(screen.getByText('Google Rich Results / Schema.org')).toBeTruthy();
		fireEvent.click(screen.getByRole('tab', { name: 'Evidence' }));
		expect(screen.getByText('LocalBusiness')).toBeTruthy();
		expect(screen.getByText('https://example.com/#local-business')).toBeTruthy();
		expect(screen.getByText('Missing address')).toBeTruthy();
		expect(screen.getByText('Missing telephone')).toBeTruthy();
		expect(screen.getByText('Recommended: priceRange')).toBeTruthy();
		expect(screen.getByText('https://example.com/#missing-founder')).toBeTruthy();

		// sitemap-seo
		const sitemapIssue = makeIssue({
			id: 'ev-sitemap',
			scanner: 'sitemap-seo',
			ruleId: 'sitemap-seo-hygiene',
			scope: 'origin',
			title: 'Sitemap contains broken <image:loc> and deprecated tags',
			scannerData: {
				sitemapUrl: 'https://example.com/sitemap.xml',
				priorityCount: 18,
				changefreqCount: 18,
				uniformLastmod: '2026-01-01T00:00:00Z',
				uniformLastmodCount: 18,
				entries: [
					{
						loc: 'https://example.com/old-service',
						status: 404,
						error: 'Not Found'
					}
				],
				images: [
					{
						imageLoc: 'https://example.com/images/hero.jpg',
						loc: 'https://example.com/',
						status: 200,
						contentType: 'text/html'
					}
				]
			}
		});

		rerender(
			<IssueDetailModal
				issue={sitemapIssue}
				page={null}
				issues={[sitemapIssue]}
				screenshots={[]}
				onClose={vi.fn()}
			/>
		);
		expect(screen.getByText('Sitemaps.org & Google Image Sitemap')).toBeTruthy();
		fireEvent.click(screen.getByRole('tab', { name: 'Evidence' }));
		expect(screen.getByText('https://example.com/sitemap.xml')).toBeTruthy();
		expect(screen.getByText('<priority> tags: 18')).toBeTruthy();
		expect(screen.getByText('<changefreq> tags: 18')).toBeTruthy();
		expect(screen.getByText(/Uniform <lastmod>: 2026-01-01T00:00:00Z/)).toBeTruthy();
		expect(screen.getByText('https://example.com/old-service')).toBeTruthy();
		expect(screen.getByText('HTTP 200 · text/html')).toBeTruthy();

		// lighthouse performance standard label
		const lhPerfIssue = makeIssue({
			id: 'ev-lh-perf',
			scanner: 'lighthouse',
			ruleId: 'largest-contentful-paint',
			category: 'performance',
			title: 'Largest Contentful Paint element'
		});
		rerender(
			<IssueDetailModal
				issue={lhPerfIssue}
				page={null}
				issues={[lhPerfIssue]}
				screenshots={[]}
				onClose={vi.fn()}
			/>
		);
		expect(screen.getByText('Core Web Vitals / Performance')).toBeTruthy();

		// content-seo standard label & rich ContentSeoEvidence
		const contentIssue = makeIssue({
			id: 'ev-content-seo',
			scanner: 'content-seo',
			ruleId: 'content-seo-comprehensive-audit',
			category: 'content-seo',
			title: 'Content depth, link architecture, image weight & E-E-A-T findings',
			scannerData: {
				editorialWordCount: 145,
				totalWordCount: 380,
				minRecommendedWords: 350,
				maxSimilarityPct: 91,
				similarPages: [{ url: 'https://example.com/austin-plumbing-repair', similarityPct: 91 }],
				primaryKeywordStems: ['plumb', 'austin'],
				sharedKeywordStems: ['emerg', 'plumb'],
				competingPages: [
					{
						url: 'https://example.com/emergency-plumber-austin',
						overlapPct: 84,
						title: 'Emergency Plumber in Austin TX'
					}
				],
				crawlDepth: 4,
				maxRecommendedDepth: 3,
				shortestPath: [
					'https://example.com/',
					'https://example.com/services',
					'https://example.com/services/texas',
					'https://example.com/services/texas/austin',
					'https://example.com/services/texas/austin/drain'
				],
				incomingContextualLinks: 0,
				incomingChromeLinks: 2,
				commercialSignal: 'service-landing',
				flaggedImages: [
					{
						src: 'https://example.com/media/uncompressed-truck.png',
						byteWeight: 614400,
						naturalWidth: 2400,
						naturalHeight: 1600,
						displayWidth: 600,
						displayHeight: 400,
						reasons: ['Exceeds 350 KB budget', '4x oversized dimensions']
					}
				],
				missingTrustSignals: ['author-byline', 'privacy-policy'],
				phoneDiscrepancies: [
					{
						phone: '+15125550199',
						pages: ['https://example.com/contact'],
						expected: '+15125550100'
					}
				],
				emailDiscrepancies: [{ email: 'legacy@example.com', pages: ['https://example.com/about'] }]
			}
		});
		rerender(
			<IssueDetailModal
				issue={contentIssue}
				page={null}
				issues={[contentIssue]}
				screenshots={[]}
				onClose={vi.fn()}
			/>
		);
		expect(screen.getByText('Google Helpful Content, E-E-A-T & Link Architecture')).toBeTruthy();
		fireEvent.click(screen.getByRole('tab', { name: 'Evidence' }));
		expect(screen.getByRole('meter', { name: 'Editorial word depth' })).toBeTruthy();
		expect(screen.getByText('145')).toBeTruthy();
		expect(screen.getByText(/380 total words/)).toBeTruthy();
		expect(screen.getByText(/Min recommended: 350 words/)).toBeTruthy();
		expect(screen.getByText('91% similar')).toBeTruthy();
		expect(screen.getByText('https://example.com/austin-plumbing-repair')).toBeTruthy();
		expect(screen.getByText('Shared stem: emerg')).toBeTruthy();
		expect(screen.getByText('Primary stem: austin')).toBeTruthy();
		expect(screen.getByText('84% overlap')).toBeTruthy();
		expect(screen.getByText('Emergency Plumber in Austin TX')).toBeTruthy();
		expect(screen.getByText(/4 clicks/)).toBeTruthy();
		expect(screen.getByText('https://example.com/services/texas/austin/drain')).toBeTruthy();
		expect(screen.getByText('service-landing')).toBeTruthy();
		expect(screen.getByText('600 KB')).toBeTruthy();
		expect(screen.getByText('2400×1600 natural')).toBeTruthy();
		expect(screen.getByText('600×400 displayed')).toBeTruthy();
		expect(screen.getByText('Exceeds 350 KB budget · 4x oversized dimensions')).toBeTruthy();
		expect(screen.getByText('Missing author-byline')).toBeTruthy();
		expect(screen.getByText('Missing privacy-policy')).toBeTruthy();
		expect(screen.getByText('+15125550199')).toBeTruthy();
		expect(screen.getByText('legacy@example.com')).toBeTruthy();
	});

	it('prevents remote og:image requests inside OfflineAudit by passing sourceUrlMode="label"', async () => {
		const reportWithRemoteOg: UnifiedReport = {
			...demoReport,
			scanners: [{ id: 'seo', status: 'success' }],
			pages: [
				{
					id: 'p-offline',
					url: 'https://example.com/',
					path: '/',
					issueCount: 0,
					durationMs: 80,
					seo: {
						title: 'Offline Export Page',
						description: 'Self-contained portable audit snapshot.',
						ogTags: {
							'og:title': 'Offline Export Page',
							'og:image': 'https://cdn.example.com/remote-social.png'
						}
					}
				}
			],
			issues: []
		};
		const portable: PortableAudit = {
			schema: 'stageflow/portable-audit@v1',
			jobId: reportWithRemoteOg.meta.jobId,
			createdAt: '2026-10-01T12:00:00Z',
			report: reportWithRemoteOg,
			screenshots: [],
			missingArtifacts: [],
			reviews: {}
		};
		const context = await createReviewContext(reportWithRemoteOg, 'portable-audit');
		const store = createReviewVerdictStore(null, () => '2026-10-01T12:00:00Z', {});

		const { container } = render(
			<OfflineAudit
				audit={portable}
				assets={{ javascript: '', css: '' }}
				store={store}
				context={context}
			/>
		);

		fireEvent.click(screen.getByRole('tab', { name: 'SEO & Previews' }));
		expect(screen.getByText('External social image preview')).toBeTruthy();
		expect(
			container.querySelector('img[src="https://cdn.example.com/remote-social.png"]')
		).toBeNull();
	});

	it('gates remote HTTPS og:image behind opt-in preview with no-referrer and blocks HTTP images', () => {
		const httpsPage: PageSummary = {
			id: 'p-https',
			url: 'https://example.com/',
			path: '/',
			issueCount: 0,
			durationMs: 40,
			seo: {
				title: 'HTTPS OG',
				ogTags: { 'og:image': 'https://cdn.example.com/card.png' }
			}
		};
		const httpPage: PageSummary = {
			id: 'p-http',
			url: 'https://example.com/plain',
			path: '/plain',
			issueCount: 0,
			durationMs: 40,
			seo: {
				title: 'HTTP OG',
				ogTags: { 'og:image': 'http://cdn.example.com/card.png' }
			}
		};
		const rep: UnifiedReport = {
			...demoReport,
			scanners: [{ id: 'seo', status: 'success' }],
			pages: [httpsPage, httpPage],
			issues: []
		};
		const view = render(
			<SeoPreviewPanel
				report={rep}
				activePage={httpsPage.id}
				onSelectPage={vi.fn()}
				onIssueSelect={vi.fn()}
			/>
		);
		expect(view.container.querySelector('img[src="https://cdn.example.com/card.png"]')).toBeNull();
		fireEvent.click(screen.getByRole('button', { name: 'Load external preview' }));
		const img = view.container.querySelector('img[src="https://cdn.example.com/card.png"]');
		expect(img).toBeTruthy();
		expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer');

		view.rerender(
			<SeoPreviewPanel
				report={rep}
				activePage={httpPage.id}
				onSelectPage={vi.fn()}
				onIssueSelect={vi.fn()}
			/>
		);
		expect(screen.queryByRole('button', { name: 'Load external preview' })).toBeNull();
		expect(view.container.querySelector('img[src="http://cdn.example.com/card.png"]')).toBeNull();
	});
});
