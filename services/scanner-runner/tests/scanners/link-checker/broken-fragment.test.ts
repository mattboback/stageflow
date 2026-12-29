import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type {
	Provenance,
	ScanContext,
	ScannerConfig,
	ScannerLogger
} from '../../../src/core/types';
import { LinkCheckerScanner } from '../../../src/scanners/link-checker';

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
	jobId: 'link-fragment-job',
	provenancePath: '/tmp/provenance.json',
	resultsDir: '/tmp/results',
	scannerName: 'link-checker',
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
		targetValidationPolicy: { allowedOrigins: ['https://example.com'] }
	};
}

describe('LinkCheckerScanner link-checker-broken-fragment', () => {
	let browser: Browser;
	const originalFetch = globalThis.fetch;

	beforeAll(async () => {
		browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	afterAll(async () => {
		await browser.close();
	});

	it('validates same-page and cross-page #fragment links without firing redundant HTTP fetches for pure #hash links', async () => {
		const fetchMock = vi.fn().mockResolvedValue({
			status: 200,
			headers: new Headers()
		});
		globalThis.fetch = fetchMock;

		const ctx = await browser.newContext();
		const pHome = await ctx.newPage();
		const pPricing = await ctx.newPage();
		const pUnscannedRef = await ctx.newPage();
		const pNoFragments = await ctx.newPage();

		try {
			await pHome.setContent(`<!doctype html>
<html>
<body>
  <section id="features"><h2>Features</h2></section>
  <a name="legacy-contact"></a>
  <div id="✓-check"><h2>Unicode Anchor</h2></div>

  <a id="valid-same" href="#features">Jump to Features</a>
  <a id="valid-top" href="#top">Back to Top</a>
  <a id="valid-name" href="#legacy-contact">Legacy Contact</a>
  <a id="valid-encoded" href="#%E2%9C%93-check">Encoded Check</a>
  <a id="broken-same" href="#missing-local">Missing Local Section</a>
  <a id="valid-cross" href="https://example.com/pricing#enterprise">Enterprise Tier</a>
  <a id="broken-cross" href="https://example.com/pricing#nonexistent-plan">Nonexistent Plan</a>
</body>
</html>`);
			vi.spyOn(pHome, 'url').mockReturnValue('https://example.com/');

			await pPricing.setContent(`<!doctype html>
<html>
<body>
  <section id="starter"><h2>Starter</h2></section>
  <section id="enterprise"><h2>Enterprise</h2></section>
  <a id="jump-starter" href="#starter">Starter</a>
</body>
</html>`);
			vi.spyOn(pPricing, 'url').mockReturnValue('https://example.com/pricing');

			await pUnscannedRef.setContent(`<!doctype html>
<html>
<body>
  <a href="#for=service">Service form</a>
 <a href="https://example.com/pricing#for=partner&amp;brand=test">Partner form</a>
 <a id="ext-frag" href="https://example.com/docs#install">Install Docs</a>
</body>
</html>`);
			vi.spyOn(pUnscannedRef, 'url').mockReturnValue('https://example.com/overview');

			await pNoFragments.setContent(`<!doctype html>
<html>
<body>
  <a id="plain" href="https://example.com/pricing">Pricing</a>
</body>
</html>`);
			vi.spyOn(pNoFragments, 'url').mockReturnValue('https://example.com/about');

			const scanner = new LinkCheckerScanner();
			scanner.resetState();

			const rHome = await scanner.scanPage(makeContext(pHome, 'p-home', 'https://example.com/'), {
				skipSettle: true,
				skipScreenshots: true
			});
			const rPricing = await scanner.scanPage(
				makeContext(pPricing, 'p-pricing', 'https://example.com/pricing'),
				{ skipSettle: true, skipScreenshots: true }
			);
			const rOverview = await scanner.scanPage(
				makeContext(pUnscannedRef, 'p-overview', 'https://example.com/overview'),
				{ skipSettle: true, skipScreenshots: true }
			);
			const rAbout = await scanner.scanPage(
				makeContext(pNoFragments, 'p-about', 'https://example.com/about'),
				{ skipSettle: true, skipScreenshots: true }
			);

			// Pure #hash links on https://example.com/ must NOT trigger an HTTP fetch to https://example.com/!
			const fetchedUrls = fetchMock.mock.calls.map((c) => c[0]);
			expect(fetchedUrls).not.toContain('https://example.com/');
			expect(fetchedUrls).toContain('https://example.com/pricing');

			// Before finalizePageResults, rHome already caught same-page #missing-local
			expect(
				rHome.issues.find((i) => i.id === 'link-checker-broken-fragment')?.metadata
			).toMatchObject({
				totalCount: 1
			});

			const provenance: Provenance = {
				version: '1.0.0',
				job_id: 'link-fragment-job',
				base_url: 'https://example.com',
				pages: [
					{ id: 'p-home', url: 'https://example.com/', path: '/' },
					{ id: 'p-pricing', url: 'https://example.com/pricing', path: '/pricing' },
					{ id: 'p-overview', url: 'https://example.com/overview', path: '/overview' },
					{ id: 'p-about', url: 'https://example.com/about', path: '/about' }
				]
			};

			const finalized = await scanner.finalizePageResults(provenance, [
				rHome,
				rPricing,
				rOverview,
				rAbout
			]);

			const finalHome = finalized[0]!;
			const finalPricing = finalized[1]!;
			const finalOverview = finalized[2]!;
			const finalAbout = finalized[3]!;

			const homeFragIssue = finalHome.issues.find((i) => i.id === 'link-checker-broken-fragment');
			expect(homeFragIssue).toBeDefined();
			expect(homeFragIssue?.severity).toBe('moderate');
			expect(homeFragIssue?.category).toBe('links');
			expect(homeFragIssue?.scope).toBe('element');
			expect(homeFragIssue?.howToFix).toBeDefined();
			expect(homeFragIssue?.remediation?.afterCode).toContain('id="missing-local"');

			const brokenFragments = homeFragIssue?.metadata?.brokenFragments as {
				fragment: string;
				isSamePage: boolean;
			}[];
			expect(brokenFragments).toHaveLength(2);
			expect(brokenFragments).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ fragment: 'missing-local', isSamePage: true }),
					expect.objectContaining({ fragment: 'nonexistent-plan', isSamePage: false })
				])
			);
			expect(
				finalHome.rules?.find((r) => r.ruleId === 'link-checker-broken-fragment')?.outcome
			).toBe('fail');

			// Pricing had 1 valid same-page fragment -> pass
			expect(finalPricing.issues.some((i) => i.id === 'link-checker-broken-fragment')).toBe(false);
			expect(
				finalPricing.rules?.find((r) => r.ruleId === 'link-checker-broken-fragment')?.outcome
			).toBe('pass');

			// Overview has parameter fragments and an unscanned /docs#install -> incomplete
			expect(finalOverview.issues.some((i) => i.id === 'link-checker-broken-fragment')).toBe(false);
			expect(
				finalOverview.rules?.find((r) => r.ruleId === 'link-checker-broken-fragment')?.outcome
			).toBe('incomplete');

			// About had 0 fragment links -> inapplicable
			expect(finalAbout.issues.some((i) => i.id === 'link-checker-broken-fragment')).toBe(false);
			expect(
				finalAbout.rules?.find((r) => r.ruleId === 'link-checker-broken-fragment')?.outcome
			).toBe('inapplicable');
		} finally {
			await ctx.close();
		}
	});

	it('treats Text Fragments (#:~:text=...) as valid and SPA hash routes (#/route, #!/route) as unverifiable rather than broken', async () => {
		globalThis.fetch = vi.fn().mockResolvedValue({
			status: 200,
			headers: new Headers()
		});

		const ctx = await browser.newContext();
		const pText = await ctx.newPage();
		const pSpa = await ctx.newPage();

		try {
			await pText.setContent(`<!doctype html>
<html>
<body>
  <a id="text-frag" href="#:~:text=highlighted%20phrase">Jump to highlight</a>
</body>
</html>`);
			vi.spyOn(pText, 'url').mockReturnValue('https://example.com/article');

			await pSpa.setContent(`<!doctype html>
<html>
<body>
  <a id="spa-route" href="#/settings/profile">Profile Settings</a>
  <a id="hashbang-route" href="#!/dashboard">Dashboard</a>
</body>
</html>`);
			vi.spyOn(pSpa, 'url').mockReturnValue('https://example.com/app');

			const scanner = new LinkCheckerScanner();
			const rText = await scanner.scanPage(
				makeContext(pText, 'p-text', 'https://example.com/article'),
				{ skipSettle: true, skipScreenshots: true }
			);
			const rSpa = await scanner.scanPage(makeContext(pSpa, 'p-spa', 'https://example.com/app'), {
				skipSettle: true,
				skipScreenshots: true
			});

			expect(rText.issues.some((i) => i.id === 'link-checker-broken-fragment')).toBe(false);
			expect(rText.rules?.find((r) => r.ruleId === 'link-checker-broken-fragment')?.outcome).toBe(
				'pass'
			);

			expect(rSpa.issues.some((i) => i.id === 'link-checker-broken-fragment')).toBe(false);
			expect(rSpa.rules?.find((r) => r.ruleId === 'link-checker-broken-fragment')?.outcome).toBe(
				'incomplete'
			);
		} finally {
			await ctx.close();
		}
	});
});
