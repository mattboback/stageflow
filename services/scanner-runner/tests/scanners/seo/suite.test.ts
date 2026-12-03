import type { BrowserContext, Page } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
	Provenance,
	ScanContext,
	ScannerConfig,
	ScannerLogger
} from '../../../src/core/types';
import { SEOScanner } from '../../../src/scanners/seo';
import {
	isPathAllowedByRobots,
	parseRobotsTxt,
	validateAndParseSitemapXml,
	validateLlmsTxt
} from '../../../src/scanners/seo/checks/crawler-files';
import type { PageSEOData } from '../../../src/scanners/seo/types';

vi.mock('../../../src/core/page-settle', () => ({
	waitForPageSettled: vi.fn().mockResolvedValue(undefined)
}));

const createMockLogger = (): ScannerLogger => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn()
});

const baseConfig: ScannerConfig = {
	jobId: 'seo-suite-job',
	provenancePath: '/tmp/provenance.json',
	resultsDir: '/tmp/results',
	scannerName: 'seo',
	concurrency: 2,
	maxRetries: 1,
	browser: {
		headless: true,
		args: [],
		defaultViewport: { width: 1280, height: 720 },
		deviceScaleFactor: 1,
		defaultTimeout: 30_000,
		pageLoadTimeout: 15_000
	}
};

function makeExtractedDom(overrides: Partial<PageSEOData>, url: string): PageSEOData {
	return {
		title: 'Unique Page Title Suitable For Search Engines',
		description:
			'Unique meta description summarizing the content of this page with ideal character length for snippets.',
		canonical: url,
		robots: null,
		googlebot: null,
		bingbot: null,
		metaRobotsTags: [],
		canonicalTags: [{ href: url, inHead: true, source: 'html', selector: 'head > link' }],
		hreflangTags: [],
		structuredDataBlocks: [
			{
				raw: '{"@context":"https://schema.org","@type":"WebSite","name":"Site","url":"http://localhost:8080"}',
				parsed: {
					'@context': 'https://schema.org',
					'@type': 'WebSite',
					name: 'Site',
					url: 'http://localhost:8080'
				},
				selector: 'head > script',
				html: '<script type="application/ld+json">...</script>'
			}
		],
		viewport: 'width=device-width, initial-scale=1',
		charset: 'utf-8',
		language: 'en',
		headings: [{ level: 1, text: 'Unique H1', selector: 'h1', html: '<h1>Unique H1</h1>' }],
		images: [],
		links: [
			{
				href: '/',
				resolvedUrl: 'http://localhost:8080/',
				text: 'Home Page',
				isInternal: true,
				hasNofollow: false,
				selector: 'nav > a',
				html: '<a href="/">Home Page</a>'
			}
		],
		ogTags: {
			'og:title': 'OG Title',
			'og:description': 'OG Desc',
			'og:image': 'http://localhost:8080/og.png',
			'og:url': url,
			'og:type': 'website'
		},
		twitterTags: {
			'twitter:card': 'summary_large_image'
		},
		structuredData: [
			{
				'@context': 'https://schema.org',
				'@type': 'WebSite',
				name: 'Site',
				url: 'http://localhost:8080'
			}
		],
		wordCount: 350,
		url,
		...overrides
	};
}

function makeScanContext(url: string, pageId: string, domData: PageSEOData): ScanContext {
	const page = {
		url: vi.fn().mockReturnValue(url),
		evaluate: vi.fn().mockResolvedValue(domData)
	} as unknown as Page;

	return {
		page,
		context: {} as BrowserContext,
		pageEntry: { id: pageId, url, path: new URL(url).pathname },
		resultsDir: '/tmp/results',
		config: baseConfig,
		logger: createMockLogger(),
		targetValidationPolicy: { allowedOrigins: ['http://localhost:8080'] },
		navigationResponse: {
			status: 200,
			url,
			headers: {},
			redirectChain: []
		}
	};
}

