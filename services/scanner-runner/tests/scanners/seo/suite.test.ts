import { type Browser, type BrowserContext, chromium, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
	Provenance,
	ScanContext,
	ScannerConfig,
	ScannerLogger
} from '../../../src/core/types';
import { SEOScanner } from '../../../src/scanners/seo';
import { extractSEOData } from '../../../src/scanners/seo/extract';
import {
	extractLlmsMarkdownLinks,
	isPathAllowedByRobots,
	parseRobotsTxt,
	validateAndParseSitemapXml,
	validateLlmsTxt
} from '../../../src/scanners/seo/checks/crawler-files';
import type { PageSEOData } from '../../../src/scanners/seo/types';

vi.mock('../../../src/core/page-settle', () => ({
	waitForPageSettled: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('node:dns/promises', () => ({
	lookup: vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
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
	let browser: Browser;
	const originalFetch = globalThis.fetch;
	const originalScanPurpose = process.env.SCAN_PURPOSE;
	const originalAllowPrivate = process.env.ALLOW_PRIVATE_TARGETS;

	beforeAll(async () => {
		browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
	});

	afterAll(async () => {
		await browser.close();
	});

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

	it('detects origin-canonicalization (multi-hop, 302, split-host), trailing-slash inconsistency, internal-link-redirects, serp-site-icon, and llms.txt link/coverage issues', async () => {
		const baseOrigin = 'https://www.acme.example';
		globalThis.fetch = vi.fn().mockImplementation((rawUrl: string) => {
			// Origin canonicalization variants:
			// 1) http://acme.example/ -> 302 -> https://acme.example/ -> 301 -> https://www.acme.example/ (2 hops + 302!)
			if (rawUrl === 'http://acme.example/') {
				return Promise.resolve(
					new Response('', {
						status: 302,
						headers: { location: 'https://acme.example/' }
					})
				);
			}
			// 2) Both https://acme.example/ AND https://www.acme.example/ return 200 OK (split-host!)
			if (rawUrl === 'https://acme.example/') {
				return Promise.resolve(new Response('', { status: 200 }));
			}
			if (rawUrl === 'http://www.acme.example/') {
				return Promise.resolve(
					new Response('', {
						status: 302,
						headers: { location: 'http://acme.example/' }
					})
				);
			}
			if (rawUrl === 'https://www.acme.example/') {
				return Promise.resolve(new Response('', { status: 200 }));
			}

			if (rawUrl === `${baseOrigin}/robots.txt`) {
				return Promise.resolve(
					new Response(
						`User-agent: *\nAllow: /\nDisallow: /icons/\nSitemap: ${baseOrigin}/sitemap.xml`,
						{ status: 200, headers: { 'content-type': 'text/plain' } }
					)
				);
			}
			if (rawUrl === `${baseOrigin}/sitemap.xml`) {
				return Promise.resolve(
					new Response(
						`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${baseOrigin}/</loc></url>
  <url><loc>${baseOrigin}/about/</loc></url>
  <url><loc>${baseOrigin}/services</loc></url>
  <url><loc>${baseOrigin}/work</loc></url>
  <url><loc>${baseOrigin}/privacy</loc></url>
</urlset>`,
						{ status: 200, headers: { 'content-type': 'application/xml' } }
					)
				);
			}
			if (rawUrl === `${baseOrigin}/llms.txt`) {
				const md = [
					'# Acme Systems',
					'',
					'> Enterprise integration specialists.',
					'',
					'```markdown',
					'- [Ignored Fence Link](https://www.acme.example/fenced-404)',
					'```',
					'',
					`- [Home](${baseOrigin}/)`,
					`- [Services](${baseOrigin}/services#missing-anchor)`,
					`- [Work](${baseOrigin}/work)`,
					`- [About](${baseOrigin}/about/)`,
					`- [Dead Page](${baseOrigin}/dead-doc)`,
					`- [Hidden Draft](${baseOrigin}/draft-landing)`,
					`- [Sitemap](${baseOrigin}/sitemap.xml)`
				].join('\n');
				return Promise.resolve(
					new Response(md, { status: 200, headers: { 'content-type': 'text/markdown' } })
				);
			}
			if (rawUrl === `${baseOrigin}/dead-doc`) {
				return Promise.resolve(new Response('Not found', { status: 404 }));
			}
			if (rawUrl === `${baseOrigin}/draft-landing`) {
				return Promise.resolve(
					new Response(
						'<!doctype html><html><head><meta name="robots" content="noindex"></head><body></body></html>',
						{ status: 200, headers: { 'content-type': 'text/html' } }
					)
				);
			}
			if (rawUrl === `${baseOrigin}/icons/favicon-16.png`) {
				return Promise.resolve(
					new Response('png', { status: 200, headers: { 'content-type': 'image/png' } })
				);
			}
			if (rawUrl.endsWith('/og.png')) {
				return Promise.resolve(
					new Response('png', { status: 200, headers: { 'content-type': 'image/png' } })
				);
			}
			return Promise.resolve(new Response('', { status: 200 }));
		});

		expect(
			extractLlmsMarkdownLinks(
				'# T\n```md\n[Skip](https://a.test/skip)\n```\n- [Keep](https://a.test/keep)'
			)
		).toEqual([{ label: 'Keep', target: 'https://a.test/keep' }]);

		const scanner = new SEOScanner();
		scanner.setSharedLinkCache(
			new Map([
				[
					`${baseOrigin}/cached-old\n`,
					Promise.resolve({
						url: `${baseOrigin}/cached-old`,
						status: 200,
						error: null,
						redirects: [`${baseOrigin}/work`],
						responseTime: 12
					})
				]
			])
		);

		const homeUrl = `${baseOrigin}/`;
		const aboutUrl = `${baseOrigin}/about/`; // trailing-slash canonical!
		const servicesUrl = `${baseOrigin}/services`; // non-trailing-slash canonical!
		const workUrl = `${baseOrigin}/work`;
		const privacyUrl = `${baseOrigin}/privacy`; // depth-1 privacy page omitted from /llms.txt!
		const legacyUrl = `${baseOrigin}/old-contact`;

		const homeDom = makeExtractedDom(
			{
				title: 'Acme Systems Commercial Integration Home',
				headings: [{ level: 1, text: 'Acme Systems Home' }],
				ogTags: {
					'og:title': 'Acme',
					'og:description': 'Acme Desc',
					'og:image': `${baseOrigin}/og.png`,
					'og:image:width': '1200',
					'og:image:height': '630',
					'og:image:alt': 'Acme card',
					'og:url': homeUrl,
					'og:type': 'website'
				},
				icons: [
					{
						rel: 'icon',
						href: '/icons/favicon-16.png',
						sizes: '16x16',
						type: 'image/png',
						selector: 'head > link[rel="icon"]'
					}
				],
				links: [
					{
						href: '/about', // opposite trailing slash of /about/
						resolvedUrl: `${baseOrigin}/about`,
						text: 'About Us',
						isInternal: true,
						hasNofollow: false,
						selector: '#nav-about',
						html: '<a id="nav-about" href="/about">About Us</a>'
					},
					{
						href: '/services/', // opposite trailing slash of /services
						resolvedUrl: `${baseOrigin}/services/`,
						text: 'Our Services',
						isInternal: true,
						hasNofollow: false,
						selector: '#nav-services',
						html: '<a id="nav-services" href="/services/">Our Services</a>'
					},
					{
						href: '/old-contact', // scanned page that redirects to /work
						resolvedUrl: legacyUrl,
						text: 'Legacy Contact',
						isInternal: true,
						hasNofollow: false,
						selector: '#nav-legacy',
						html: '<a id="nav-legacy" href="/old-contact">Legacy Contact</a>'
					},
					{
						href: '/cached-old', // sharedLinkCache redirect
						resolvedUrl: `${baseOrigin}/cached-old`,
						text: 'Cached Redirect',
						isInternal: true,
						hasNofollow: false,
						selector: '#nav-cached',
						html: '<a id="nav-cached" href="/cached-old">Cached Redirect</a>'
					},
					{
						href: '/privacy',
						resolvedUrl: privacyUrl,
						text: 'Privacy Policy',
						isInternal: true,
						hasNofollow: false,
						selector: '#nav-privacy',
						html: '<a id="nav-privacy" href="/privacy">Privacy Policy</a>'
					}
				]
			},
			homeUrl
		);

		const aboutDom = makeExtractedDom(
			{
				title: 'About Acme Systems Integration Specialists',
				description:
					'Learn about Acme Systems engineering history, certifications, and regional service teams across North America.',
				headings: [{ level: 1, text: 'About Acme' }],
				canonical: aboutUrl,
				canonicalTags: [{ href: aboutUrl, inHead: true, source: 'html' }],
				ogTags: { ...homeDom.ogTags, 'og:url': aboutUrl }
			},
			aboutUrl
		);

		const servicesDom = makeExtractedDom(
			{
				title: 'Commercial Integration Services by Acme Systems',
				description:
					'Full-lifecycle commercial integration, installation, monitoring, and preventative maintenance packages.',
				headings: [{ level: 1, text: 'Commercial Services' }],
				canonical: servicesUrl,
				canonicalTags: [{ href: servicesUrl, inHead: true, source: 'html' }],
				anchorIds: ['overview', 'packages'],
				ogTags: { ...homeDom.ogTags, 'og:url': servicesUrl }
			},
			servicesUrl
		);

		const workDom = makeExtractedDom(
			{
				title: 'Case Studies & Completed Projects | Acme Systems',
				description:
					'Recent enterprise installations, case studies, and client deployments delivered by Acme Systems engineers.',
				headings: [{ level: 1, text: 'Completed Projects' }],
				canonical: workUrl,
				canonicalTags: [{ href: workUrl, inHead: true, source: 'html' }],
				ogTags: { ...homeDom.ogTags, 'og:url': workUrl }
			},
			workUrl
		);

		const privacyDom = makeExtractedDom(
			{
				title: 'Privacy Policy & Data Handling | Acme Systems',
				description:
					'How Acme Systems collects, protects, and processes customer and visitor information across our services.',
				headings: [{ level: 1, text: 'Privacy Policy' }],
				canonical: privacyUrl,
				canonicalTags: [{ href: privacyUrl, inHead: true, source: 'html' }],
				ogTags: { ...homeDom.ogTags, 'og:url': privacyUrl }
			},
			privacyUrl
		);

		const legacyDom = makeExtractedDom(
			{
				title: 'Legacy Redirected Page | Acme Systems Integration',
				description:
					'Legacy page description that redirected during navigation to the updated work portfolio destination.',
				headings: [{ level: 1, text: 'Legacy Page' }],
				canonical: workUrl,
				canonicalTags: [{ href: workUrl, inHead: true, source: 'html' }],
				redirectChain: [legacyUrl],
				ogTags: { ...homeDom.ogTags, 'og:url': workUrl }
			},
			legacyUrl
		);

		const pHome = await scanner.scanPage(makeScanContext(homeUrl, 'p-home', homeDom));
		const pAbout = await scanner.scanPage(makeScanContext(aboutUrl, 'p-about', aboutDom));
		const pServices = await scanner.scanPage(
			makeScanContext(servicesUrl, 'p-services', servicesDom)
		);
		const pWork = await scanner.scanPage(makeScanContext(workUrl, 'p-work', workDom));
		const pPrivacy = await scanner.scanPage(makeScanContext(privacyUrl, 'p-privacy', privacyDom));
		const legacyCtx = makeScanContext(legacyUrl, 'p-legacy', legacyDom);
		(legacyCtx.page.url as ReturnType<typeof vi.fn>).mockReturnValue(workUrl);
		legacyCtx.navigationResponse = {
			status: 200,
			url: workUrl,
			headers: {},
			redirectChain: [legacyUrl]
		};
		const pLegacy = await scanner.scanPage(legacyCtx);

		const provenance: Provenance = {
			version: '1.0.0',
			job_id: 'seo-new-rules-job',
			base_url: baseOrigin,
			mode: 'live',
			pages: [
				{ id: 'p-home', url: homeUrl, path: '/' },
				{ id: 'p-about', url: aboutUrl, path: '/about/' },
				{ id: 'p-services', url: servicesUrl, path: '/services' },
				{ id: 'p-work', url: workUrl, path: '/work' },
				{ id: 'p-privacy', url: privacyUrl, path: '/privacy' },
				{ id: 'p-legacy', url: legacyUrl, path: '/old-contact' }
			]
		};

		const finalized = await scanner.finalizePageResults(provenance, [
			pHome,
			pAbout,
			pServices,
			pWork,
			pPrivacy,
			pLegacy
		]);
		const anchor = finalized[0]!;
		const byId = new Map(anchor.issues.map((i) => [i.id, i]));

		// 1. seo-origin-canonicalization
		const originCanon = byId.get('seo-origin-canonicalization');
		expect(originCanon?.severity).toBe('serious');
		expect(originCanon?.scope).toBe('origin');
		expect(originCanon?.description).toContain('302');
		expect(originCanon?.description).toContain('split-host');
		expect(originCanon?.description).toContain('2 redirect hops');

		// 2. seo-trailing-slash-consistency
		const slashIssue = byId.get('seo-trailing-slash-consistency');
		expect(slashIssue?.severity).toBe('minor');
		expect(slashIssue?.scope).toBe('origin');
		expect(slashIssue?.description).toContain('mix trailing-slash');
		expect(slashIssue?.description).toContain('opposite trailing-slash');

		// 3. seo-internal-link-redirects
		const redirectLinksIssue = byId.get('seo-internal-link-redirects');
		expect(redirectLinksIssue?.severity).toBe('minor');
		expect(redirectLinksIssue?.scope).toBe('element');
		const redirMeta = redirectLinksIssue?.metadata?.redirectingLinks as { href: string }[];
		expect(redirMeta.map((r) => r.href)).toEqual(
			expect.arrayContaining(['/about', '/old-contact', '/cached-old'])
		);

		// 4. seo-serp-site-icon
		const iconIssue = byId.get('seo-serp-site-icon');
		expect(iconIssue?.severity).toBe('moderate');
		expect(iconIssue?.scope).toBe('origin');
		expect(iconIssue?.description).toContain('16x16');
		expect(iconIssue?.description).toContain('blocked by robots.txt');

		// 5. seo-llms-txt-links-and-coverage
		const llmsCov = byId.get('seo-llms-txt-links-and-coverage');
		expect(llmsCov?.severity).toBe('minor');
		expect(llmsCov?.scope).toBe('origin');
		expect(llmsCov?.description).toContain('sitemap.xml');
		expect(llmsCov?.description).toContain('dead-doc');
		expect(llmsCov?.description).toContain('noindex');
		expect(llmsCov?.description).toContain('missing-anchor');
		expect(llmsCov?.description).toContain('/privacy');
	});

	it('extracts icons, anchorIds, htmlByteLength, contentEncoding, and hasNavigationHeaders from a real Playwright page', async () => {
		const ctx = await browser.newContext();
		const page = await ctx.newPage();
		try {
			await page.setContent(`<!doctype html>
<html lang="en">
<head>
  <title>Real DOM Extraction Test Page Title For SEO</title>
  <link rel="icon" href="/favicon-48.png" sizes="48x48" type="image/png">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">
  <link rel="manifest" href="/site.webmanifest">
  <meta property="og:image" content="https://example.com/card.png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="Card preview">
</head>
<body>
  <section id="pricing-tiers"><h1>Pricing</h1></section>
  <a name="legacy-anchor"></a>
</body>
</html>`);

			const noHeadersData = await extractSEOData(page, 'https://example.com/pricing');
			expect(noHeadersData.hasNavigationHeaders).toBe(false);
			expect(noHeadersData.contentEncoding).toBeNull();
			expect(noHeadersData.htmlByteLength).toBeGreaterThan(200);
			expect(noHeadersData.anchorIds).toEqual(
				expect.arrayContaining(['pricing-tiers', 'legacy-anchor'])
			);
			expect(noHeadersData.icons).toHaveLength(3);
			expect(noHeadersData.icons?.[0]).toMatchObject({
				rel: 'icon',
				href: '/favicon-48.png',
				sizes: '48x48',
				type: 'image/png'
			});

			const withHeadersData = await extractSEOData(page, 'https://example.com/pricing', {
				navigationResponse: {
					status: 200,
					url: 'https://example.com/pricing',
					headers: { 'Content-Encoding': 'BR', 'Content-Type': 'text/html' },
					redirectChain: []
				}
			});
			expect(withHeadersData.hasNavigationHeaders).toBe(true);
			expect(withHeadersData.contentEncoding).toBe('br');
		} finally {
			await ctx.close();
		}
	});
});
