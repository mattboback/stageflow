import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type {
	Provenance,
	ScanContext,
	ScannerConfig,
	ScannerLogger
} from '../../../src/core/types';
import { MarketingSEOScanner } from '../../../src/scanners/marketing-seo';
import { findMissingSlugTokens } from '../../../src/scanners/marketing-seo/checks';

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

	it('detects lead-form-friction while ignoring search/login forms, filters logo/icon/<400x200 candidate og:image photos, and expands slug acronyms', async () => {
		// 1. Unit assertions for acronym expansions in findMissingSlugTokens
		expect(findMissingSlugTokens(['faq'], 'Frequently Asked Questions About Monitoring')).toEqual(
			[]
		);
		expect(findMissingSlugTokens(['faqs'], 'Common Questions From Facility Managers')).toEqual([]);
		expect(findMissingSlugTokens(['cctv'], 'Commercial Video Surveillance Systems')).toEqual([]);
		expect(findMissingSlugTokens(['cctv'], 'HD Security Cameras for Warehouses')).toEqual([]);
		expect(findMissingSlugTokens(['hvac'], 'Commercial Heating and Cooling Service')).toEqual([]);
		expect(findMissingSlugTokens(['av'], 'Enterprise Audio Visual Integration')).toEqual([]);
		expect(findMissingSlugTokens(['b2b'], 'Business to Business Security Solutions')).toEqual([]);
		expect(findMissingSlugTokens(['b2b'], 'Small Business Bakery')).toEqual(['b2b']);
		expect(findMissingSlugTokens(['seo'], 'Search Engine Optimization Audit')).toEqual([]);
		expect(findMissingSlugTokens(['ai'], 'Artificial Intelligence Analytics')).toEqual([]);
		expect(findMissingSlugTokens(['api'], 'Application Programming Interface Guide')).toEqual([]);

		const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
		await ctx.route('https://www.mnbsecurity.com/**', (route) => route.abort());
		const pFriction = await ctx.newPage();
		const pCleanForm = await ctx.newPage();
		const pHome = await ctx.newPage();

		try {
			const sharedOg = 'https://www.mnbsecurity.com/default-og.jpg';

			// Page 1: has search form + pure login form (both ignored) + friction-heavy lead form,
			// AND has logo/icon/350x190 images (excluded) + 800x450 real photo (included)
			await pFriction.setContent(`<!doctype html>
<html lang="en">
<head>
  <title>Frequently Asked Questions — Commercial Security in Toronto</title>
  <meta name="description" content="Answers to frequently asked questions about commercial security system installation, monitoring, and maintenance across Toronto and the GTA.">
  <meta property="og:image" content="${sharedOg}">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "ImageObject",
    "contentUrl": "https://www.mnbsecurity.com/assets/brand-logo.png"
  }
  </script>
</head>
<body>
  <header>
    <form role="search"><input name="q" type="text"></form>
    <form id="header-login">
      <input name="email" type="email" autocomplete="username">
      <input name="password" type="password" autocomplete="current-password">
      <button type="submit">Sign In</button>
    </form>
  </header>
  <main>
    <h1>Frequently Asked Questions</h1>
    <p>Frequently asked questions from Toronto facility managers about commercial security systems. <a href="/services">Explore commercial services</a>.</p>
    <img src="https://www.mnbsecurity.com/images/site-logo.png" alt="Logo" width="600" height="300" style="display:block;width:600px;height:300px;">
    <img src="https://www.mnbsecurity.com/icons/feature.png" alt="Icon" width="500" height="300" style="display:block;width:500px;height:300px;">
    <img src="https://www.mnbsecurity.com/photos/small-thumb.jpg" alt="Small" width="350" height="190" style="display:block;width:350px;height:190px;">
    <img src="https://www.mnbsecurity.com/photos/control-room.webp" alt="Control Room" width="800" height="450" fetchpriority="high" style="display:block;width:800px;height:450px;">

    <form id="high-friction-quote">
      <input id="f1" name="fullName" type="text" placeholder="Full Name" required>
      <input id="f2" name="workEmail" type="text" placeholder="Work Email" required>
      <input id="f3" name="phoneNumber" type="text" placeholder="Phone Number" required>
      <input id="f4" name="company" type="text" required>
      <input id="f5" name="street" type="text" required>
      <input id="f6" name="city" type="text" required>
      <input id="f7" name="postalCode" type="text" required>
      <select id="f8" name="facilitySize" required><option value="lg">Large</option></select>
      <button type="button">Send Quote Request</button>
    </form>
  </main>
</body>
</html>`);

			// Page 2: has ONLY search/login + a clean friction-free lead form, and /services/cctv slug with "Video Surveillance"
			await pCleanForm.setContent(`<!doctype html>
<html lang="en">
<head>
  <title>Commercial Video Surveillance Installation in Toronto | MNB</title>
  <meta name="description" content="Enterprise video surveillance installation, cloud recording, and remote security monitoring for commercial facilities across Toronto and Mississauga.">
  <meta property="og:image" content="${sharedOg}">
</head>
<body>
  <main>
    <h1>Commercial Video Surveillance Installation in Toronto</h1>
    <p>Our commercial video surveillance engineers design and install high-definition camera networks across Toronto.</p>
    <form id="clean-lead-form" action="/contact" method="post">
      <input name="name" type="text" autocomplete="name" required>
      <input name="email" type="email" autocomplete="email" required>
      <input name="phone" type="tel" autocomplete="tel">
      <button type="submit">Request Assessment</button>
    </form>
  </main>
</body>
</html>`);

			await pHome.setContent(`<!doctype html>
<html lang="en">
<head>
  <title>MNB Security — Commercial Security Systems in Toronto</title>
  <meta name="description" content="Commercial security, access control, and video surveillance specialists serving Toronto and the Greater Toronto Area. Book a site walkthrough.">
  <meta property="og:image" content="${sharedOg}">
</head>
<body><main><h1>MNB Security</h1><a href="/contact">Request a Quote</a></main></body>
</html>`);

			const scanner = new MarketingSEOScanner();
			const rHome = await scanner.scanPage(
				makeContext(pHome, 'p-home', 'https://www.mnbsecurity.com/'),
				{ skipSettle: true }
			);
			const rFriction = await scanner.scanPage(
				makeContext(pFriction, 'p-faq', 'https://www.mnbsecurity.com/faqs'),
				{ skipSettle: true }
			);
			const rClean = await scanner.scanPage(
				makeContext(pCleanForm, 'p-cctv', 'https://www.mnbsecurity.com/services/cctv'),
				{ skipSettle: true }
			);

			// Acronym expansion: /faqs satisfied by "Frequently Asked Questions", /services/cctv satisfied by "Video Surveillance"!
			expect(rFriction.issues.some((i) => i.id === 'marketing-seo-slug-topic-alignment')).toBe(
				false
			);
			expect(rClean.issues.some((i) => i.id === 'marketing-seo-slug-topic-alignment')).toBe(false);

			// Home page has 0 lead forms -> inapplicable
			expect(
				rHome.rules?.find((r) => r.ruleId === 'marketing-seo-lead-form-friction')?.outcome
			).toBe('inapplicable');

			// Friction form flagged for untyped email/tel, > 7 required fields, missing submit button, and 0 autocomplete
			const frictionIssue = rFriction.issues.find(
				(i) => i.id === 'marketing-seo-lead-form-friction'
			);
			expect(frictionIssue).toBeDefined();
			expect(frictionIssue?.severity).toBe('moderate');
			expect(frictionIssue?.category).toBe('content');
			expect(frictionIssue?.scope).toBe('element');
			expect(frictionIssue?.description).toContain('type="email"');
			expect(frictionIssue?.description).toContain('type="tel"');
			expect(frictionIssue?.description).toContain('8 required fields');
			expect(frictionIssue?.description).toContain('missing semantic submit button');
			expect(frictionIssue?.description).toContain('lack autocomplete');

			// Clean lead form passes!
			expect(rClean.issues.some((i) => i.id === 'marketing-seo-lead-form-friction')).toBe(false);
			expect(
				rClean.rules?.find((r) => r.ruleId === 'marketing-seo-lead-form-friction')?.outcome
			).toBe('pass');

			// Cross-page candidate image filtering: excludes brand-logo.png, site-logo.png, icons/feature.png, and 350x190 small-thumb.jpg, keeping 800x450 control-room.webp!
			const provenance: Provenance = {
				version: '1.0.0',
				job_id: 'mkt-precision-job',
				base_url: 'https://www.mnbsecurity.com',
				pages: [
					{ id: 'p-home', url: 'https://www.mnbsecurity.com/', path: '/' },
					{ id: 'p-faq', url: 'https://www.mnbsecurity.com/faqs', path: '/faqs' },
					{
						id: 'p-cctv',
						url: 'https://www.mnbsecurity.com/services/cctv',
						path: '/services/cctv'
					}
				]
			};
			const finalized = await scanner.finalizePageResults(provenance, [rHome, rFriction, rClean]);
			const faqDupSocial = finalized[1]!.issues.find(
				(i) => i.id === 'marketing-seo-duplicate-social-image'
			);
			expect(faqDupSocial?.metadata?.candidatePageImages).toEqual([
				'https://www.mnbsecurity.com/photos/control-room.webp'
			]);
		} finally {
			await ctx.close();
		}
	});

	it('respects dynamic viewportHeight for hero-image-cwv and ignores GPTBot-only X-Robots-Tag for isNoindex', async () => {
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 1200 } });
		const page = await ctx.newPage();

		try {
			await page.setContent(`<!doctype html>
<html lang="en">
<head>
  <title>Commercial Access Control Installation | Acme</title>
  <meta name="description" content="Enterprise card access control installation, door hardware upgrades, and commercial security maintenance across Toronto and Mississauga.">
</head>
<body>
  <main>
    <div style="height: 820px;">Intro banner spacer</div>
    <h1>Commercial Access Control Installation</h1>
    <img id="tall-viewport-hero" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" alt="Hero" loading="lazy" width="640" height="360" style="display:block;width:640px;height:360px;">
  </main>
</body>
</html>`);

			const scanCtx = makeContext(page, 'p-tall', 'https://www.acme.example/access-control');
			scanCtx.navigationResponse!.headers = { 'x-robots-tag': 'GPTBot: noindex' };

			const scanner = new MarketingSEOScanner();
			const res = await scanner.scanPage(scanCtx, { skipSettle: true });

			// Hero image at y=820 is above the fold on a 1200px viewport (would be missed if hardcoded to 720px)
			const heroIssue = res.issues.find((i) => i.id === 'marketing-seo-hero-image-cwv');
			expect(heroIssue).toBeDefined();
			expect(heroIssue?.description).toContain('loading="lazy"');
			// GPTBot-only noindex does NOT mark page as noindex (SERP title check still runs, not inapplicable)
			expect(
				res.rules?.find((r) => r.ruleId === 'marketing-seo-title-pixel-width')?.outcome
			).not.toBe('inapplicable');
		} finally {
			await ctx.close();
		}
	});
});