describe('SEO cross-page, canonical probes, and crawler-file checks', () => {
	const originalFetch = globalThis.fetch;
	const originalScanPurpose = process.env.SCAN_PURPOSE;
	const originalAllowPrivate = process.env.ALLOW_PRIVATE_TARGETS;

	beforeEach(() => {
		process.env.ALLOW_PRIVATE_TARGETS = 'true';
		delete process.env.SCAN_PURPOSE;
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		if (originalScanPurpose === undefined) {
			delete process.env.SCAN_PURPOSE;
		} else {
			process.env.SCAN_PURPOSE = originalScanPurpose;
		}
		if (originalAllowPrivate === undefined) {
			delete process.env.ALLOW_PRIVATE_TARGETS;
		} else {
			process.env.ALLOW_PRIVATE_TARGETS = originalAllowPrivate;
		}
	});

	it('parses robots.txt, XML sitemaps, and llms.txt accurately', () => {
		const robots = parseRobotsTxt(
			`User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n\nSitemap: https://example.com/sitemap.xml`
		);
		expect(robots.syntaxErrors).toEqual([]);
		expect(robots.sitemaps).toEqual(['https://example.com/sitemap.xml']);
		expect(isPathAllowedByRobots('/pricing', 'googlebot', robots.groups)).toBe(true);
		expect(isPathAllowedByRobots('/pricing', 'GPTBot', robots.groups)).toBe(false);

		const validXml = validateAndParseSitemapXml(
			`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>https://example.com/</loc><lastmod>2026-02-15</lastmod></url>\n</urlset>`
		);
		expect(validXml.valid).toBe(true);
		expect(validXml.urls).toEqual(['https://example.com/']);

		const badDateXml = validateAndParseSitemapXml(
			`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/</loc><lastmod>2026-02-31</lastmod></url></urlset>`
		);
		expect(badDateXml.valid).toBe(false);
		expect(badDateXml.errors.join(' ')).toContain('lastmod');

		expect(
			validateLlmsTxt(
				'# StageFlow\n\n> Automated web quality platform\n\n- [Docs](https://stageflow.org/docs)'
			)
		).toEqual([]);
		expect(validateLlmsTxt('Just plain text without heading or summary')).toHaveLength(2);
	});

	it('emits PageSEOSnapshot, detects cross-page duplicates while ignoring canonical aliases, and checks crawler files', async () => {
		globalThis.fetch = vi.fn().mockImplementation((rawUrl: string) => {
			if (rawUrl.endsWith('/robots.txt')) {
				return Promise.resolve(
					new Response('User-agent: *\nAllow: /\nUser-agent: ClaudeBot\nDisallow: /', {
						status: 200,
						headers: { 'content-type': 'text/plain' }
					})
				);
			}
			if (rawUrl.endsWith('/sitemap.xml')) {
				return Promise.resolve(
					new Response(
						`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>http://localhost:8080/</loc></url>
</urlset>`,
						{ status: 200, headers: { 'content-type': 'application/xml' } }
					)
				);
			}
			if (rawUrl.endsWith('/llms.txt')) {
				return Promise.resolve(new Response('Not found', { status: 404 }));
			}
			if (rawUrl.endsWith('/og.png')) {
				return Promise.resolve(
					new Response('', { status: 200, headers: { 'content-type': 'image/png' } })
				);
			}
			return Promise.resolve(new Response('', { status: 200 }));
		});

		const scanner = new SEOScanner();
		const homeUrl = 'http://localhost:8080/';
		const aliasUrl = 'http://localhost:8080/?utm_source=newsletter';
		const orphanUrl = 'http://localhost:8080/orphan';

		const homeData = makeExtractedDom(
			{
				title: 'Shared Brand Title Across Distinct Pages',
				headings: [{ level: 1, text: 'Welcome Home' }],
				hreflangTags: [
					{ hreflang: 'en', href: homeUrl },
					{ hreflang: 'es', href: orphanUrl },
					{ hreflang: 'x-default', href: homeUrl }
				]
			},
			homeUrl
		);
		// Alias points canonical to homeUrl: must NOT trigger duplicate-title with homeUrl alone!
		const aliasData = makeExtractedDom(
			{
				title: 'Unique Alias Title Actually Canonicalized To Home',
				canonical: homeUrl,
				canonicalTags: [{ href: homeUrl, inHead: true, source: 'html' }]
			},
			aliasUrl
		);
		// Orphan page has its OWN canonical AND duplicates homeUrl's title, and omits hreflang return link!
		const orphanData = makeExtractedDom(
			{
				title: 'Shared Brand Title Across Distinct Pages',
				headings: [{ level: 1, text: 'Orphan Heading' }],
				hreflangTags: []
			},
			orphanUrl
		);

		const p1 = await scanner.scanPage(makeScanContext(homeUrl, 'page-a', homeData));
		const p2 = await scanner.scanPage(makeScanContext(aliasUrl, 'page-b', aliasData));
		const p3 = await scanner.scanPage(makeScanContext(orphanUrl, 'page-c', orphanData));

		expect(p1.seo).toMatchObject({
			title: 'Shared Brand Title Across Distinct Pages',
			wordCount: 350,
			structuredDataTypes: ['WebSite'],
			internalLinks: 1,
			externalLinks: 0
		});

		const provenance: Provenance = {
			version: '1.0.0',
			job_id: 'seo-suite-job',
			base_url: 'http://localhost:8080',
			mode: 'live',
			pages: [
				{ id: 'page-a', url: homeUrl, path: '/' },
				{ id: 'page-b', url: aliasUrl, path: '/' },
				{ id: 'page-c', url: orphanUrl, path: '/orphan' }
			]
		};

		const finalized = await scanner.finalizePageResults(provenance, [p1, p2, p3]);
		const anchor = finalized[0]!; // http://localhost:8080/ is lexicographically smallest
		const orphan = finalized[2]!;

		// Cross-page checks
		expect(anchor.issues.some((i) => i.id === 'seo-duplicate-title')).toBe(true);
		expect(orphan.issues.some((i) => i.id === 'seo-duplicate-title')).toBe(true);
		expect(orphan.issues.some((i) => i.id === 'seo-orphan-page')).toBe(true);
		expect(anchor.issues.some((i) => i.id === 'seo-hreflang-missing-return-link')).toBe(true);

		// Origin crawler-file checks anchored to page-a with scope: 'origin'
		const missingSitemapDirective = anchor.issues.find(
			(i) => i.id === 'seo-robots-missing-sitemap'
		);
		expect(missingSitemapDirective?.scope).toBe('origin');

		const dirtySitemap = anchor.issues.find((i) => i.id === 'seo-sitemap-dirty-urls');
		expect(dirtySitemap?.scope).toBe('origin');
		expect(dirtySitemap?.description).toContain('http://localhost:8080/orphan');

		const llmsIssue = anchor.issues.find((i) => i.id === 'seo-llms-txt');
		expect(llmsIssue?.severity).toBe('info');
		expect(llmsIssue?.scope).toBe('origin');

		const aiIssue = anchor.issues.find((i) => i.id === 'seo-ai-crawler-blocked');
		expect(aiIssue?.severity).toBe('info');
		expect(aiIssue?.description).toContain('ClaudeBot');
	});

	it('marks cross-page rules as incomplete when SCAN_PURPOSE=verification or < 2 pages, and detects canonical loops', async () => {
		process.env.SCAN_PURPOSE = 'verification';

		globalThis.fetch = vi.fn().mockImplementation((rawUrl: string) => {
			if (rawUrl === 'http://localhost:8080/target-b') {
				return Promise.resolve(
					new Response(
						'<!doctype html><html><head><link rel="canonical" href="http://localhost:8080/page-a"></head><body></body></html>',
						{ status: 200, headers: { 'content-type': 'text/html' } }
					)
				);
			}
			return Promise.resolve(new Response('', { status: 404 }));
		});

		const scanner = new SEOScanner();
		const pageAUrl = 'http://localhost:8080/page-a';
		const domA = makeExtractedDom(
			{
				canonical: 'http://localhost:8080/target-b',
				canonicalTags: [{ href: 'http://localhost:8080/target-b', inHead: true, source: 'html' }]
			},
			pageAUrl
		);

		const pA = await scanner.scanPage(makeScanContext(pageAUrl, 'page-a', domA));
		const provenance: Provenance = {
			version: '1.0.0',
			job_id: 'verify-job',
			base_url: 'http://localhost:8080',
			mode: 'live',
			pages: [{ id: 'page-a', url: pageAUrl, path: '/page-a' }]
		};

		const finalized = await scanner.finalizePageResults(provenance, [pA]);
		const rules = finalized[0]!.rules ?? [];

		expect(rules.find((r) => r.ruleId === 'seo-duplicate-title')?.outcome).toBe('incomplete');
		expect(rules.find((r) => r.ruleId === 'seo-orphan-page')?.outcome).toBe('incomplete');

		const loopIssue = finalized[0]!.issues.find((i) => i.id === 'seo-canonical-target-unhealthy');
		expect(loopIssue).toBeDefined();
		expect(loopIssue?.description).toContain('canonical loop');
	});
});
