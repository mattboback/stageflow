import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
	Provenance,
	ScanContext,
	ScannerConfig,
	ScannerLogger
} from '../../../src/core/types';
import type { LinkCheckResult } from '../../../src/scanners/link-checker/types';
import { SitemapSEOScanner } from '../../../src/scanners/sitemap-seo';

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
	jobId: 'sitemap-seo-test',
	provenancePath: '/tmp/provenance.json',
	resultsDir: '/tmp/results',
	scannerName: 'sitemap-seo',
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

function makeContext(page: Page, pageId: string, url: string, status = 200): ScanContext {
	return {
		page,
		context: page.context(),
		pageEntry: { id: pageId, url, path: new URL(url).pathname },
		resultsDir: '/tmp/results',
		config: baseConfig,
		logger: createMockLogger(),
		navigationResponse: {
			status,
			url,
			headers: {},
			redirectChain: []
		}
	};
}

describe('SitemapSEOScanner', () => {
	let browser: Browser;
	const originalFetch = globalThis.fetch;
	const originalAllowPrivate = process.env.ALLOW_PRIVATE_TARGETS;

	beforeAll(async () => {
		browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
	});

	beforeEach(() => {
		process.env.ALLOW_PRIVATE_TARGETS = 'true';
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		if (originalAllowPrivate === undefined) {
			delete process.env.ALLOW_PRIVATE_TARGETS;
		} else {
			process.env.ALLOW_PRIVATE_TARGETS = originalAllowPrivate;
		}
	});

	afterAll(async () => {
		await browser.close();
	});

	it('detects deprecated <priority>/<changefreq>, uniform boilerplate <lastmod> (>= 8 entries), unhealthy <loc> URLs, coverage gaps, and broken/HTML-fallback <image:loc> entries', async () => {
		const origin = 'http://localhost:8080';
		const uniformDate = '2026-03-01T12:00:00Z';

		// 8 <url> entries all sharing the exact same uniform boilerplate <lastmod>,
		// plus <priority> & <changefreq>, an unscanned 404 URL, a 301 redirecting URL,
		// a robots-disallowed URL, and <image:image> extensions (one broken HTML fallback + empty <image:title>)!
		const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
  <url>
    <loc>${origin}/</loc>
    <lastmod>${uniformDate}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
    <image:image>
      <image:loc>${origin}/img/valid.webp</image:loc>
    </image:image>
    <image:image>
      <image:loc>${origin}/img/spa-fallback.webp</image:loc>
      <image:title></image:title>
    </image:image>
  </url>
  <url><loc>${origin}/p2</loc><lastmod>${uniformDate}</lastmod><priority>0.8</priority></url>
  <url><loc>${origin}/p3</loc><lastmod>${uniformDate}</lastmod></url>
  <url><loc>${origin}/p4</loc><lastmod>${uniformDate}</lastmod></url>
  <url><loc>${origin}/p5</loc><lastmod>${uniformDate}</lastmod></url>
  <url><loc>${origin}/private-admin</loc><lastmod>${uniformDate}</lastmod></url>
  <url><loc>${origin}/old-redirect</loc><lastmod>${uniformDate}</lastmod></url>
  <url><loc>${origin}/cached-broken</loc><lastmod>${uniformDate}</lastmod></url>
</urlset>`;

		globalThis.fetch = vi.fn().mockImplementation((rawUrl: string) => {
			if (rawUrl === `${origin}/robots.txt`) {
				return Promise.resolve(
					new Response(`User-agent: *\nDisallow: /private-admin\nSitemap: ${origin}/sitemap.xml`, {
						status: 200,
						headers: { 'content-type': 'text/plain' }
					})
				);
			}
			if (rawUrl === `${origin}/sitemap.xml`) {
				return Promise.resolve(
					new Response(sitemapXml, {
						status: 200,
						headers: { 'content-type': 'application/xml' }
					})
				);
			}
			if (rawUrl === `${origin}/old-redirect`) {
				return Promise.resolve(
					new Response('', {
						status: 301,
						headers: { location: `${origin}/p2` }
					})
				);
			}
			if (rawUrl === `${origin}/img/valid.webp`) {
				return Promise.resolve(
					new Response('', {
						status: 200,
						headers: { 'content-type': 'image/webp' }
					})
				);
			}
			if (rawUrl === `${origin}/img/spa-fallback.webp`) {
				return Promise.resolve(
					new Response('<!doctype html><html></html>', {
						status: 200,
						headers: { 'content-type': 'text/html; charset=utf-8' }
					})
				);
			}
			return Promise.resolve(
				new Response('<!doctype html><html><head></head><body>ok</body></html>', {
					status: 200,
					headers: { 'content-type': 'text/html' }
				})
			);
		});

		const ctx = await browser.newContext();
		const homePage = await ctx.newPage();
		const missingFromSitemapPage = await ctx.newPage();

		try {
			await homePage.setContent(
				`<!doctype html><html><head><link rel="canonical" href="${origin}/"></head><body><h1>Home</h1></body></html>`
			);
			await missingFromSitemapPage.setContent(
				`<!doctype html><html><head><link rel="canonical" href="${origin}/services/new-service"></head><body><h1>New Service</h1></body></html>`
			);

			const sharedCache = new Map<string, Promise<LinkCheckResult>>();
			sharedCache.set(
				`${origin}/cached-broken\n`,
				Promise.resolve({
					url: `${origin}/cached-broken`,
					status: 404,
					error: null,
					redirects: [],
					responseTime: 5
				})
			);

			const scanner = new SitemapSEOScanner();
			scanner.setSharedLinkCache(sharedCache);

			const r1 = await scanner.scanPage(makeContext(homePage, 'p-home', `${origin}/`), {
				skipSettle: true
			});
			const r2 = await scanner.scanPage(
				makeContext(missingFromSitemapPage, 'p-new', `${origin}/services/new-service`),
				{ skipSettle: true }
			);

			const provenance: Provenance = {
				version: '1.0.0',
				job_id: 'sitemap-audit-job',
				base_url: origin,
				mode: 'live',
				pages: [
					{ id: 'p-home', url: `${origin}/`, path: '/' },
					{
						id: 'p-new',
						url: `${origin}/services/new-service`,
						path: '/services/new-service'
					}
				]
			};

			const finalized = await scanner.finalizePageResults(provenance, [r1, r2]);
			const anchor = finalized[0]!; // http://localhost:8080/ is lexicographically smallest
			const byRule = new Map(anchor.issues.map((i) => [i.id, i]));

			// xml-validity passed
			expect(anchor.rules?.find((r) => r.ruleId === 'sitemap-seo-xml-validity')?.outcome).toBe(
				'pass'
			);

			// 1. deprecated-directives (info)
			const deprecated = byRule.get('sitemap-seo-deprecated-directives');
			expect(deprecated?.severity).toBe('info');
			expect(deprecated?.scope).toBe('origin');
			expect(deprecated?.metadata?.priorityCount).toBe(2);
			expect(deprecated?.metadata?.changefreqCount).toBe(1);

			// 2. lastmod-quality (minor) — uniform boilerplate across 8 entries!
			const lastmod = byRule.get('sitemap-seo-lastmod-quality');
			expect(lastmod?.severity).toBe('minor');
			expect(lastmod?.metadata?.isUniformBoilerplate).toBe(true);
			expect(lastmod?.metadata?.uniformLastmodValue).toBe(uniformDate);

			// 3. url-health (serious) — robots-blocked, 301 redirect, and sharedLinkCache 404!
			const urlHealth = byRule.get('sitemap-seo-url-health');
			expect(urlHealth?.severity).toBe('serious');
			expect(urlHealth?.description).toContain('private-admin');
			expect(urlHealth?.description).toContain('old-redirect');
			expect(urlHealth?.description).toContain('cached-broken');

			// 4. coverage-gaps (moderate) — /services/new-service missing from sitemap.xml!
			const coverage = byRule.get('sitemap-seo-coverage-gaps');
			expect(coverage?.severity).toBe('moderate');
			expect(coverage?.description).toContain(`${origin}/services/new-service`);

			// 5. image-entries (moderate) — empty <image:title> + text/html SPA fallback on /img/spa-fallback.webp!
			const imgEntries = byRule.get('sitemap-seo-image-entries');
			expect(imgEntries?.severity).toBe('moderate');
			expect(imgEntries?.description).toContain('empty <image:title>');
			expect(imgEntries?.description).toContain('spa-fallback.webp');
		} finally {
			await ctx.close();
		}
	});

	it('flags malformed / missing sitemaps in live mode and skips cleanly in static mode when /sitemap.xml is 404', async () => {
		const origin = 'http://localhost:8080';
		globalThis.fetch = vi.fn().mockResolvedValue(new Response('Not found', { status: 404 }));

		const ctx = await browser.newContext();
		const page = await ctx.newPage();
		try {
			await page.setContent(
				'<!doctype html><html><head></head><body><h1>Static</h1></body></html>'
			);

			// 1. Static mode + 404 /sitemap.xml -> all rules inapplicable, 0 issues!
			const staticScanner = new SitemapSEOScanner();
			const staticPage = await staticScanner.scanPage(makeContext(page, 'p1', `${origin}/`), {
				skipSettle: true
			});
			const staticFinal = await staticScanner.finalizePageResults(
				{
					version: '1.0.0',
					job_id: 'static-job',
					base_url: origin,
					mode: 'static',
					pages: [{ id: 'p1', url: `${origin}/`, path: '/' }]
				},
				[staticPage]
			);
			expect(staticFinal[0]!.issues).toEqual([]);
			expect(staticFinal[0]!.rules?.every((r) => r.outcome === 'inapplicable')).toBe(true);

			// 2. Live mode + 404 /sitemap.xml -> fails sitemap-seo-xml-validity (serious)!
			const liveScanner = new SitemapSEOScanner();
			const livePage = await liveScanner.scanPage(makeContext(page, 'p1', `${origin}/`), {
				skipSettle: true
			});
			const liveFinal = await liveScanner.finalizePageResults(
				{
					version: '1.0.0',
					job_id: 'live-job',
					base_url: origin,
					mode: 'live',
					pages: [{ id: 'p1', url: `${origin}/`, path: '/' }]
				},
				[livePage]
			);
			expect(liveFinal[0]!.issues).toHaveLength(1);
			expect(liveFinal[0]!.issues[0]?.id).toBe('sitemap-seo-xml-validity');
			expect(liveFinal[0]!.issues[0]?.severity).toBe('serious');
		} finally {
			await ctx.close();
		}
	});
});
