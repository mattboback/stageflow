import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type {
	Provenance,
	ScanContext,
	ScannerConfig,
	ScannerLogger
} from '../../../src/core/types';
import { MarketingSEOScanner } from '../../../src/scanners/marketing-seo';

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
	jobId: 'marketing-seo-test',
	provenancePath: '/tmp/provenance.json',
	resultsDir: '/tmp/results',
	scannerName: 'marketing-seo',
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

function makeContext(page: Page, pageId: string, url: string): ScanContext {
	return {
		page,
		context: page.context(),
		pageEntry: { id: pageId, url, path: new URL(url).pathname },
		resultsDir: '/tmp/results',
		config: baseConfig,
		logger: createMockLogger(),
		navigationResponse: {
			status: 200,
			url,
			headers: {},
			redirectChain: []
		}
	};
}

describe('MarketingSEOScanner', () => {
	let browser: Browser;
	const originalPurpose = process.env.SCAN_PURPOSE;

	beforeAll(async () => {
		browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
	});

	afterEach(() => {
		if (originalPurpose === undefined) {
			delete process.env.SCAN_PURPOSE;
		} else {
			process.env.SCAN_PURPOSE = originalPurpose;
		}
	});

	afterAll(async () => {
		await browser.close();
	});

	it('measures real browser Canvas SERP pixel widths, detects NAP phone mismatches, hero LCP lazy-loading, CLS missing dimensions, slug/geo misalignment, and missing contextual links', async () => {
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
		const page = await ctx.newPage();
		try {
			const fillerWords = Array.from(
				{ length: 280 },
				(_, i) => `professional commercial security solution word${i}`
			).join(' ');

			await page.setContent(`<!doctype html>
<html lang="en">
<head>
  <title>WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW</title>
  <meta name="description" content="Too short.">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "LocalBusiness",
    "name": "MNB Security",
    "telephone": "+1-647-995-4215",
    "address": {
      "@type": "PostalAddress",
      "addressLocality": "Toronto",
      "addressRegion": "ON"
    },
    "areaServed": "Mississauga"
  }
  </script>
</head>
<body>
  <header><nav><a href="/">Home</a><a href="/services">Services</a></nav></header>
  <main>
    <h1>Welcome to Our Company</h1>
    <img id="hero" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" alt="Hero" loading="lazy" style="display:block; width: 640px; height: 360px;">
    <img id="unsized-photo" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" alt="Security keypad" style="display:block; width: 320px;">
    <p>Call our dispatch at <a id="bad-tel" href="tel:+14165550199">(416) 555-0199</a>.</p>
    <p>${fillerWords}</p>
  </main>
</body>
</html>`);

			const scanner = new MarketingSEOScanner();
			const res = await scanner.scanPage(
				makeContext(page, 'p-access', 'https://www.mnbsecurity.com/services/access-control'),
				{ skipSettle: true }
			);

			expect(res.success).toBe(true);
			const byRule = new Map(res.issues.map((i) => [i.id, i]));

			const titlePx = byRule.get('marketing-seo-title-pixel-width');
			expect(titlePx?.severity).toBe('moderate');
			expect(Number(titlePx?.metadata?.pixelWidth)).toBeGreaterThan(580);
			expect(titlePx?.metadata?.maxRecommendedPx).toBe(580);

			const descPx = byRule.get('marketing-seo-description-pixel-width');
			expect(descPx?.severity).toBe('minor');
			expect(Number(descPx?.metadata?.pixelWidth)).toBeLessThan(380);
			expect(descPx?.metadata?.maxRecommendedPx).toBe(920);

			const napMismatch = byRule.get('marketing-seo-nap-phone-mismatch');
			expect(napMismatch?.severity).toBe('serious');
			expect(napMismatch?.metadata?.nodes).toBeDefined();

			const slugAlign = byRule.get('marketing-seo-slug-topic-alignment');
			expect(slugAlign?.severity).toBe('minor');
			expect(slugAlign?.description).toContain('access');
			expect(slugAlign?.description).toContain('geographic');

			const heroCwv = byRule.get('marketing-seo-hero-image-cwv');
			expect(heroCwv?.severity).toBe('moderate');
			expect(heroCwv?.description).toContain('loading="lazy"');
			expect(heroCwv?.description).toContain('fetchpriority="high"');

			const clsDims = byRule.get('marketing-seo-image-cls-dimensions');
			expect(clsDims?.severity).toBe('minor');
			expect(clsDims?.metadata?.nodes).toBeDefined();

			const inbodyLinks = byRule.get('marketing-seo-inbody-internal-links');
			expect(inbodyLinks?.severity).toBe('minor');
			expect(inbodyLinks?.metadata?.contextualInternalLinkCount).toBe(0);
		} finally {
			await ctx.close();
		}
	});

	it('flags conversion friction when visible phone has no tel: link and no primary CTA, and flags duplicate og:image across >= 3 distinct canonical pages on non-home pages', async () => {
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
		const pHome = await ctx.newPage();
		const pSvc1 = await ctx.newPage();
		const pSvc2 = await ctx.newPage();

		try {
			const sharedOg = 'https://www.mnbsecurity.com/default-og.jpg';
			await pHome.setContent(`<!doctype html>
<html>
<head>
  <title>MNB Security — Commercial Security Systems in Toronto &amp; GTA</title>
  <meta name="description" content="Licensed commercial security, access control, and alarm monitoring specialists serving Toronto and the Greater Toronto Area. Request an on-site quote today.">
  <meta property="og:image" content="${sharedOg}">
</head>
<body><main><h1>Commercial Security Systems</h1><a href="/contact">Request a Quote</a></main></body>
</html>`);

			await pSvc1.setContent(`<!doctype html>
<html>
<head>
  <title>Access Control Installation in Toronto | MNB Security</title>
  <meta name="description" content="Enterprise card access control installation and maintenance across Toronto and Mississauga. Speak with our licensed technicians for an on-site assessment.">
  <meta property="og:image" content="${sharedOg}">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "ImageObject",
    "contentUrl": "https://www.mnbsecurity.com/photos/access-panel-install.webp"
  }
  </script>
</head>
<body>
  <main>
    <h1>Access Control Installation in Toronto</h1>
    <p>Reach our office at (647) 995-4215 for access control service across Toronto.</p>
  </main>
</body>
</html>`);

			await pSvc2.setContent(`<!doctype html>
<html>
<head>
  <title>CCTV Camera Systems in Toronto | MNB Security Systems</title>
  <meta name="description" content="High-definition commercial CCTV camera installation and remote video monitoring across Toronto and the GTA. Schedule a security walkthrough.">
  <meta property="og:image" content="${sharedOg}">
</head>
<body>
  <main>
    <h1>CCTV Camera Systems in Toronto</h1>
    <p>Commercial CCTV camera systems installed across Toronto. <a href="/services/access-control">Click here</a></p>
    <a href="tel:+16479954215">Call (647) 995-4215</a>
  </main>
</body>
</html>`);

			const scanner = new MarketingSEOScanner();
			const rHome = await scanner.scanPage(
				makeContext(pHome, 'p-home', 'https://www.mnbsecurity.com/'),
				{ skipSettle: true }
			);
			const rSvc1 = await scanner.scanPage(
				makeContext(pSvc1, 'p-svc1', 'https://www.mnbsecurity.com/services/access-control'),
				{ skipSettle: true }
			);
			const rSvc2 = await scanner.scanPage(
				makeContext(pSvc2, 'p-svc2', 'https://www.mnbsecurity.com/services/cctv-cameras'),
				{ skipSettle: true }
			);

			// pSvc1 has visible phone (647) 995-4215 without tel: link and without any CTA!
			expect(rSvc1.issues.some((i) => i.id === 'marketing-seo-conversion-cta-links')).toBe(true);

			// pSvc2 has generic anchor text "Click here" inside <main>!
			expect(rSvc2.issues.some((i) => i.id === 'marketing-seo-inbody-internal-links')).toBe(true);

			const provenance: Provenance = {
				version: '1.0.0',
				job_id: 'mkt-cross-job',
				base_url: 'https://www.mnbsecurity.com',
				pages: [
					{ id: 'p-home', url: 'https://www.mnbsecurity.com/', path: '/' },
					{
						id: 'p-svc1',
						url: 'https://www.mnbsecurity.com/services/access-control',
						path: '/services/access-control'
					},
					{
						id: 'p-svc2',
						url: 'https://www.mnbsecurity.com/services/cctv-cameras',
						path: '/services/cctv-cameras'
					}
				]
			};

			const finalized = await scanner.finalizePageResults(provenance, [rHome, rSvc1, rSvc2]);

			// Home page is NOT flagged for duplicate-social-image, while both non-home landing pages ARE flagged!
			expect(
				finalized[0]!.issues.some((i) => i.id === 'marketing-seo-duplicate-social-image')
			).toBe(false);
			const svc1Social = finalized[1]!.issues.find(
				(i) => i.id === 'marketing-seo-duplicate-social-image'
			);
			expect(svc1Social).toBeDefined();
			// Highlights the unique ImageObject photo on pSvc1!
			expect(svc1Social?.remediation?.afterCode).toContain(
				'https://www.mnbsecurity.com/photos/access-panel-install.webp'
			);
			expect(
				finalized[2]!.issues.some((i) => i.id === 'marketing-seo-duplicate-social-image')
			).toBe(true);

			// Verification mode marks duplicate-social-image as incomplete
			process.env.SCAN_PURPOSE = 'verification';
			const singleVerified = await scanner.finalizePageResults(provenance, [
				{ ...rSvc1, issues: [], rules: [] }
			]);
			expect(
				singleVerified[0]!.rules?.find((r) => r.ruleId === 'marketing-seo-duplicate-social-image')
					?.outcome
			).toBe('incomplete');
		} finally {
			await ctx.close();
		}
	});
});
