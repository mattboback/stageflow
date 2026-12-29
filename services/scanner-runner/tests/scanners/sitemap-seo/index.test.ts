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
					new Response(
						`User-agent: *\nDisallow: /\nUser-agent: Googlebot\nDisallow: /private-admin\nSitemap: ${origin}/sitemap.xml`,
						{
							status: 200,
							headers: { 'content-type': 'text/plain' }
						}
					)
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
			expect(finalized[0]?.seo?.inSitemap).toBe(true);
			expect(finalized[1]?.seo).toMatchObject({ inSitemap: false, sitemapGap: true });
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
			expect(liveFinal[0]?.seo?.inSitemap).toBeUndefined();
			expect(liveFinal[0]?.seo?.coverageNotes?.[0]).toContain('incomplete');
			expect(liveFinal[0]!.issues).toHaveLength(1);
			expect(liveFinal[0]!.issues[0]?.id).toBe('sitemap-seo-xml-validity');
			expect(liveFinal[0]!.issues[0]?.severity).toBe('serious');
		} finally {
			await ctx.close();
		}
	});

	it('classifies timeouts/policy blocks as unverified rather than unhealthy, decompresses .xml.gz sitemaps, and matches redirected finalUrl for inSitemap', async () => {
		const { gzipSync } = await import('node:zlib');
		const origin = 'http://localhost:8080';
		const gzXml = gzipSync(
			Buffer.from(
				`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${origin}/final-dest</loc></url>
  <url><loc>${origin}/slow-timeout</loc></url>
  <url><loc>${origin}/broken-net</loc></url>
</urlset>`,
				'utf8'
			)
		);

		globalThis.fetch = vi.fn().mockImplementation((rawUrl: string) => {
			if (rawUrl === `${origin}/robots.txt`) {
				return Promise.resolve(
					new Response(`User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml.gz`, {
						status: 200,
						headers: { 'content-type': 'text/plain' }
					})
				);
			}
			if (rawUrl === `${origin}/sitemap.xml.gz`) {
				return Promise.resolve(
					new Response(gzXml, {
						status: 200,
						headers: { 'content-type': 'application/gzip' }
					})
				);
			}
			if (rawUrl === `${origin}/slow-timeout`) {
				const abortErr = new Error('The operation was aborted');
				abortErr.name = 'AbortError';
				return Promise.reject(abortErr);
			}
			if (rawUrl === `${origin}/broken-net`) {
				return Promise.reject(new Error('ECONNREFUSED'));
			}
			return Promise.resolve(new Response('<html></html>', { status: 200 }));
		});

		const ctx = await browser.newContext();
		const page = await ctx.newPage();
		try {
			await page.setContent(
				`<!doctype html><html><head><link rel="canonical" href="${origin}/final-dest"></head><body><h1>Dest</h1></body></html>`
			);
			vi.spyOn(page, 'url').mockReturnValue(`${origin}/final-dest`);

			const scanner = new SitemapSEOScanner();
			const scanCtx = makeContext(page, 'p-redir', `${origin}/entry-alias`);
			scanCtx.navigationResponse = {
				status: 200,
				url: `${origin}/final-dest`,
				headers: {},
				redirectChain: [`${origin}/entry-alias`]
			};

			const pageRes = await scanner.scanPage(scanCtx, { skipSettle: true });
			const finalized = await scanner.finalizePageResults(
				{
					version: '1.0.0',
					job_id: 'sitemap-hardening',
					base_url: origin,
					mode: 'live',
					pages: [{ id: 'p-redir', url: `${origin}/entry-alias`, path: '/entry-alias' }]
				},
				[pageRes]
			);

			// Matches inSitemap via redirected finalUrl
			expect(finalized[0]?.seo?.inSitemap).toBe(true);

			// /broken-net is unhealthy, /slow-timeout is NOT mislabeled unhealthy
			const urlHealth = finalized[0]?.issues.find((i) => i.id === 'sitemap-seo-url-health');
			expect(urlHealth).toBeDefined();
			expect(urlHealth?.description).toContain('broken-net');
			expect(urlHealth?.description).not.toContain('slow-timeout');
		} finally {
			await ctx.close();
		}
	});

	it('marks url-health incomplete when unscanned <loc> URLs exceed MAX_LOC_PROBES_PER_ORIGIN and flags incomplete coverage on >5 declared sitemaps or nested sitemapindex', async () => {
		const origin = 'http://localhost:8080';
		const fortyFiveLocs = Array.from(
			{ length: 45 },
			(_, idx) => `  <url><loc>${origin}/item-${idx}</loc></url>`
		).join('\n');
		const largeSitemapXml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${fortyFiveLocs}\n</urlset>`;

		const probedLocUrls: string[] = [];
		globalThis.fetch = vi.fn().mockImplementation((rawUrl: string) => {
			if (rawUrl === `${origin}/robots.txt`) {
				return Promise.resolve(
					new Response(
						[
							'User-agent: *',
							'Allow: /',
							`Sitemap: ${origin}/s1.xml`,
							`Sitemap: ${origin}/s2.xml`,
							`Sitemap: ${origin}/s3.xml`,
							`Sitemap: ${origin}/s4.xml`,
							`Sitemap: ${origin}/s5.xml`,
							`Sitemap: ${origin}/s6.xml`
						].join('\n'),
						{ status: 200, headers: { 'content-type': 'text/plain' } }
					)
				);
			}
			if (rawUrl === `${origin}/s1.xml`) {
				return Promise.resolve(
					new Response(largeSitemapXml, {
						status: 200,
						headers: { 'content-type': 'application/xml' }
					})
				);
			}
			if (rawUrl === `${origin}/s2.xml`) {
				return Promise.resolve(
					new Response(
						`<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>${origin}/nested-child.xml</loc></sitemap></sitemapindex>`,
						{ status: 200, headers: { 'content-type': 'application/xml' } }
					)
				);
			}
			if (rawUrl === `${origin}/nested-child.xml`) {
				return Promise.resolve(
					new Response(
						`<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>${origin}/too-deep.xml</loc></sitemap></sitemapindex>`,
						{ status: 200, headers: { 'content-type': 'application/xml' } }
					)
				);
			}
			if (/\/s[3-6]\.xml$/.test(rawUrl)) {
				return Promise.resolve(
					new Response(
						`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${origin}/item-0</loc></url></urlset>`,
						{ status: 200, headers: { 'content-type': 'application/xml' } }
					)
				);
			}
			if (rawUrl.startsWith(`${origin}/item-`)) {
				probedLocUrls.push(rawUrl);
				return Promise.resolve(
					new Response('<!doctype html><html><head></head><body>ok</body></html>', {
						status: 200,
						headers: { 'content-type': 'text/html' }
					})
				);
			}
			return Promise.resolve(new Response('Not found', { status: 404 }));
		});

		const ctx = await browser.newContext();
		const page = await ctx.newPage();
		try {
			await page.setContent(
				`<!doctype html><html><head><link rel="canonical" href="${origin}/item-0"></head><body><h1>Item 0</h1></body></html>`
			);
			vi.spyOn(page, 'url').mockReturnValue(`${origin}/item-0`);

			const scanner = new SitemapSEOScanner();
			const pageRes = await scanner.scanPage(makeContext(page, 'p-0', `${origin}/item-0`), {
				skipSettle: true
			});

			const finalized = await scanner.finalizePageResults(
				{
					version: '1.0.0',
					job_id: 'sitemap-caps',
					base_url: origin,
					mode: 'live',
					pages: [{ id: 'p-0', url: `${origin}/item-0`, path: '/item-0' }]
				},
				[pageRes]
			);

			// Only 40 unscanned <loc> URLs probed (44 unscanned -> 40 probed + 4 unverified)
			expect(probedLocUrls).toHaveLength(40);
			// url-health must be 'incomplete' (not false 'pass') because 4 entries exceeded probe cap
			expect(finalized[0]?.rules?.find((r) => r.ruleId === 'sitemap-seo-url-health')?.outcome).toBe(
				'incomplete'
			);
			// Exceeded MAX_DECLARED_SITEMAPS (6 > 5) and nested sitemapindex -> coverageNotes warns incomplete
			expect(finalized[0]?.seo?.coverageNotes?.[0]).toContain('incomplete');
		} finally {
			await ctx.close();
		}
	});
});
